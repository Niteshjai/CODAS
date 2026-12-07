import { Pool } from 'pg'
import { encryptPII as encrypt, decryptPII as decrypt } from '../utils/encryption'
import { auditLogger } from './auditLogger'

// Standard insurance coverage formulas used by IRDAI guidelines
// Life cover recommended: 10–15× annual income
// Health cover recommended: min ₹5L per family member
// Term cover: covers outstanding loans + 10× income

const LIFE_COVER_MULTIPLIER   = 12   // 12× annual income
const HEALTH_MIN_PER_PERSON   = 500000_00  // ₹5L per person in paise
const TERM_LOAN_BUFFER        = 1.2  // 20% buffer over outstanding loans

export interface UserProfile {
  annualIncomePaise:     number
  age:                   number
  dependentsCount:       number
  outstandingLoansPaise: number
  monthlyExpensesPaise:  number
}

interface GapAnalysis {
  hasTermPlan:             boolean
  hasHealthCover:          boolean
  hasCriticalIllness:      boolean
  totalLifeCoverPaise:     number
  totalHealthCoverPaise:   number
  totalTermCoverPaise:     number
  recommendedLifePaise:    number
  recommendedHealthPaise:  number
  recommendedTermPaise:    number
  lifeGapPaise:            number
  healthGapPaise:          number
  termGapPaise:            number
  gapSeverity:             'critical' | 'high' | 'medium' | 'low' | 'none'
  gapScore:                number
  gaps:                    GapItem[]
  recommendations:         Recommendation[]
}

interface GapItem {
  type:          string
  title:         string
  description:   string
  severity:      'critical' | 'high' | 'medium' | 'low'
  shortfall:     number   // in paise
}

interface Recommendation {
  type:         string
  title:        string
  description:  string
  minCover:     number
  estimatedPremiumPaise: number
  affiliateUrl?: string
}

// Map a source's free-text type onto the insurance_policies.policy_type CHECK list.
function normalizePolicyType(raw: string | null | undefined): string {
  const key = String(raw ?? '').toUpperCase().replace(/[\s-]+/g, '_')
  const map: Record<string, string> = {
    LIFE: 'LIFE', LIFE_INSURANCE: 'LIFE', WHOLE_LIFE: 'LIFE', MONEY_BACK: 'LIFE',
    TERM: 'TERM', TERM_LIFE: 'TERM', TERM_INSURANCE: 'TERM', TERM_PLAN: 'TERM',
    HEALTH: 'HEALTH', HEALTH_INSURANCE: 'HEALTH', MEDICLAIM: 'HEALTH',
    VEHICLE: 'VEHICLE', MOTOR: 'VEHICLE', MOTOR_INSURANCE: 'VEHICLE', CAR: 'VEHICLE', TWO_WHEELER: 'VEHICLE',
    PROPERTY: 'PROPERTY', HOME: 'PROPERTY', HOME_INSURANCE: 'PROPERTY', FIRE: 'PROPERTY',
    TRAVEL: 'TRAVEL', TRAVEL_INSURANCE: 'TRAVEL',
    ULIP: 'ULIP', UNIT_LINKED: 'ULIP',
    ENDOWMENT: 'ENDOWMENT',
    PENSION: 'PENSION', ANNUITY: 'PENSION', RETIREMENT: 'PENSION',
    CRITICAL_ILLNESS: 'CRITICAL_ILLNESS',
    GENERAL_INSURANCE: 'OTHER',
  }
  return map[key] ?? 'OTHER'
}

const FREQUENCIES: Record<string, string> = {
  MONTHLY: 'MONTHLY', QUARTERLY: 'QUARTERLY',
  HALF_YEARLY: 'HALF_YEARLY', HALFYEARLY: 'HALF_YEARLY', SEMI_ANNUAL: 'HALF_YEARLY', SEMI_ANNUALLY: 'HALF_YEARLY', BIANNUAL: 'HALF_YEARLY',
  ANNUALLY: 'ANNUALLY', ANNUAL: 'ANNUALLY', YEARLY: 'ANNUALLY',
}
function normalizeFrequency(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  return FREQUENCIES[String(raw).toUpperCase().replace(/[\s-]+/g, '_')] ?? null
}

