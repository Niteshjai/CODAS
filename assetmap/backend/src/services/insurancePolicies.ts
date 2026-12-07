import { Pool } from 'pg'
import { decryptPII } from '../utils/encryption'
import { canonicalPolicyType } from './insuranceGapFinder'

// "Your policies": the user's insurance_policies rows plus the INSURANCE_* canonical_assets
// rows the agent found that have no insurance_policies row, each with renewal and nominee
// info. Policy numbers are never returned in full (masked to the last 4 characters).

export const ENDING_SOON_DAYS = 60
export const PREMIUM_DUE_DAYS = 30

const FREQUENCY_MONTHS: Record<string, number> = { MONTHLY: 1, QUARTERLY: 3, HALF_YEARLY: 6, ANNUALLY: 12 }

export interface RenewalInfo {
  /** Earlier of end date / maturity date, YYYY-MM-DD */
  endDate: string | null
  endsInDays: number | null
  nextPremiumDate: string | null
  /** Always true today: insurance_policies has no explicit due-date column, so the date is derived */
  nextPremiumEstimated: boolean
  premiumDueInDays: number | null
  dueSoon: boolean
  dueReasons: Array<'ENDS_SOON' | 'PREMIUM_DUE'>
  /** Marked ACTIVE but its end/maturity date has passed */
  checkStatus: boolean
}

export interface PolicyItem {
  id: string
  origin: 'insurance_policies' | 'canonical_assets'
  insurer: string | null
  planName: string | null
  policyType: string
  sumAssuredPaise: number | null
  /** canonical-only rows: the value the source reported (may be a current value, not a sum assured) */
  reportedValuePaise: number | null
  premiumPaise: number | null
  premiumFrequency: string | null
  startDate: string | null
  endDate: string | null
  maturityDate: string | null
  status: string | null
  policyNumberMasked: string | null
  /** true / false, or null when the source could not say */
  nomineePresent: boolean | null
  /** canonical_assets id usable as /nominee/update state.assetIds (INSURANCE_LIFE / INSURANCE_HEALTH only) */
  nomineeAssetId: string | null
  source: string
  sourceLabel: string
  renewal: RenewalInfo
}

const safeDecrypt = (v: string | null | undefined): string | null => {
  if (!v) return null
  try { return decryptPII(v) } catch { return null }
}

export function maskPolicyNumber(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim()
  if (!s) return null
  return s.length <= 4 ? '••••' : `••••${s.slice(-4)}`
}

const last4 = (raw: string | null | undefined): string | null => {
  const s = String(raw ?? '').trim()
  return s ? s.slice(-4).toUpperCase() : null
}

