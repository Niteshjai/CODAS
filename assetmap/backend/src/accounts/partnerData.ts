// Read models for the B2B gateway's legacy partner transforms (/b2b/v1/user/:id/...), served by
// accounts' internal API to the `gateway` caller only. Each query is the one the gateway used to
// run against these tables itself (column lists, filters and ordering unchanged), so the partner
// JSON stays identical. Values keep the types pg returns (bigint and numeric as strings; DATE
// columns as 'YYYY-MM-DD' text, which the gateway client turns back into the Date pg would give).
// Never account numbers, nominee names or transaction narrations: transactions are reduced to the
// salary-credit aggregate here.
import type { Pool } from 'pg'

export type PartnerAssetView = 'estate' | 'portfolio' | 'insurance' | 'payroll'
export const PARTNER_ASSET_VIEWS: readonly PartnerAssetView[] = ['estate', 'portfolio', 'insurance', 'payroll']

const ASSET_VIEW_SQL: Record<PartnerAssetView, string> = {
  estate: `
    SELECT
      asset_class, institution_name, asset_name,
      asset_subtype, current_value_paise,
      has_nominee,
      title_status, ownership_type,
      opened_date::text AS opened_date, maturity_date::text AS maturity_date,
      last_transaction_date::text AS last_transaction_date,
      is_active, is_dormant,
      document_available,
      ai_anomaly_flag, ai_anomaly_reason,
      ai_risk_level, ai_summary,
      last_synced_at
    FROM canonical_assets
    WHERE user_id = $1 AND is_active = true
    ORDER BY current_value_paise DESC`,
  portfolio: `
    SELECT
      id, asset_class, institution_name, asset_name,
      asset_subtype, current_value_paise,
      invested_value_paise, gain_loss_paise,
      gain_loss_pct, quantity, unit,
      maturity_date::text AS maturity_date, has_nominee,
      ai_risk_level, ai_liquidity_score,
      ai_summary, ai_anomaly_flag,
      title_status, ownership_type,
      document_available
    FROM canonical_assets
    WHERE user_id = $1 AND is_active = true
    ORDER BY current_value_paise DESC`,
  insurance: `
    SELECT asset_class, current_value_paise,
           institution_name
    FROM canonical_assets
    WHERE user_id = $1 AND is_active = true`,
  payroll: `
    SELECT asset_class, current_value_paise
    FROM canonical_assets
    WHERE user_id = $1 AND is_active = true`,
}

export async function partnerAssets(pool: Pool, userId: string, view: PartnerAssetView): Promise<any[]> {
  return (await pool.query(ASSET_VIEW_SQL[view], [userId])).rows
}

export async function partnerNetworthHistory(pool: Pool, userId: string): Promise<any[]> {
  return (await pool.query(`
    SELECT month::text AS month, total_paise
    FROM networth_monthly
    WHERE user_id = $1
    ORDER BY networth_monthly.month DESC LIMIT 24
  `, [userId])).rows
}

export async function partnerInsuranceGap(pool: Pool, userId: string): Promise<any | null> {
  return (await pool.query(`
    SELECT * FROM insurance_gap_analysis
    WHERE user_id = $1
    ORDER BY created_at DESC LIMIT 1
  `, [userId])).rows[0] ?? null
}

export async function partnerInsurancePolicies(pool: Pool, userId: string): Promise<any[]> {
  // insurance_policies has no has_nominee column (the gateway's old query selected one and failed);
  // a policy has a nominee when an encrypted nominee name is stored. The name itself never leaves.
  return (await pool.query(`
    SELECT policy_type, insurer_name,
           sum_assured_paise, policy_status,
           policy_end_date::text AS policy_end_date,
           (nominee_name_enc IS NOT NULL) AS has_nominee
    FROM insurance_policies
    WHERE user_id = $1 AND is_active = true
  `, [userId])).rows
}

/**
 * AA transactions: date TIMESTAMPTZ, narration, type 'CREDIT'/'DEBIT' (older rows may say CR/DR),
 * amount DECIMAL in rupees. Salary is summed per month in integer paise; the aggregate is
 * { months, avg_salary, last_credit }.
 */
export async function partnerSalaryCredits(pool: Pool, userId: string): Promise<any> {
  return (await pool.query(`
    SELECT
      COUNT(*)            AS months,
      AVG(monthly_total)  AS avg_salary,
      MAX(last_credit)    AS last_credit
    FROM (
      SELECT
        DATE_TRUNC('month', t.date)               AS month_date,
        MAX(t.date)                               AS last_credit,
        SUM(ROUND(ABS(t.amount) * 100))::BIGINT   AS monthly_total
      FROM transactions t
      WHERE t.user_id = $1
      AND UPPER(t.type) IN ('CREDIT', 'CR')
      AND COALESCE(t.narration, '') ILIKE ANY(
        ARRAY['%salary%','%sal%','%payroll%','%neft%']
      )
      AND t.date >= NOW() - INTERVAL '12 months'
      GROUP BY DATE_TRUNC('month', t.date)
    ) monthly
  `, [userId])).rows[0]
}