const STATUSES: Record<string, string> = {
  ACTIVE: 'ACTIVE', INFORCE: 'ACTIVE', IN_FORCE: 'ACTIVE', LIVE: 'ACTIVE', PAID_UP: 'ACTIVE',
  LAPSED: 'LAPSED', LAPSE: 'LAPSED', EXPIRED: 'LAPSED',
  MATURED: 'MATURED', MATURITY: 'MATURED',
  SURRENDERED: 'SURRENDERED', SURRENDER: 'SURRENDERED', CANCELLED: 'SURRENDERED',
  CLAIMED: 'CLAIMED', CLAIM_SETTLED: 'CLAIMED',
}
function normalizeStatus(raw: unknown): string {
  return STATUSES[String(raw ?? 'ACTIVE').toUpperCase().replace(/[\s-]+/g, '_')] ?? 'ACTIVE'
}

/** A DATE-column value or null: never let a malformed source date fail the whole sync. */
function toDate(raw: unknown): string | null {
  if (!raw) return null
  const d = new Date(String(raw))
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10)
}

const toPaise = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, ''))
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0
}

export interface CoverPolicy {
  policy_type:       string
  sum_assured_paise: number
  policy_status:     string
  plan_name:         string | null
}

const CANONICAL_INSURANCE_CLASSES = ['INSURANCE_LIFE', 'INSURANCE_HEALTH', 'INSURANCE_OTHER']

/**
 * Policy type for a canonical_assets insurance row, by class (and subtype for term / critical
 * illness). INSURANCE_OTHER (motor, travel, home…) is 'OTHER': it never counts as life or
 * health cover.
 */
export function canonicalPolicyType(assetClass: string, subtype?: string | null): string {
  const sub = String(subtype ?? '').toUpperCase()
  switch (assetClass) {
    case 'INSURANCE_LIFE':   return sub.includes('TERM') ? 'TERM' : 'LIFE'
    case 'INSURANCE_HEALTH': return sub.includes('CRITICAL') ? 'CRITICAL_ILLNESS' : 'HEALTH'
    default:                 return 'OTHER'
  }
}

function isAASource(source: string | null | undefined): boolean {
  const s = String(source ?? '').toLowerCase()
  return s === 'setu_aa' || s === 'aa'
}

/**
 * Whether a canonical_assets insurance row's current_value_paise may be counted as cover.
 *
 * Document/manual-sourced rows carry the sum assured, so they always count. Setu AA rows carry
 * whatever the AA payload reported as the policy value: for some policies that is the sum
 * assured (the dev mock stores it there), for others the current/surrender value (often 0,
 * which the sum_assured_paise > 0 filter drops). insurance_policies holds the AA sum assured
 * (processAAInsuranceData writes it
 * on every AA refresh), so once it has an AA-sourced row for the user those rows are the
 * source of truth and the canonical copies are skipped so a policy is not counted twice.
 */
function canonicalValueIsCover(source: string | null | undefined, hasStoredAAPolicies: boolean): boolean {
  return !isAASource(source) || !hasStoredAAPolicies
}