// Dates are YYYY-MM-DD strings; arithmetic is done in UTC so DST cannot skew it.
const toUtc = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))
export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / 86400000)
}
function addMonths(d: string, months: number): string {
  const y = +d.slice(0, 4), m = +d.slice(5, 7) - 1, day = +d.slice(8, 10)
  const total = m + months
  const ty = y + Math.floor(total / 12)
  const tm = ((total % 12) + 12) % 12
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate()
  return new Date(Date.UTC(ty, tm, Math.min(day, lastDay))).toISOString().slice(0, 10)
}
export function todayString(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

/**
 * Renewal / due-soon derivation. The next premium date is estimated from the start date and the
 * premium frequency (start + k x frequency), since no explicit due date is stored. It is not
 * produced when the policy has no frequency or start date, is not ACTIVE, or ends before it.
 */
export function deriveRenewal(
  p: { startDate: string | null; endDate: string | null; maturityDate: string | null; premiumFrequency: string | null; status: string | null },
  today: string
): RenewalInfo {
  const ends = [p.endDate, p.maturityDate].filter((d): d is string => !!d).sort()
  const endDate = ends[0] ?? null
  const isActive = p.status === 'ACTIVE'
  const endsInDays = endDate ? daysBetween(today, endDate) : null

  let nextPremiumDate: string | null = null
  const step = p.premiumFrequency ? FREQUENCY_MONTHS[p.premiumFrequency] : undefined
  if (isActive && step && p.startDate && (endsInDays === null || endsInDays >= 0)) {
    for (let k = 0; k <= 1200 / step; k++) {
      const candidate = addMonths(p.startDate, k * step)
      if (candidate >= today) { nextPremiumDate = candidate; break }
    }
    if (nextPremiumDate && endDate && nextPremiumDate > endDate) nextPremiumDate = null
  }
  const premiumDueInDays = nextPremiumDate ? daysBetween(today, nextPremiumDate) : null

  const dueReasons: RenewalInfo['dueReasons'] = []
  if (isActive && endsInDays !== null && endsInDays >= 0 && endsInDays <= ENDING_SOON_DAYS) dueReasons.push('ENDS_SOON')
  if (premiumDueInDays !== null && premiumDueInDays <= PREMIUM_DUE_DAYS) dueReasons.push('PREMIUM_DUE')

  return {
    endDate, endsInDays,
    nextPremiumDate, nextPremiumEstimated: true, premiumDueInDays,
    dueSoon: dueReasons.length > 0,
    dueReasons,
    checkStatus: isActive && endsInDays !== null && endsInDays < 0,
  }
}

const SOURCE_LABELS: Record<string, string> = {
  aa: 'Account Aggregator', setu_aa: 'Account Aggregator',
  digilocker: 'DigiLocker', manual: 'Added manually', document: 'Uploaded document',
}
const sourceLabel = (s: string | null | undefined) =>
  SOURCE_LABELS[String(s ?? '').toLowerCase()] ?? (s ? String(s) : 'Unknown')

const typeGroup = (t: string) =>
  ['HEALTH', 'CRITICAL_ILLNESS'].includes(t) ? 'health'
    : ['LIFE', 'TERM', 'ULIP', 'ENDOWMENT', 'PENSION'].includes(t) ? 'life' : 'other'
const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase()

/** Is a canonical row the same policy as a stored one? Last 4 of the number when both have one, else insurer + type group. */
function sameFolio(
  stored: { last4: string | null; insurer: string | null; type: string },
  canon: { last4: string | null; insurer: string | null; type: string }
): boolean {
  if (stored.last4 && canon.last4) return stored.last4 === canon.last4
  return norm(stored.insurer) !== '' && norm(stored.insurer) === norm(canon.insurer) && typeGroup(stored.type) === typeGroup(canon.type)
}

const CANONICAL_NOMINEE_CLASSES = ['INSURANCE_LIFE', 'INSURANCE_HEALTH']

export async function listUserPolicies(pool: Pool, userId: string, today = todayString()): Promise<PolicyItem[]> {
  const stored = await pool.query(`
    SELECT id, policy_number_enc, insurer_name, policy_type, plan_name,
           sum_assured_paise, premium_paise, premium_frequency,
           to_char(policy_start_date, 'YYYY-MM-DD') AS start_date,
           to_char(policy_end_date, 'YYYY-MM-DD')   AS end_date,
           to_char(maturity_date, 'YYYY-MM-DD')     AS maturity_date,
           policy_status, nominee_name_enc, source
      FROM insurance_policies
     WHERE user_id = $1 AND is_active = true
     ORDER BY policy_start_date DESC NULLS LAST, created_at DESC`, [userId])

  const canon = await pool.query(`
    SELECT id, asset_class, asset_subtype, COALESCE(asset_name, institution_name) AS name,
           institution_name, policy_number_enc, account_ref_enc, has_nominee, nominee_name_enc,
           current_value_paise, COALESCE(primary_source, source) AS source,
           to_char(opened_date, 'YYYY-MM-DD')   AS start_date,
           to_char(maturity_date, 'YYYY-MM-DD') AS maturity_date
      FROM canonical_assets
     WHERE user_id = $1 AND is_active = true
       AND asset_class IN ('INSURANCE_LIFE','INSURANCE_HEALTH','INSURANCE_OTHER')
     ORDER BY institution_name`, [userId])

  const canonRows = canon.rows.map(c => ({
    row: c,
    last4: last4(safeDecrypt(c.policy_number_enc) ?? safeDecrypt(c.account_ref_enc)),
    insurer: c.institution_name as string | null,
    type: canonicalPolicyType(c.asset_class, null),
    used: false,
  }))

  const items: PolicyItem[] = stored.rows.map(r => {
    const number = safeDecrypt(r.policy_number_enc)
    const me = { last4: last4(number), insurer: r.insurer_name as string | null, type: r.policy_type as string }
    // Matching canonical rows are the same policy: borrow the nominee flag and an id for /nominee/update
    const matches = canonRows.filter(c => sameFolio(me, c))
    matches.forEach(c => { c.used = true })
    const nomineeCanon = matches.find(c => CANONICAL_NOMINEE_CLASSES.includes(c.row.asset_class))
    const hasNominee = !!r.nominee_name_enc || matches.some(c => c.row.has_nominee === true || !!c.row.nominee_name_enc)
    const premium = Number(r.premium_paise) || 0
    const view = {
      startDate: r.start_date as string | null, endDate: r.end_date as string | null,
      maturityDate: r.maturity_date as string | null, premiumFrequency: r.premium_frequency as string | null,
      status: r.policy_status as string | null,
    }
    return {
      id: r.id, origin: 'insurance_policies' as const,
      insurer: r.insurer_name, planName: r.plan_name, policyType: r.policy_type,
      sumAssuredPaise: Number(r.sum_assured_paise) || null, reportedValuePaise: null,
      premiumPaise: premium > 0 ? premium : null,
      ...view,
      policyNumberMasked: maskPolicyNumber(number),
      nomineePresent: hasNominee,
      nomineeAssetId: !hasNominee && nomineeCanon ? nomineeCanon.row.id : null,
      source: r.source, sourceLabel: sourceLabel(r.source),
      renewal: deriveRenewal(view, today),
    }
  })

  for (const c of canonRows) {
    if (c.used) continue
    const r = c.row
    const view = { startDate: r.start_date as string | null, endDate: null, maturityDate: r.maturity_date as string | null, premiumFrequency: null, status: 'ACTIVE' }
    const value = Number(r.current_value_paise) || 0
    items.push({
      id: r.id, origin: 'canonical_assets',
      insurer: r.institution_name, planName: r.name && r.name !== r.institution_name ? r.name : null,
      policyType: canonicalPolicyType(r.asset_class, r.asset_subtype),
      sumAssuredPaise: null, reportedValuePaise: value > 0 ? value : null,
      premiumPaise: null,
      ...view,
      policyNumberMasked: maskPolicyNumber(safeDecrypt(r.policy_number_enc) ?? safeDecrypt(r.account_ref_enc)),
      nomineePresent: r.has_nominee === true || !!r.nominee_name_enc ? true : r.has_nominee === false ? false : null,
      nomineeAssetId: CANONICAL_NOMINEE_CLASSES.includes(r.asset_class) && r.has_nominee !== true ? r.id : null,
      source: r.source, sourceLabel: sourceLabel(r.source),
      renewal: deriveRenewal(view, today),
    })
  }
  return items
}
