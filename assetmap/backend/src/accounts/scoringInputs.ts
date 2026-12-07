// Read models over accounts' tables for other services (loan scoring today; nominee/recovery and the
// family vault later), served by accounts' internal API. Values keep the types pg returns for the
// stored columns (bigint as string), so callers do their own Number() as before. Nothing here returns
// account numbers (encrypted or not) or transaction narrations: transactions are reduced to
// aggregates inside accounts.
import type { Pool } from 'pg'
import type { InternalAsset, AnomalySummary, AlertsSummary, TransactionSummary } from '../platform/accountsClient'

export interface AssetFilter { activeOnly?: boolean; classes?: string[] }

export async function listUserAssets(pool: Pool, userId: string, f: AssetFilter = {}): Promise<InternalAsset[]> {
  const params: unknown[] = [userId]
  let where = 'user_id = $1'
  if (f.activeOnly) where += ' AND is_active = true'
  if (f.classes && f.classes.length) { params.push(f.classes); where += ` AND asset_class = ANY($${params.length})` }
  const r = await pool.query(`
    SELECT id, asset_class, asset_subtype, asset_name, institution_name, institution_type,
           COALESCE(primary_source, source) AS source, current_value_paise, has_nominee,
           title_status, ownership_type, ai_anomaly_flag, ai_liquidity_score, is_active,
           opened_date::text AS opened_date, created_at, last_synced_at
      FROM canonical_assets
     WHERE ${where}
     ORDER BY current_value_paise DESC NULLS LAST, id
  `, params)
  return r.rows
}

/** Active BANK_ACCOUNT rows that are genuinely new in the last `days` days. */
export async function countNewBankAccounts(pool: Pool, userId: string, days: number): Promise<number> {
  // The agent creates every row on its first run, so created_at only means "new account" once the
  // user's canonical history is older than the window; a known opened_date overrides that.
  const r = await pool.query(`
    WITH first_seen AS (
      SELECT MIN(created_at) AS at FROM canonical_assets WHERE user_id = $1
    )
    SELECT COUNT(*) AS new_count
    FROM canonical_assets ca, first_seen fs
    WHERE ca.user_id = $1
    AND ca.asset_class = 'BANK_ACCOUNT'
    AND ca.is_active = true
    AND (
      (ca.opened_date IS NOT NULL AND ca.opened_date >= CURRENT_DATE - $2::int)
      OR (ca.opened_date IS NULL
          AND ca.created_at > NOW() - make_interval(days => $2::int)
          AND ca.created_at > fs.at + make_interval(days => $2::int))
    )
  `, [userId, days])
  return parseInt(r.rows[0].new_count) || 0
}

/**
 * Open agent anomalies de-duplicated (one per fingerprint; older rows collapse on type + asset or
 * description), ignoring ones on deactivated assets or not seen for `lastSeenDays`; plus active
 * assets carrying an AI anomaly flag that have no anomaly row at all.
 */
export async function summariseAnomalies(pool: Pool, userId: string, lastSeenDays: number): Promise<AnomalySummary> {
  const open = await pool.query(`
    SELECT COUNT(DISTINCT COALESCE(
             an.fingerprint,
             an.anomaly_type || ':' || COALESCE(an.canonical_id::text, an.description, '')
           )) AS unresolved,
           COALESCE(array_agg(DISTINCT an.anomaly_type), '{}') AS types
    FROM asset_anomalies an
    LEFT JOIN canonical_assets ca ON ca.id = an.canonical_id AND ca.user_id = an.user_id
    WHERE an.user_id = $1
    AND an.is_resolved = false
    AND an.last_seen_at > NOW() - make_interval(days => $2::int)
    AND (an.canonical_id IS NULL OR ca.is_active IS NOT FALSE)
  `, [userId, lastSeenDays])
  const flags = await pool.query(`
    SELECT COUNT(*) AS n
    FROM canonical_assets ca
    WHERE ca.user_id = $1
    AND ca.ai_anomaly_flag = true
    AND ca.is_active = true
    AND NOT EXISTS (
      SELECT 1 FROM asset_anomalies an
       WHERE an.user_id = ca.user_id AND an.canonical_id = ca.id
    )
  `, [userId])
  return {
    openCount: parseInt(open.rows[0].unresolved) || 0,
    types: open.rows[0].types ?? [],
    assetFlagsWithoutAnomaly: parseInt(flags.rows[0].n) || 0,
  }
}

export async function summariseAlerts(pool: Pool, userId: string, days: number): Promise<AlertsSummary> {
  const r = await pool.query(`
    SELECT severity, COUNT(*) AS n
    FROM user_alerts
    WHERE user_id = $1 AND created_at > NOW() - make_interval(days => $2::int)
    GROUP BY severity
  `, [userId, days])
  const bySeverity: Record<string, number> = {}
  let total = 0
  for (const row of r.rows) {
    const n = parseInt(row.n) || 0
    bySeverity[String(row.severity)] = n
    total += n
  }
  return { days, total, bySeverity }
}