/** Every active policy with a positive sum assured, from all the places policies are stored. */
export async function loadCoverPolicies(pool: Pool, userId: string): Promise<CoverPolicy[]> {
  const result = await pool.query(`
    SELECT policy_type, sum_assured_paise, policy_status, plan_name
    FROM insurance_policies
    WHERE user_id = $1 AND is_active = true
    AND policy_status = 'ACTIVE'
  `, [userId])

  // Does insurance_policies hold a live AA-sourced policy (any status) for this user? Rows the
  // AA sync deactivated (the source stopped reporting them) no longer vouch for the canonical
  // copies, which stay counted until the agent drops them: the same rows "Your policies" lists.
  const storedAA = await pool.query(`
    SELECT EXISTS (
      SELECT 1 FROM insurance_policies
       WHERE user_id = $1 AND is_active = true AND LOWER(source) IN ('aa', 'setu_aa')
    ) AS has_aa
  `, [userId])
  const hasStoredAAPolicies = storedAA.rows[0]?.has_aa === true

  // Also fetch any manual insurance policies
  const manualResult = await pool.query(`
    SELECT asset_category as type, asset_name as name, current_value_paise
    FROM manual_assets
    WHERE user_id = $1 AND is_active = true
    AND asset_category IN ('INSURANCE_POLICIES', 'INSURANCE', 'HEALTH_INSURANCE', 'LIFE_INSURANCE', 'TERM_INSURANCE')
  `, [userId]).catch(() => ({ rows: [] as any[] }))

  // Agent-built canonical insurance rows (classes mapped explicitly, see canonicalPolicyType)
  const canonicalResult = await pool.query(`
    SELECT asset_class, asset_subtype, COALESCE(asset_name, institution_name) AS name,
           current_value_paise, COALESCE(primary_source, source) AS source
    FROM canonical_assets
    WHERE user_id = $1 AND is_active = true
    AND asset_class = ANY($2)
  `, [userId, CANONICAL_INSURANCE_CLASSES]).catch(() => ({ rows: [] as any[] }))

  const mapPolicyType = (type: string) => {
    const t = type.toUpperCase();
    if (t.includes('HEALTH')) return 'HEALTH';
    if (t.includes('TERM')) return 'TERM';
    if (t.includes('CRITICAL')) return 'CRITICAL_ILLNESS';
    return 'LIFE';
  }

  const manualPolicies: CoverPolicy[] = manualResult.rows.map(m => ({
    policy_type: mapPolicyType(m.type),
    sum_assured_paise: Number(m.current_value_paise) || 0,
    policy_status: 'ACTIVE',
    plan_name: m.name
  }))

  const canonicalPolicies: CoverPolicy[] = canonicalResult.rows
    .filter(c => canonicalValueIsCover(c.source, hasStoredAAPolicies))
    .map(c => ({
      policy_type: canonicalPolicyType(c.asset_class, c.asset_subtype),
      sum_assured_paise: Number(c.current_value_paise) || 0,
      policy_status: 'ACTIVE',
      plan_name: c.name
    }))

  const stored: CoverPolicy[] = result.rows.map(r => ({
    policy_type: r.policy_type,
    sum_assured_paise: Number(r.sum_assured_paise) || 0,
    policy_status: r.policy_status,
    plan_name: r.plan_name,
  }))

  // A policy with no known sum assured is not cover (and must not set hasCriticalIllness)
  return [...stored, ...manualPolicies, ...canonicalPolicies].filter(p => p.sum_assured_paise > 0)
}

/** Cover held, by type, from a set of policies (the same rules analyzeGaps applies). */
export function computeCover(policies: CoverPolicy[]) {
  const sum = (types: string[]) => policies
    .filter(p => types.includes(p.policy_type))
    .reduce((s, p) => s + (Number(p.sum_assured_paise) || 0), 0)
  // Life cover includes term, endowment and ULIP; term is also counted on its own
  const lifeCover   = sum(['LIFE', 'TERM', 'ULIP', 'ENDOWMENT'])
  const termCover   = sum(['TERM'])
  const healthCover = sum(['HEALTH', 'CRITICAL_ILLNESS'])
  return {
    lifeCover, termCover, healthCover,
    hasTermPlan: termCover > 0,
    hasHealthCover: healthCover > 0,
    hasCriticalIllness: policies.some(p => p.policy_type === 'CRITICAL_ILLNESS'),
  }
}

/** Cover needed for a profile, in paise. */
export function computeNeed(profile: UserProfile) {
  return {
    recommendedLife: profile.annualIncomePaise * LIFE_COVER_MULTIPLIER,
    recommendedTerm: Math.max(profile.annualIncomePaise * 10, profile.outstandingLoansPaise * TERM_LOAN_BUFFER),
    recommendedHealth: HEALTH_MIN_PER_PERSON * Math.max(1, profile.dependentsCount + 1),
  }
}

/** One-line explanations of the rules computeNeed applies, built from the same constants. */
export const COVER_RULES = {
  life: `${LIFE_COVER_MULTIPLIER} times your annual income`,
  term: `the higher of 10 times your annual income or ${Math.round((TERM_LOAN_BUFFER - 1) * 100)}% more than your outstanding loans`,
  health: `₹${(HEALTH_MIN_PER_PERSON / 100).toLocaleString('en-IN')} for you and each dependant`,
}

