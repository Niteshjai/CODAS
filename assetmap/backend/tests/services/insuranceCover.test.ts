import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { insuranceGapFinder } from '../../src/services/insuranceGapFinder';
import { listUserPolicies, deriveRenewal, maskPolicyNumber, daysBetween } from '../../src/services/insurancePolicies';
import crypto from 'crypto';

const TODAY = '2026-03-01';
const base = { startDate: null, endDate: null, maturityDate: null, premiumFrequency: null, status: 'ACTIVE' };

export function registerInsuranceCoverTests() {
  describe('insurance policies list, renewals and cover vs need', () => {
    let userId: string;

    const addPolicy = (cols: Record<string, any>) => {
      const row: Record<string, any> = { policy_type: 'LIFE', policy_status: 'ACTIVE', source: 'aa', is_active: true, ...cols };
      const keys = Object.keys(row);
      return pool.query(
        `INSERT INTO insurance_policies (user_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
        [userId, ...keys.map(k => row[k])]
      );
    };
    const addCanonical = (cols: Record<string, any>) => {
      const row: Record<string, any> = { current_value_paise: 0, source: 'setu_aa', primary_source: 'setu_aa', ...cols };
      const keys = Object.keys(row);
      return pool.query(
        `INSERT INTO canonical_assets (user_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
        [userId, ...keys.map(k => row[k])]
      );
    };

    beforeAll(async () => {
      const res = await pool.query(
        `INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id`,
        [crypto.randomBytes(16).toString('hex'), 'Insurance Cover User']
      );
      userId = res.rows[0].id;
    });

    afterAll(async () => {
      if (!userId) return;
      await pool.query('DELETE FROM insurance_gap_analysis WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM insurance_policies WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM canonical_assets WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    });

    // ── pure derivation ──
    it('masks a policy number to its last 4 characters', () => {
      expect(maskPolicyNumber('LIC1234567890')).toBe('••••7890');
      expect(maskPolicyNumber('123')).toBe('••••');
      expect(maskPolicyNumber(null)).toBe(null);
    });

    it('estimates the next premium from start date and frequency and flags it estimated', () => {
      const r = deriveRenewal({ ...base, startDate: '2020-03-15', premiumFrequency: 'ANNUALLY' }, TODAY);
      expect(r.nextPremiumDate).toBe('2026-03-15');
      expect(r.premiumDueInDays).toBe(14);
      expect(r.nextPremiumEstimated).toBe(true);
      expect(r.dueSoon).toBe(true);
      expect(r.dueReasons).toEqual(['PREMIUM_DUE']);
    });

    it('does not flag a premium due in more than 30 days', () => {
      const r = deriveRenewal({ ...base, startDate: '2020-05-15', premiumFrequency: 'ANNUALLY' }, TODAY);
      expect(r.nextPremiumDate).toBe('2026-05-15');
      expect(r.dueSoon).toBe(false);
    });

    it('steps monthly premiums without day drift (31st clamps to month end)', () => {
      const r = deriveRenewal({ ...base, startDate: '2025-01-31', premiumFrequency: 'MONTHLY' }, '2026-02-10');
      expect(r.nextPremiumDate).toBe('2026-02-28');
      const q = deriveRenewal({ ...base, startDate: '2025-01-15', premiumFrequency: 'QUARTERLY' }, '2026-03-01');
      expect(q.nextPremiumDate).toBe('2026-04-15');
    });

    it('produces no premium date without a frequency, start date, or when the policy ends first', () => {
      expect(deriveRenewal({ ...base, startDate: '2020-03-15' }, TODAY).nextPremiumDate).toBe(null);
      expect(deriveRenewal({ ...base, premiumFrequency: 'ANNUALLY' }, TODAY).nextPremiumDate).toBe(null);
      const r = deriveRenewal({ ...base, startDate: '2020-03-15', premiumFrequency: 'ANNUALLY', endDate: '2026-03-10' }, TODAY);
      expect(r.nextPremiumDate).toBe(null);
      expect(r.dueReasons).toEqual(['ENDS_SOON']);
    });

    it('flags end/maturity within 60 days as due soon, using the earlier date', () => {
      expect(deriveRenewal({ ...base, endDate: '2026-04-30' }, TODAY).dueReasons).toEqual(['ENDS_SOON']); // 60 days
      expect(deriveRenewal({ ...base, endDate: '2026-05-01' }, TODAY).dueSoon).toBe(false);              // 61 days
      const r = deriveRenewal({ ...base, endDate: '2030-01-01', maturityDate: '2026-03-20' }, TODAY);
      expect(r.endDate).toBe('2026-03-20');
      expect(r.endsInDays).toBe(19);
      expect(daysBetween('2026-03-01', '2026-03-20')).toBe(19);
    });

    it('marks an expired ACTIVE policy "check status" and ignores non-active policies', () => {
      const expired = deriveRenewal({ ...base, startDate: '2010-01-01', premiumFrequency: 'ANNUALLY', maturityDate: '2026-02-01' }, TODAY);
      expect(expired.checkStatus).toBe(true);
      expect(expired.dueSoon).toBe(false);
      expect(expired.nextPremiumDate).toBe(null);
      const lapsed = deriveRenewal({ ...base, status: 'LAPSED', startDate: '2020-03-15', premiumFrequency: 'ANNUALLY', endDate: '2026-03-10' }, TODAY);
      expect(lapsed.dueSoon).toBe(false);
      expect(lapsed.checkStatus).toBe(false);
    });

    // ── policies list ──
    it('lists stored policies with a masked number and never the full number', async () => {
      await addPolicy({
        policy_number_enc: encryptPII('LIC1234567890'), insurer_name: 'LIC of India', plan_name: 'Jeevan Anand',
        policy_type: 'ENDOWMENT', sum_assured_paise: 50000000, premium_paise: 2400000, premium_frequency: 'ANNUALLY',
        policy_start_date: '2015-03-15', maturity_date: '2035-03-15', nominee_name_enc: encryptPII('Asha'), source_policy_id: 'LIC1234567890',
      });
      const items = await listUserPolicies(pool, userId, TODAY);
      expect(items).toHaveLength(1);
      expect(items[0].policyNumberMasked).toBe('••••7890');
      expect(JSON.stringify(items)).not.toContain('LIC1234567890');
      expect(JSON.stringify(items)).not.toContain('234567890');
      expect(items[0].startDate).toBe('2015-03-15');
      expect(items[0].nomineePresent).toBe(true);
      expect(items[0].sourceLabel).toBe('Account Aggregator');
      expect(items[0].renewal.dueSoon).toBe(true); // premium 2026-03-15, estimated
    });

    it('excludes inactive policies', async () => {
      await addPolicy({
        policy_number_enc: encryptPII('OLD-0000'), insurer_name: 'Old Insurer', policy_type: 'HEALTH',
        sum_assured_paise: 100000, is_active: false, source_policy_id: 'OLD-0000',
      });
      const items = await listUserPolicies(pool, userId, TODAY);
      expect(items.some(i => i.insurer === 'Old Insurer')).toBe(false);
    });

    it('de-duplicates canonical rows that match a stored policy and lists the rest with their origin', async () => {
      // Same policy as the LIC row (matching last 4), no nominee info on it
      await addCanonical({ asset_class: 'INSURANCE_LIFE', asset_subtype: 'LIFE', institution_name: 'LIC of India', account_ref_enc: encryptPII('LIC1234567890'), current_value_paise: 50000000 });
      // Different policy, only known to the agent; nominee missing
      const health = await addCanonical({ asset_class: 'INSURANCE_HEALTH', asset_subtype: 'HEALTH', institution_name: 'Star Health', account_ref_enc: encryptPII('SH99998888'), has_nominee: false, current_value_paise: 1000000 });
      await addCanonical({ asset_class: 'INSURANCE_OTHER', institution_name: 'Acko', account_ref_enc: encryptPII('AK11112222'), has_nominee: null });

      const items = await listUserPolicies(pool, userId, TODAY);
      expect(items).toHaveLength(3);
      expect(items.filter(i => i.origin === 'insurance_policies')).toHaveLength(1);
      const star = items.find(i => i.insurer === 'Star Health')!;
      expect(star.origin).toBe('canonical_assets');
      expect(star.policyNumberMasked).toBe('••••8888');
      expect(star.policyType).toBe('HEALTH');
      expect(star.sumAssuredPaise).toBe(null);
      expect(star.reportedValuePaise).toBe(1000000);
      expect(star.nomineePresent).toBe(false);
      expect(star.nomineeAssetId).toBe(health.rows[0].id);
      expect(star.sourceLabel).toBe('Account Aggregator');
      const acko = items.find(i => i.insurer === 'Acko')!;
      expect(acko.policyType).toBe('OTHER');
      expect(acko.nomineePresent).toBe(null);
      expect(acko.nomineeAssetId).toBe(null); // INSURANCE_OTHER is not a nominee-update class
    });

    it('links a stored policy without a nominee to its matching canonical asset id', async () => {
      const r = await addPolicy({
        policy_number_enc: encryptPII('HDFC5550001'), insurer_name: 'HDFC Life', policy_type: 'TERM',
        sum_assured_paise: 100000000, source_policy_id: 'HDFC5550001',
      });
      const canon = await addCanonical({ asset_class: 'INSURANCE_LIFE', asset_subtype: 'TERM', institution_name: 'HDFC Life', account_ref_enc: encryptPII('HDFC5550001'), has_nominee: false });
      const items = await listUserPolicies(pool, userId, TODAY);
      const hdfc = items.find(i => i.id === r.rows[0].id)!;
      expect(hdfc.nomineePresent).toBe(false);
      expect(hdfc.nomineeAssetId).toBe(canon.rows[0].id);
      expect(items.filter(i => i.insurer === 'HDFC Life')).toHaveLength(1);
    });

    // ── gap analysis ──
    it('gap analysis counts stored AA policies once, not their canonical copies', async () => {
      const fresh = (await pool.query(`INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, 'Gap User') RETURNING id`, [crypto.randomBytes(16).toString('hex')])).rows[0].id;
      try {
        await insuranceGapFinder.processAAInsuranceData(pool, fresh, [
          { policyNumber: 'XXXX1111', insurerName: 'HDFC Life', policyType: 'TERM_INSURANCE', sumAssured: 5000000, premium: 9000, premiumFrequency: 'ANNUALLY', policyStartDate: '2022-01-01', policyStatus: 'ACTIVE' },
          { policyNumber: 'XXXX2222', insurerName: 'Star Health', policyType: 'HEALTH_INSURANCE', sumAssured: 500000, policyStatus: 'ACTIVE' },
          { policyNumber: 'XXXX3333', insurerName: 'Lapsed Co', policyType: 'LIFE', sumAssured: 9000000, policyStatus: 'LAPSED' },
        ]);
        // the agent's copy of the HDFC policy carries the same value
        await pool.query(
          `INSERT INTO canonical_assets (user_id, asset_class, asset_subtype, institution_name, current_value_paise, source, primary_source)
           VALUES ($1, 'INSURANCE_LIFE', 'TERM', 'HDFC Life', 500000000, 'setu_aa', 'setu_aa')`, [fresh]);

        expect(await insuranceGapFinder.getCoverVsNeed(pool, fresh)).toBe(null); // no profile yet

        const a = await insuranceGapFinder.analyzeGaps(pool, fresh, {
          annualIncomePaise: 1200000_00, age: 30, dependentsCount: 1, outstandingLoansPaise: 0, monthlyExpensesPaise: 0,
        });
        expect(a.totalTermCoverPaise).toBe(5000000_00);
        expect(a.totalLifeCoverPaise).toBe(5000000_00);   // term counts as life; the lapsed LIFE policy does not
        expect(a.totalHealthCoverPaise).toBe(500000_00);
        expect(a.recommendedLifePaise).toBe(14400000_00); // 12 x income
        expect(a.healthGapPaise).toBe(500000_00);         // 2 people x 5L - 5L

        const cv = await insuranceGapFinder.getCoverVsNeed(pool, fresh);
        expect(cv.life.havePaise).toBe(a.totalLifeCoverPaise);
        expect(cv.life.needPaise).toBe(a.recommendedLifePaise);
        expect(cv.life.gapPaise).toBe(a.lifeGapPaise);
        expect(cv.health.gapPaise).toBe(a.healthGapPaise);
        expect(cv.term.gapPaise).toBe(a.termGapPaise);
        expect(typeof cv.rules.life).toBe('string');
      } finally {
        await pool.query('DELETE FROM insurance_gap_analysis WHERE user_id = $1', [fresh]);
        await pool.query('DELETE FROM insurance_policies WHERE user_id = $1', [fresh]);
        await pool.query('DELETE FROM canonical_assets WHERE user_id = $1', [fresh]);
        await pool.query('DELETE FROM users WHERE id = $1', [fresh]);
      }
    });

    it('keeps counting the canonical copy when the AA sync deactivated the stored policy', async () => {
      const fresh = (await pool.query(`INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, 'Gap User 2') RETURNING id`, [crypto.randomBytes(16).toString('hex')])).rows[0].id;
      try {
        await insuranceGapFinder.processAAInsuranceData(pool, fresh, [
          { policyNumber: 'XXXX4444', insurerName: 'LIC of India', policyType: 'LIFE', sumAssured: 500000, policyStatus: 'ACTIVE' },
        ]);
        await pool.query(
          `INSERT INTO canonical_assets (user_id, asset_class, asset_subtype, institution_name, current_value_paise, source, primary_source)
           VALUES ($1, 'INSURANCE_LIFE', 'LIFE', 'LIC of India', 50000000, 'setu_aa', 'setu_aa')`, [fresh]);
        await insuranceGapFinder.processAAInsuranceData(pool, fresh, []); // refresh reports no policies: stored row deactivated
        const a = await insuranceGapFinder.analyzeGaps(pool, fresh, {
          annualIncomePaise: 1200000_00, age: 30, dependentsCount: 0, outstandingLoansPaise: 0, monthlyExpensesPaise: 0,
        });
        expect(a.totalLifeCoverPaise).toBe(500000_00); // the list shows this canonical row, so cover counts it
        const items = await listUserPolicies(pool, fresh, TODAY);
        expect(items).toHaveLength(1);
        expect(items[0].origin).toBe('canonical_assets');
      } finally {
        await pool.query('DELETE FROM insurance_gap_analysis WHERE user_id = $1', [fresh]);
        await pool.query('DELETE FROM insurance_policies WHERE user_id = $1', [fresh]);
        await pool.query('DELETE FROM canonical_assets WHERE user_id = $1', [fresh]);
        await pool.query('DELETE FROM users WHERE id = $1', [fresh]);
      }
    });
  });
}