// AA transactions live in `transactions` (020 + 033): date TIMESTAMPTZ, narration TEXT, type
// 'CREDIT' | 'DEBIT' (older rows may carry a sign or 'CR'/'DR'), amount DECIMAL(15,2) in rupees.
// The subquery maps them onto the names the scorers use; amount_paise is ROUND(ABS(amount) * 100).
const USER_TRANSACTIONS_SQL = `(
  SELECT
    t.user_id,
    t.date                                              AS value_date,
    COALESCE(t.narration, '')                           AS description,
    CASE
      WHEN UPPER(t.type) IN ('CREDIT', 'CR') THEN 'CREDIT'
      WHEN UPPER(t.type) IN ('DEBIT',  'DR') THEN 'DEBIT'
    END                                                 AS transaction_type,
    ROUND(ABS(t.amount) * 100)::BIGINT                  AS amount_paise
  FROM transactions t
  WHERE t.user_id = $1
)`

export async function summariseTransactions(pool: Pool, userId: string): Promise<TransactionSummary> {
  const income = await pool.query(`
    SELECT
      DATE_TRUNC('month', value_date) AS month,
      SUM(amount_paise)               AS monthly_income,
      COUNT(*)                        AS credit_count
    FROM ${USER_TRANSACTIONS_SQL} tx
    WHERE user_id = $1
    AND transaction_type = 'CREDIT'
    AND description ILIKE ANY(
      ARRAY['%salary%','%sal%','%payroll%','%neft%','%imps%',
            '%income%','%stipend%','%wages%']
    )
    AND value_date >= NOW() - INTERVAL '12 months'
    GROUP BY DATE_TRUNC('month', value_date)
    ORDER BY month DESC
  `, [userId])

  const emi = await pool.query(`
    SELECT COALESCE(SUM(amount_paise), 0) AS monthly_obligations
    FROM ${USER_TRANSACTIONS_SQL} tx
    WHERE user_id = $1
    AND transaction_type = 'DEBIT'
    AND description ILIKE ANY(ARRAY['%emi%','%loan%','%repay%'])
    AND value_date >= NOW() - INTERVAL '3 months'
  `, [userId])

  // Narrations carry per-payment reference numbers and dates, so one loan's EMIs are counted once
  // by their letters-only narration. A returned ECS/NACH debit is a bounce, not another loan.
  const loans = await pool.query(`
    SELECT
      COUNT(DISTINCT NULLIF(TRIM(regexp_replace(LOWER(description), '[^a-z]+', ' ', 'g')), ''))
                                  AS loan_count,
      COALESCE(SUM(amount_paise), 0) AS total_monthly_emi
    FROM ${USER_TRANSACTIONS_SQL} tx
    WHERE user_id = $1
    AND transaction_type = 'DEBIT'
    AND description ILIKE ANY(ARRAY['%emi%','%loan%','%repay%','%ecs%'])
    AND NOT description ILIKE ANY(ARRAY['%bounce%','%returned%','%insufficient%','%nsf%','%dishonour%'])
    AND value_date >= NOW() - INTERVAL '3 months'
  `, [userId])

  const nsf = await pool.query(`
    SELECT COUNT(*) AS nsf_count
    FROM ${USER_TRANSACTIONS_SQL} tx
    WHERE user_id = $1
    AND description ILIKE ANY(
      ARRAY['%bounce%','%returned%','%insufficient%',
            '%nsf%','%dishonour%']
    )
    AND value_date >= NOW() - INTERVAL '12 months'
  `, [userId])

  const beh = await pool.query(`
    SELECT
      COUNT(*)                                AS total_tx,
      COUNT(DISTINCT DATE_TRUNC('month', value_date))
                                              AS active_months,
      SUM(CASE WHEN transaction_type = 'CREDIT' THEN amount_paise ELSE 0 END)
                                              AS total_credits,
      SUM(CASE WHEN transaction_type = 'DEBIT'  THEN amount_paise ELSE 0 END)
                                              AS total_debits,
      COUNT(CASE WHEN description ILIKE ANY(
              ARRAY['%bounce%','%returned%','%nsf%']
            ) THEN 1 END)                    AS bounce_count,
      COUNT(CASE WHEN description ILIKE ANY(
              ARRAY['%mutual fund%','%sip%','%nps%','%ppf%']
            ) THEN 1 END)                    AS investment_tx_count
    FROM ${USER_TRANSACTIONS_SQL} tx
    WHERE user_id = $1
    AND value_date >= NOW() - INTERVAL '12 months'
  `, [userId])

  const b = beh.rows[0]
  return {
    incomeMonths: income.rows.map(r => ({
      month: new Date(r.month).toISOString(),
      incomePaise: parseInt(r.monthly_income),
      creditCount: parseInt(r.credit_count),
    })),
    emiDebits3mPaise: parseInt(emi.rows[0].monthly_obligations),
    loans3m: {
      count: parseInt(loans.rows[0].loan_count) || 0,
      totalPaise: parseInt(loans.rows[0].total_monthly_emi) || 0,
    },
    bounces12m: parseInt(nsf.rows[0].nsf_count) || 0,
    behaviour12m: {
      totalTx: parseInt(b.total_tx) || 0,
      activeMonths: parseInt(b.active_months) || 0,
      creditsPaise: parseInt(b.total_credits) || 0,
      debitsPaise: parseInt(b.total_debits) || 0,
      bounceCount: parseInt(b.bounce_count) || 0,
      investmentTxCount: parseInt(b.investment_tx_count) || 0,
    },
  }
}