export const insuranceGapFinder = {

  /**
   * Store the insurance accounts of an AA refresh in insurance_policies (source 'aa').
   * Called by accountAggregator.fetchFinancialData after its COMMIT. Each `policy` is a
   * ReBIT insurance account (summary + profile) plus the masked policy number and insurer
   * the snapshot carries. Rows are keyed by (user_id, 'aa', policy number), so a refresh
   * updates rather than duplicates; policies missing from the refresh are deactivated.
   */
  async processAAInsuranceData(
    pool: Pool,
    userId: string,
    aaPolicies: any[],
    /**
     * Policy numbers the user still holds across ALL their active consents. Each consent's
     * fetch only carries its own accounts, so deactivating by "not in this fetch" would switch
     * off policies another consent still reports. Omit only when this fetch is the full set.
     */
    heldPolicyIds?: string[]
  ): Promise<void> {
    const seen: string[] = []
    for (const policy of aaPolicies) {
      const summary = policy.summary ?? {}
      const sourceId = String(policy.policyNumber || policy.id || '').trim()
      if (!sourceId) continue
      seen.push(sourceId)
      await pool.query(`
        INSERT INTO insurance_policies (
          user_id, policy_number_enc, insurer_name,
          policy_type, plan_name,
          sum_assured_paise, premium_paise, premium_frequency,
          policy_start_date, policy_end_date, maturity_date,
          policy_status, nominee_name_enc, nominee_relation,
          source, source_policy_id, raw_data_enc, is_active
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,true
        )
        ON CONFLICT (user_id, source, source_policy_id)
        DO UPDATE SET
          insurer_name      = COALESCE(EXCLUDED.insurer_name, insurance_policies.insurer_name),
          policy_type       = EXCLUDED.policy_type,
          plan_name         = COALESCE(EXCLUDED.plan_name, insurance_policies.plan_name),
          policy_status     = EXCLUDED.policy_status,
          sum_assured_paise = EXCLUDED.sum_assured_paise,
          premium_paise     = EXCLUDED.premium_paise,
          premium_frequency = COALESCE(EXCLUDED.premium_frequency, insurance_policies.premium_frequency),
          policy_start_date = COALESCE(EXCLUDED.policy_start_date, insurance_policies.policy_start_date),
          policy_end_date   = COALESCE(EXCLUDED.policy_end_date, insurance_policies.policy_end_date),
          maturity_date     = COALESCE(EXCLUDED.maturity_date, insurance_policies.maturity_date),
          raw_data_enc      = EXCLUDED.raw_data_enc,
          is_active         = true,
          last_synced_at    = NOW(),
          updated_at        = NOW()
      `, [
        userId,
        encrypt(sourceId),
        policy.insurerName || policy.company || null,
        normalizePolicyType(summary.policyType || policy.policyType || policy.type),
        summary.planName || policy.planName || policy.productName || null,
        toPaise(summary.sumAssured ?? policy.sumAssured ?? policy.coverAmount ?? summary.coverAmount),
        toPaise(summary.premiumAmount ?? policy.premium ?? policy.annualPremium ?? policy.premiumAmount),
        normalizeFrequency(summary.premiumFrequency ?? policy.premiumFrequency),
        toDate(summary.policyStartDate ?? policy.policyStartDate ?? policy.commencementDate),
        toDate(summary.policyExpiryDate ?? summary.policyEndDate ?? policy.policyEndDate ?? policy.expiryDate),
        toDate(summary.maturityDate ?? policy.maturityDate),
        normalizeStatus(summary.policyStatus ?? policy.policyStatus ?? policy.status),
        policy.nomineeName ? encrypt(policy.nomineeName) : null,
        policy.nomineeRelation || null,
        'aa',
        sourceId,
        encrypt(JSON.stringify(policy))
      ])
    }
    // A policy no active consent reports any more is no longer cover
    const keep = Array.from(new Set([...seen, ...(heldPolicyIds ?? [])]))
    await pool.query(
      `UPDATE insurance_policies SET is_active = false, updated_at = NOW()
        WHERE user_id = $1 AND source = 'aa' AND is_active AND NOT (source_policy_id = ANY($2::text[]))`,
      [userId, keep]
    )
  },

  // Core gap analysis engine
  async analyzeGaps(
    pool: Pool,
    userId: string,
    profile: UserProfile
  ): Promise<GapAnalysis> {

    const policies = await loadCoverPolicies(pool, userId)

    const { lifeCover, termCover, healthCover, hasTermPlan, hasHealthCover, hasCriticalIllness } = computeCover(policies)

    // Calculate recommendations
    const { recommendedLife, recommendedTerm, recommendedHealth } = computeNeed(profile)

    // Calculate gaps
    const lifeGap   = Math.max(0, recommendedLife - lifeCover)
    const termGap   = Math.max(0, recommendedTerm - termCover)
    const healthGap = Math.max(0, recommendedHealth - healthCover)

    // Build gap items
    const gaps: GapItem[] = []

    if (!hasTermPlan) {
      gaps.push({
        type: 'NO_TERM_PLAN',
        title: 'No term insurance plan',
        description:
          `You have no pure term plan. With ${profile.dependentsCount} ` +
          `dependent(s) and ₹${formatINR(profile.annualIncomePaise)}/yr income, ` +
          `your family is unprotected if anything happens to you.`,
        severity: 'critical',
        shortfall: recommendedTerm
      })
    } else if (termGap > 0) {
      gaps.push({
        type: 'UNDERINSURED_TERM',
        title: 'Term cover is insufficient',
        description:
          `You need ${formatINR(recommendedTerm)} in term cover but only ` +
          `have ${formatINR(termCover)}. Shortfall: ${formatINR(termGap)}.`,
        severity: 'high',
        shortfall: termGap
      })
    }

    if (!hasHealthCover) {
      gaps.push({
        type: 'NO_HEALTH_COVER',
        title: 'No health insurance',
        description:
          `You have no health cover. A single hospitalisation can cost ` +
          `₹2–10L. With ${profile.dependentsCount} dependent(s), this is ` +
          `a critical gap.`,
        severity: 'critical',
        shortfall: recommendedHealth
      })
    } else if (healthGap > 0) {
      gaps.push({
        type: 'UNDERINSURED_HEALTH',
        title: 'Health cover is too low',
        description:
          `You need ${formatINR(recommendedHealth)} but only have ` +
          `${formatINR(healthCover)}. Medical inflation is 14% per year.`,
        severity: 'high',
        shortfall: healthGap
      })
    }

    if (!hasCriticalIllness && profile.age >= 35) {
      gaps.push({
        type: 'NO_CRITICAL_ILLNESS',
        title: 'No critical illness cover',
        description:
          `At age ${profile.age}, critical illness risk is significant. ` +
          `A ₹25L–₹50L CI plan pays a lump sum on diagnosis — ` +
          `not covered by regular health insurance.`,
        severity: 'medium',
        shortfall: 5000000_00  // ₹50L recommended
      })
    }

    // Calculate gap score (0 = all gaps, 100 = fully covered)
    const totalShortfall = lifeGap + termGap + healthGap
    const totalNeeded    = recommendedLife + recommendedTerm + recommendedHealth
    const coverageRatio  = totalNeeded > 0
      ? Math.min(1, (lifeCover + termCover + healthCover) / totalNeeded)
      : 1
    const gapScore = Math.round(coverageRatio * 100)

    const gapSeverity: GapAnalysis['gapSeverity'] =
      !hasTermPlan || !hasHealthCover ? 'critical' :
      gapScore < 50 ? 'high' :
      gapScore < 75 ? 'medium' :
      gapScore < 90 ? 'low' : 'none'

    // Build recommendations
    const recommendations: Recommendation[] = []

    if (!hasTermPlan || termGap > 0) {
      const cover  = Math.max(recommendedTerm, termGap)
      const premium = Math.round(cover * 0.0003)  // ~0.03% of cover
      recommendations.push({
        type:          'TERM',
        title:         `Get a ₹${formatINR(cover)} term plan`,
        description:   `Covers your family for ${
                         Math.max(0, 60 - profile.age)} years. ` +
                        `Premiums start at ₹${formatINR(premium)}/year.`,
        minCover:      cover,
        estimatedPremiumPaise: premium,
        affiliateUrl:  process.env.TERM_AFFILIATE_URL
      })
    }

    if (!hasHealthCover || healthGap > 0) {
      const cover  = Math.max(recommendedHealth, healthGap)
      const premium = Math.round(cover * 0.015)  // ~1.5% of cover
      recommendations.push({
        type:          'HEALTH',
        title:         `Get a ₹${formatINR(cover)} health plan`,
        description:   `Covers you + ${profile.dependentsCount} dependent(s). ` +
                        `Family floater plans from ₹${formatINR(premium)}/year.`,
        minCover:      cover,
        estimatedPremiumPaise: premium,
        affiliateUrl:  process.env.HEALTH_AFFILIATE_URL
      })
    }

    // Store analysis
    await pool.query(`
      INSERT INTO insurance_gap_analysis (
        user_id, annual_income_paise, age,
        dependents_count, outstanding_loans_paise,
        monthly_expenses_paise,
        total_life_cover_paise, total_health_cover_paise,
        total_term_cover_paise, has_term_plan,
        has_health_cover, has_critical_illness,
        recommended_life_paise, recommended_health_paise,
        recommended_term_paise,
        life_gap_paise, health_gap_paise, term_gap_paise,
        gap_severity, gap_score
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
        $11,$12,$13,$14,$15,$16,$17,$18,$19,$20
      )
    `, [
      userId,
      profile.annualIncomePaise,
      profile.age,
      profile.dependentsCount,
      profile.outstandingLoansPaise,
      profile.monthlyExpensesPaise,
      lifeCover, healthCover, termCover,
      hasTermPlan, hasHealthCover, hasCriticalIllness,
      recommendedLife, recommendedHealth, recommendedTerm,
      lifeGap, healthGap, termGap,
      gapSeverity, gapScore
    ])

    await auditLogger.log(
      userId,
      'INSURANCE_GAP_ANALYSED' as any,
      'insurance_gap_analysis',
      undefined,
      undefined,
      undefined,
      { gapScore, severity: gapSeverity }
    )

    return {
      hasTermPlan, hasHealthCover, hasCriticalIllness,
      totalLifeCoverPaise:    lifeCover,
      totalHealthCoverPaise:  healthCover,
      totalTermCoverPaise:    termCover,
      recommendedLifePaise:   recommendedLife,
      recommendedHealthPaise: recommendedHealth,
      recommendedTermPaise:   recommendedTerm,
      lifeGapPaise:           lifeGap,
      healthGapPaise:         healthGap,
      termGapPaise:           termGap,
      gapSeverity, gapScore,
      gaps, recommendations
    }
  },

  async trackAffiliateClick(
    pool: Pool,
    userId: string,
    partner: string,
    productType: string
  ): Promise<void> {
    await pool.query(`
      UPDATE insurance_gap_analysis
      SET affiliate_clicked = true,
          affiliate_click_at = NOW(),
          affiliate_partner = $2
      WHERE id = (
        SELECT id FROM insurance_gap_analysis
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 1
      )
    `, [userId, partner])

    await auditLogger.log(
      userId,
      'AFFILIATE_CLICK' as any,
      'insurance_gap_analysis',
      undefined,
      undefined,
      undefined,
      { partner, productType }
    )
  },

  /**
   * Live cover vs need: stored policies against the user's last saved profile. Null when the
   * user has never given a profile (the need cannot be computed without income, dependants, age).
   * Writes nothing.
   */
  async getCoverVsNeed(pool: Pool, userId: string): Promise<any | null> {
    const latest = await insuranceGapFinder.getLatestAnalysis(pool, userId)
    if (!latest) return null
    const profile: UserProfile = latest.profile
    const c = computeCover(await loadCoverPolicies(pool, userId))
    const n = computeNeed(profile)
    const row = (have: number, need: number) => ({ havePaise: have, needPaise: need, gapPaise: Math.max(0, need - have) })
    return {
      profile,
      life: row(c.lifeCover, n.recommendedLife),
      term: row(c.termCover, n.recommendedTerm),
      health: row(c.healthCover, n.recommendedHealth),
      rules: COVER_RULES,
    }
  },

  async getLatestAnalysis(pool: Pool, userId: string): Promise<any | null> {
    const res = await pool.query(`
      SELECT * FROM insurance_gap_analysis
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 1
    `, [userId]);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      profile: {
        annualIncomePaise: Number(row.annual_income_paise),
        age: Number(row.age),
        dependentsCount: Number(row.dependents_count),
        outstandingLoansPaise: Number(row.outstanding_loans_paise),
        monthlyExpensesPaise: Number(row.monthly_expenses_paise)
      },
      analysis: {
        hasTermPlan: row.has_term_plan,
        hasHealthCover: row.has_health_cover,
        hasCriticalIllness: row.has_critical_illness,
        totalLifeCoverPaise: Number(row.total_life_cover_paise),
        totalHealthCoverPaise: Number(row.total_health_cover_paise),
        totalTermCoverPaise: Number(row.total_term_cover_paise),
        recommendedLifePaise: Number(row.recommended_life_paise),
        recommendedHealthPaise: Number(row.recommended_health_paise),
        recommendedTermPaise: Number(row.recommended_term_paise),
        lifeGapPaise: Number(row.life_gap_paise),
        healthGapPaise: Number(row.health_gap_paise),
        termGapPaise: Number(row.term_gap_paise),
        gapSeverity: row.gap_severity,
        gapScore: row.gap_score,
        gaps: [],
        recommendations: []
      }
    };
  }
}

function formatINR(paise: number): string {
  const v = paise / 100
  if (v >= 10000000) return `₹${(v/10000000).toFixed(1)}Cr`
  if (v >= 100000)   return `₹${(v/100000).toFixed(1)}L`
  if (v >= 1000)     return `₹${(v/1000).toFixed(0)}K`
  return `₹${Math.round(v).toLocaleString('en-IN')}`
}
