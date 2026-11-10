import { pool } from '../db/connection';
import { decryptPII } from '../utils/encryption';

// ═══════════════════════════════════════════════════════════════
// Insurance Policy Model — reads `insurance_policies` (migration 006).
// Rows are written by insuranceGapFinder.processAAInsuranceData after an AA refresh.
// The table has no account_id: a policy belongs to a user and is keyed by
// (user_id, source, source_policy_id), where source_policy_id is the (masked) policy
// number the AA snapshot carries as its account_ref.
// ═══════════════════════════════════════════════════════════════

export interface InsurancePolicy {
  id: string;
  userId: string;
  policyNumber: string | null;
  policyType: string | null;
  planName: string | null;
  insurer: string | null;
  sumAssured: number | null;        // rupees
  premiumAmount: number | null;     // rupees
  premiumFrequency: string | null;
  startDate: string | null;
  endDate: string | null;
  maturityDate: string | null;
  nominee: string | null;
  nomineeRelation: string | null;
  status: string | null;
  source: string;
  fetchedAt: string;
}

const safeDecrypt = (v: string | null): string | null => {
  if (!v) return null;
  try { return decryptPII(v); } catch { return null; }
};

export const InsurancePolicyModel = {
  /**
   * Policies behind one AA account snapshot: the snapshot's masked policy number is the
   * policy's source_policy_id; same-insurer policies with another id are not returned.
   */
  async findByAccountId(accountId: string): Promise<InsurancePolicy[]> {
    if (process.env.MOCK_MODE === 'true') {
      return getMockPolicies();
    }
    const snap = await pool.query(
      'SELECT user_id, account_ref_encrypted, institution_name FROM asset_snapshots_aa WHERE id = $1',
      [accountId]
    );
    if (!snap.rows.length) return [];
    const { user_id: userId, account_ref_encrypted, institution_name } = snap.rows[0];
    const ref = safeDecrypt(account_ref_encrypted);
    const result = await pool.query(
      `SELECT * FROM insurance_policies
        WHERE user_id = $1 AND is_active
          AND (source_policy_id = $2 OR ($2 IS NULL AND lower(insurer_name) = lower($3)))
        ORDER BY policy_start_date DESC NULLS LAST`,
      [userId, ref, institution_name]
    );
    return result.rows.map(mapRow);
  },

  async findByUserId(userId: string): Promise<InsurancePolicy[]> {
    if (process.env.MOCK_MODE === 'true') {
      return getMockPolicies();
    }
    const result = await pool.query(
      'SELECT * FROM insurance_policies WHERE user_id = $1 AND is_active ORDER BY policy_start_date DESC NULLS LAST',
      [userId]
    );
    return result.rows.map(mapRow);
  },

  /** Soft-delete every policy of a user from one source (e.g. when the AA consent is revoked). */
  async deactivateBySource(userId: string, source: string): Promise<number> {
    const result = await pool.query(
      'UPDATE insurance_policies SET is_active = false, updated_at = NOW() WHERE user_id = $1 AND source = $2 AND is_active',
      [userId, source]
    );
    return result.rowCount || 0;
  },
};

const paiseToRupees = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v) / 100);

function mapRow(row: any): InsurancePolicy {
  return {
    id: row.id,
    userId: row.user_id,
    policyNumber: safeDecrypt(row.policy_number_enc),
    policyType: row.policy_type,
    planName: row.plan_name,
    insurer: row.insurer_name,
    sumAssured: paiseToRupees(row.sum_assured_paise),
    premiumAmount: paiseToRupees(row.premium_paise),
    premiumFrequency: row.premium_frequency,
    startDate: row.policy_start_date,
    endDate: row.policy_end_date,
    maturityDate: row.maturity_date,
    nominee: safeDecrypt(row.nominee_name_enc),
    nomineeRelation: row.nominee_relation,
    status: row.policy_status,
    source: row.source,
    fetchedAt: row.fetched_at,
  };
}

function getMockPolicies(): InsurancePolicy[] {
  const base = { userId: 'mock-user', nomineeRelation: null, endDate: null, source: 'aa', fetchedAt: new Date().toISOString() };
  return [
    { ...base, id: 'mock-pol-1', policyNumber: 'LIC-2345678', policyType: 'ENDOWMENT', planName: 'Jeevan Anand', insurer: 'LIC of India', sumAssured: 2500000, premiumAmount: 24000, premiumFrequency: 'ANNUALLY', startDate: '2015-04-01', maturityDate: '2035-04-01', nominee: 'Jane Sterling', status: 'ACTIVE' },
    { ...base, id: 'mock-pol-2', policyNumber: 'ICICI-P-567', policyType: 'TERM', planName: 'iProtect Smart', insurer: 'ICICI Prudential', sumAssured: 10000000, premiumAmount: 15000, premiumFrequency: 'ANNUALLY', startDate: '2020-08-15', maturityDate: '2050-08-15', nominee: 'Jane Sterling', status: 'ACTIVE' },
  ];
}
