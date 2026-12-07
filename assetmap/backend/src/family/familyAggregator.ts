import { Pool }    from 'pg'
import { memberName, FamilyError } from './familyVault'
import { COUNTED_ASSET_CLASSES } from '../scoring/assetClasses'
import { mergeUserContacts } from '../platform/identityClient'

// Classes whose current_value_paise is a holding. The rest (INSURANCE_* sum assured or
// surrender value, UNCLAIMED registry money not yet recovered, unverified
// AGRICULTURAL_LAND_MANUAL claims) are still shown in a member's drill-down when shared, but
// never added to the combined net worth, matching the scorecard and the b2b transforms.
const NET_WORTH_CLASSES = new Set<string>(COUNTED_ASSET_CLASSES)

// Asset class → share column mapping. Covers every class in canonical_assets' CHECK list
// (migration 032); a class missing here is never shown to the family.
//  - share_land ("Property"): registry land, agent property records, legacy REAL_ESTATE and
//    land the user confirmed from ancestral search.
//  - share_gold ("Gold & other", off by default): gold, bonds, vehicles, money found in
//    unclaimed-asset registries and anything unclassified. Bonds sit here rather than with
//    fixed deposits, whose toggle promises "FD and RD values".
const SHARE_COLUMNS: Record<string, string> = {
  BANK_ACCOUNT:    'share_bank_accounts',
  FIXED_DEPOSIT:   'share_fixed_deposits',
  MUTUAL_FUND:     'share_mutual_funds',
  EQUITY:          'share_equity',
  NPS:             'share_nps',
  EPF:             'share_epf',
  PPF:             'share_epf',
  INSURANCE_LIFE:  'share_insurance',
  INSURANCE_HEALTH:'share_insurance',
  INSURANCE_OTHER: 'share_insurance',
  LAND:                     'share_land',
  PROPERTY:                 'share_land',
  REAL_ESTATE:              'share_land',
  AGRICULTURAL_LAND_MANUAL: 'share_land',
  GOLD:            'share_gold',
  BOND:            'share_gold',
  VEHICLE:         'share_gold',
  UNCLAIMED:       'share_gold',
  OTHER:           'share_gold',   // "Gold & other assets"
}

export const familyAggregator = {

  // Get combined net worth for the vault
  // CRITICAL: only includes asset classes each member has chosen to share
  async getCombinedNetWorth(
    pool:    Pool,
    vaultId: string,
    userId:  string  // must be primary user or active member
  ): Promise<{
    totalPaise:      number
    members:         MemberSummary[]
    byAssetClass:    Record<string, number>
    memberCount:     number
  }> {
    // Verify access
    await verifyVaultAccess(pool, vaultId, userId)

    // Get all active members with their sharing preferences
    const members = await pool.query(`
      SELECT
        fvm.id AS member_id, fvm.user_id,
        fvm.display_name, fvm.invited_name,
        fvm.avatar_color, fvm.relationship,
        fvm.share_bank_accounts, fvm.share_fixed_deposits,
        fvm.share_mutual_funds, fvm.share_equity,
        fvm.share_nps, fvm.share_epf, fvm.share_insurance,
        fvm.share_land, fvm.share_gold, fvm.share_total_networth
      FROM family_vault_members fvm
      WHERE fvm.vault_id = $1 AND fvm.status = 'active'
      AND fvm.user_id IS NOT NULL
    `, [vaultId])
    // The account name belongs to identity: one batched lookup instead of a join
    await mergeUserContacts(members.rows, 'user_id', 'family', { user_name_enc: 'nameEnc' })

    const memberSummaries: MemberSummary[] = []
    const byAssetClass: Record<string, number> = {}
    let totalPaise = 0

    for (const member of members.rows) {
      if (!member.user_id) continue

      // Fetch only the asset classes this member shares
      // Build WHERE clause dynamically based on their preferences
      // share_total_networth is the member's master switch: off → nothing of theirs is counted
      const sharedClasses = member.share_total_networth === false ? [] : Object.entries(SHARE_COLUMNS)
        .filter(([_, col]) => member[col] === true)
        .map(([cls]) => cls)

      if (sharedClasses.length === 0) {
        memberSummaries.push({
          memberId:      member.member_id,
          userId:        member.user_id,
          name:          memberName(member),
          avatarColor:   member.avatar_color,
          relationship:  member.relationship,
          totalPaise:    0,
          byAssetClass:  {},
          sharesNothing: true,
        })
        continue
      }

      const placeholders = sharedClasses
        .map((_, i) => `$${i + 2}`)
        .join(',')

      const assets = await pool.query(`
        SELECT
          asset_class,
          SUM(current_value_paise) AS total_value
        FROM canonical_assets
        WHERE user_id = $1
        AND is_active = true
        AND asset_class IN (${placeholders})

        GROUP BY asset_class
      `, [member.user_id, ...sharedClasses])

      const memberAssets: Record<string, number> = {}
      let memberTotal = 0

      for (const row of assets.rows) {
        if (!NET_WORTH_CLASSES.has(row.asset_class)) continue
        const value = Number(row.total_value) || 0
        memberAssets[row.asset_class] = value
        memberTotal += value
        byAssetClass[row.asset_class] =
          (byAssetClass[row.asset_class] ?? 0) + value
      }

      totalPaise += memberTotal

      memberSummaries.push({
        memberId:     member.member_id,
        userId:       member.user_id,
        name:         memberName(member),
        avatarColor:  member.avatar_color,
        relationship: member.relationship,
        totalPaise:   memberTotal,
        byAssetClass: memberAssets,
        sharesNothing:false,
      })
    }

    return {
      totalPaise,
      members:      memberSummaries,
      byAssetClass,
      memberCount:  members.rows.length
    }
  },

  // One member's shared assets (drill-down). memberId is the family_vault_members row id.
  async getMemberAssets(
    pool:             Pool,
    vaultId:          string,
    requestingUserId: string,
    memberId:         string
  ): Promise<{
    member:   any
    assets:   any[]
    summary:  Record<string, number>
    sharesNothing: boolean
  }> {
    await verifyVaultAccess(pool, vaultId, requestingUserId)

    const member = await pool.query(`
      SELECT fvm.*
        FROM family_vault_members fvm
       WHERE fvm.vault_id = $1 AND fvm.id = $2 AND fvm.status = 'active' AND fvm.user_id IS NOT NULL
    `, [vaultId, memberId])
    await mergeUserContacts(member.rows, 'user_id', 'family', { user_name_enc: 'nameEnc' })
    const m = member.rows[0]
    if (!m) throw new FamilyError('Member not found', 404, 'NOT_FOUND')

    const sharedClasses = m.share_total_networth === false ? [] : Object.entries(SHARE_COLUMNS)
      .filter(([_, col]) => m[col] === true)
      .map(([cls]) => cls)

    // Never return invite_token / invited_mobile or the member's raw sharing row
    const safeMember = {
      id:           m.id,
      name:         memberName(m),
      avatarColor:  m.avatar_color,
      relationship: m.relationship,
      sharedClasses,
    }
    if (sharedClasses.length === 0) {
      return { member: safeMember, assets: [], summary: {}, sharesNothing: true }
    }

    const placeholders = sharedClasses.map((_, i) => `$${i + 2}`).join(',')
    // Family sees institution, type and value — never account/folio numbers or nominee names
    const assets = await pool.query(`
      SELECT id, asset_class, institution_name, COALESCE(primary_source, source) AS source,
             current_value_paise, has_nominee, last_synced_at
        FROM canonical_assets
       WHERE user_id = $1 AND is_active = true AND asset_class IN (${placeholders})
       ORDER BY current_value_paise DESC NULLS LAST
    `, [m.user_id, ...sharedClasses])

    const summary: Record<string, number> = {}
    const rows = assets.rows.map((a: any) => {
      const value = Number(a.current_value_paise) || 0
      summary[a.asset_class] = (summary[a.asset_class] ?? 0) + value
      return { ...a, current_value_paise: value }
    })

    return { member: safeMember, assets: rows, summary, sharesNothing: false }
  },
  // Get combined net worth history for chart
  async getCombinedHistory(
    pool:    Pool,
    vaultId: string,
    userId:  string,
    months:  number = 12
  ): Promise<{
    month:      string
    totalPaise: number
    members:    Record<string, number>
  }[]> {
    await verifyVaultAccess(pool, vaultId, userId)

    const result = await pool.query(`
      SELECT
        -- As text: a DATE parsed into a JS Date at local midnight shifts a day in non-UTC timezones
        to_char(snapshot_month, 'YYYY-MM-DD') AS snapshot_month,
        total_paise,
        member_breakdown
      FROM family_networth_snapshots
      WHERE vault_id = $1
      ORDER BY snapshot_month DESC
      LIMIT $2
    `, [vaultId, months])

    return result.rows.map(r => ({
      month:      r.snapshot_month,
      totalPaise: parseInt(r.total_paise),
      members:    r.member_breakdown ?? {}
    })).reverse()
  },

  // Family estate readiness
  async getEstateReadiness(
    pool:    Pool,
    vaultId: string,
    userId:  string
  ): Promise<{
    overallScore: number
    members:      EstateReadinessPerMember[]
  }> {
    await verifyVaultAccess(pool, vaultId, userId)

    const members = await pool.query(`
      SELECT fvm.id AS member_id, fvm.user_id, fvm.display_name, fvm.invited_name, fvm.avatar_color,
             fvm.share_total_networth
        FROM family_vault_members fvm
       WHERE fvm.vault_id = $1 AND fvm.status = 'active' AND fvm.user_id IS NOT NULL
       ORDER BY fvm.accepted_at ASC NULLS LAST
    `, [vaultId])
    await mergeUserContacts(members.rows, 'user_id', 'family', { user_name_enc: 'nameEnc' })

    const results: EstateReadinessPerMember[] = []

    for (const m of members.rows) {
      // A member who keeps their assets private shares no estate details either (account
      // counts, nominee coverage, will status). They still see their own row.
      if (m.share_total_networth === false && m.user_id !== userId) {
        results.push({
          memberId: m.member_id, userId: m.user_id, name: memberName(m), avatarColor: m.avatar_color,
          nomineePct: 0, hasWill: false, willStatus: null, estateScore: 0,
          totalAccounts: 0, accountsWithNominee: 0, accountsWithoutNominee: 0, accountsUnverified: 0,
          isPrivate: true,
        })
        continue
      }

      // has_nominee is tri-state: NULL means the source didn't report it (unverified), not "missing"
      const nomineeResult = await pool.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE has_nominee = true)::int AS with_nominee,
          COUNT(*) FILTER (WHERE has_nominee = false)::int AS without_nominee
        FROM canonical_assets
        WHERE user_id = $1
        AND asset_class IN (
          'BANK_ACCOUNT','FIXED_DEPOSIT','MUTUAL_FUND',
          'EQUITY','NPS','INSURANCE_LIFE','EPF'
        )
        AND is_active = true
      `, [m.user_id])

      const total       = nomineeResult.rows[0].total
      const withNominee = nomineeResult.rows[0].with_nominee
      const nomineePct  = total > 0 ? Math.round(withNominee / total * 100) : 0

      const willResult = await pool.query(`
        SELECT status FROM wills
         WHERE user_id = $1
         ORDER BY CASE WHEN status IN ('completed','signed') THEN 0 ELSE 1 END, updated_at DESC NULLS LAST
         LIMIT 1
      `, [m.user_id])
      const willStatus = willResult.rows[0]?.status ?? null
      const hasWill = willStatus === 'completed' || willStatus === 'signed'

      // 70% nominee coverage + 30% will. With no linked accounts the nominee part can't be
      // assessed, so it doesn't drag the score to zero — the UI says "no accounts linked".
      const estateScore = total > 0
        ? Math.round(nomineePct * 0.7 + (hasWill ? 30 : 0))
        : (hasWill ? 30 : 0)

      results.push({
        memberId:    m.member_id,
        userId:      m.user_id,
        name:        memberName(m),
        avatarColor: m.avatar_color,
        nomineePct,
        hasWill,
        willStatus,
        estateScore,
        totalAccounts:          total,
        accountsWithNominee:    withNominee,
        accountsWithoutNominee: nomineeResult.rows[0].without_nominee,
        accountsUnverified:     total - withNominee - nomineeResult.rows[0].without_nominee,
        isPrivate:              false,
      })
    }

    // Private members can't be assessed, so they don't pull the family score down
    const scored = results.filter(r => !r.isPrivate)
    const overallScore = scored.length > 0
      ? Math.round(scored.reduce((s, r) => s + r.estateScore, 0) / scored.length)
      : 0

    return { overallScore, members: results }
  },

  /**
   * Upsert this month's snapshot from a freshly computed combined net worth. Called whenever the
   * family views the vault and by the month-end job, so the trend chart doesn't depend on the
   * cron landing on the exact last evening of the month.
   */
  async recordSnapshot(
    pool:    Pool,
    vaultId: string,
    data:    { totalPaise: number; members: MemberSummary[]; byAssetClass: Record<string, number>; memberCount: number },
    month:   string = currentSnapshotMonth()
  ): Promise<void> {
    const memberBreakdown = Object.fromEntries(
      data.members.map(m => [m.userId, { name: m.name, totalPaise: m.totalPaise }])
    )
    await pool.query(`
      INSERT INTO family_networth_snapshots (
        vault_id, snapshot_month, total_paise, member_breakdown, asset_breakdown, member_count
      ) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (vault_id, snapshot_month)
      DO UPDATE SET
        total_paise      = EXCLUDED.total_paise,
        member_breakdown = EXCLUDED.member_breakdown,
        asset_breakdown  = EXCLUDED.asset_breakdown,
        member_count     = EXCLUDED.member_count
    `, [vaultId, month, data.totalPaise, JSON.stringify(memberBreakdown), JSON.stringify(data.byAssetClass), data.memberCount])
  },
}

interface MemberSummary {
  memberId:     string
  userId:       string
  name:         string
  avatarColor:  string
  relationship: string
  totalPaise:   number
  byAssetClass: Record<string, number>
  sharesNothing:boolean
}

interface EstateReadinessPerMember {
  memberId:            string
  userId:              string
  name:                string
  avatarColor:         string
  nomineePct:          number
  hasWill:             boolean
  willStatus:          string | null
  estateScore:         number
  totalAccounts:       number
  accountsWithNominee: number
  accountsWithoutNominee: number
  accountsUnverified:  number
  isPrivate:           boolean
}

/** First day of the current month in IST (YYYY-MM-01), independent of the server's timezone. */
export function currentSnapshotMonth(now = Date.now()): string {
  return new Date(now + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 7) + '-01'
}

export async function verifyVaultAccess(
  pool:    Pool,
  vaultId: string,
  userId:  string
): Promise<void> {
  const result = await pool.query(`
    SELECT 1 FROM family_vaults WHERE id = $1 AND primary_user_id = $2
    UNION
    SELECT 1 FROM family_vault_members
    WHERE vault_id = $1 AND user_id = $2 AND status = 'active'
  `, [vaultId, userId])

  if (!result.rows.length) {
    throw new Error('You do not have access to this family vault')
  }
}
