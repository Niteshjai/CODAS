import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { loadScoringInputs } from '../../src/scoring/scoringInputs';
import { effectiveLiquidity, COUNTED_ASSET_CLASSES } from '../../src/shared/assetClasses';
import { incomeStabilityScore } from '../../src/scoring/dimensions/incomeStabilityScore';
import { liabilityBurdenScore } from '../../src/scoring/dimensions/liabilityBurdenScore';
import { behavioralScore } from '../../src/scoring/dimensions/behavioralScore';
import { assetStrengthScore } from '../../src/scoring/dimensions/assetStrengthScore';
import { fraudRiskScore } from '../../src/scoring/dimensions/fraudRiskScore';
import { canonicalPolicyType, loadCoverPolicies } from '../../src/services/insuranceGapFinder';
import { buildFeed, NOTIFICATION_SOURCES, ACTIVITY_COPY } from '../../src/services/notificationCenter';
import { nomineeVerifier } from '../../src/nominee/verification/nomineeVerifier';
import { nomineeOrchestrator } from '../../src/nominee/nomineeOrchestrator';
import { readNomineeSnapshot, looksEncrypted, encryptLegacySnapshot } from '../../src/nominee/nomineeSnapshot';
import { nomineeComplianceScore } from '../../src/scoring/dimensions/nomineeComplianceScore';
import { familyAggregator } from '../../src/family/familyAggregator';
import { familyVault } from '../../src/family/familyVault';

/**
 * Readers of the tables the asset-orchestration agent fills (canonical_assets, asset_anomalies)
 * and of AA transactions (`transactions`, migrations 020 + 033). Needs migrations 032–034.
 */
export function registerAgentDataReaderTests() {
  describe('Agent data readers (canonical_assets, asset_anomalies, transactions)', () => {
    let userId: string;
    let emptyUserId: string;   // a second user with no linked data
    const tag = crypto.randomBytes(6).toString('hex');
    const ids: Record<string, string> = {};

    const addAsset = async (key: string, cls: string, inst: string, value: number, extra: Record<string, unknown> = {}) => {
      const r = await pool.query(`
        INSERT INTO canonical_assets (user_id, asset_class, institution_name, current_value_paise, has_nominee,
          nominee_name_enc, primary_source, source, asset_subtype, ai_liquidity_score, dedup_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10) RETURNING id`,
        [userId, cls, inst, value, extra.hasNominee ?? null, extra.nomineeEnc ?? null, extra.source ?? 'setu_aa',
         extra.subtype ?? null, extra.liquidity ?? 50, `${tag}-${key}`]);
      ids[key] = r.rows[0].id;
    };

    beforeAll(async () => {
      const u = await pool.query(`INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id`,
        [`agent-readers-${tag}`, encryptPII('Agent Reader Test')]);
      userId = u.rows[0].id;
      const e = await pool.query(`INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id`,
        [`agent-readers-empty-${tag}`, encryptPII('Agent Reader Empty')]);
      emptyUserId = e.rows[0].id;

      await addAsset('hdfc', 'BANK_ACCOUNT', 'HDFC Bank', 250000_00, { hasNominee: false });
      await addAsset('sbi', 'BANK_ACCOUNT', 'SBI', 80000_00);
      await addAsset('icici', 'BANK_ACCOUNT', 'ICICI Bank', 40000_00, { hasNominee: true });
      await addAsset('land', 'LAND', 'Bhulekh', 4500000_00, { source: 'surepass' });
      await addAsset('aa_life', 'INSURANCE_LIFE', 'LIC', 0, { subtype: 'TERM' });
      await addAsset('doc_health', 'INSURANCE_HEALTH', 'Star Health', 1000000_00, { source: 'digilocker' });
      await addAsset('motor', 'INSURANCE_OTHER', 'Acko', 600000_00, { source: 'digilocker' });
      await addAsset('unclaimed', 'UNCLAIMED', 'IEPF', 12000_00, { source: 'iepf' });

      await pool.query(`INSERT INTO asset_anomalies (user_id, canonical_id, anomaly_type, severity, description, fingerprint, occurrences)
        VALUES ($1,$2,'sudden_balance_drop','warning','Balance fell 62%.',$3,3)`, [userId, ids.hdfc, `fp-${tag}`]);
      for (let k = 0; k < 2; k++) {
        await pool.query(`INSERT INTO asset_anomalies (user_id, anomaly_type, severity, description)
          VALUES ($1,'duplicate_suspected','info','Two SBI accounts look alike.')`, [userId]);
      }
      await pool.query(`INSERT INTO asset_anomalies (user_id, anomaly_type, severity, description, is_resolved)
        VALUES ($1,'value_spike','critical','Already resolved',true)`, [userId]);

      const acct = crypto.randomUUID();
      for (let m = 0; m < 6; m++) {
        await pool.query(`INSERT INTO transactions (account_id, user_id, date, narration, type, amount, account_key, dedupe_key)
          VALUES ($1,$2,NOW() - make_interval(months => $3::int, days => 2),$4,'CREDIT',85000.00,$5,$6)`,
          [acct, userId, m, `NEFT SALARY ACME ${m}`, `ak-${tag}`, `sal-${m}`]);
        if (m < 3) {
          await pool.query(`INSERT INTO transactions (account_id, user_id, date, narration, type, amount, account_key, dedupe_key)
            VALUES ($1,$2,NOW() - make_interval(months => $3::int, days => 5),$4,'DEBIT',21500.50,$5,$6)`,
            [acct, userId, m, `ACH EMI HOME LOAN 98765${m}`, `ak-${tag}`, `emi-${m}`]);
        }
      }
      await pool.query(`INSERT INTO transactions (account_id, user_id, date, narration, type, amount)
        VALUES ($1,$2,NOW() - INTERVAL '40 days','ECS RETURNED INSUFFICIENT FUNDS','DR',350)`, [acct, userId]);
    });

    afterAll(async () => {
      if (emptyUserId) {
        await pool.query(`DELETE FROM user_alerts WHERE user_id = $1`, [emptyUserId]);
        await pool.query(`DELETE FROM notification_state WHERE user_id = $1`, [emptyUserId]);
        await pool.query(`DELETE FROM canonical_assets WHERE user_id = $1`, [emptyUserId]);
        await pool.query(`DELETE FROM users WHERE id = $1`, [emptyUserId]);
      }
      if (!userId) return;
      await pool.query(`DELETE FROM family_vaults WHERE primary_user_id = $1`, [userId]);
      await pool.query(`DELETE FROM insurance_policies WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM nominee_update_tasks WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM nominee_update_batches WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM notification_state WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM asset_anomalies WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM transactions WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM canonical_assets WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    });

    it('reads AA transactions from `transactions`, in paise', async () => {
      const income = incomeStabilityScore(await loadScoringInputs(userId), 5000000_00);
      expect(income.data.avgMonthlyIncomePaise).toBe(85000_00);
      expect(income.data.monthsOfHistory).toBe(6);
      expect(income.data.monthlyObligationsPaise).toBe(2150050);
    });

    it('counts one loan per lender narration and keeps bounces out of EMIs', async () => {
      const liability = liabilityBurdenScore(await loadScoringInputs(userId));
      expect(liability.data.activeLoansCount).toBe(1);
      expect(liability.data.monthlyEMIBurdenPaise).toBe(2150050);
      expect(liability.data.bouncedPayments).toBe(1);
      const behaviour = behavioralScore(await loadScoringInputs(userId));
      expect(behaviour.data.bounceCount).toBe(1);
    });

    it('counts holdings only in asset strength (no insurance or unclaimed money)', async () => {
      const strength = assetStrengthScore(await loadScoringInputs(userId), 5000000_00);
      expect(strength.data.totalAssets).toBe((250000 + 80000 + 40000 + 4500000) * 100);
      expect(COUNTED_ASSET_CLASSES.includes('INSURANCE_HEALTH')).toBe(false);
    });

    it('treats the agent fallback liquidity (50) as no opinion', () => {
      expect(effectiveLiquidity('BANK_ACCOUNT', 50)).toBe(95);
      expect(effectiveLiquidity('BANK_ACCOUNT', null)).toBe(95);
      expect(effectiveLiquidity('LAND', 72)).toBe(72);
    });

    it('fraud risk: first-run rows are not "new accounts"; anomalies are open and de-duplicated', async () => {
      const first = fraudRiskScore(await loadScoringInputs(userId));
      expect(first.data.newAccountCount).toBe(0);
      expect(first.data.unresolvedAgentAnomalies).toBe(2);

      await pool.query(`UPDATE canonical_assets SET created_at = NOW() - INTERVAL '60 days' WHERE user_id = $1`, [userId]);
      for (let k = 0; k < 3; k++) await addAsset(`new${k}`, 'BANK_ACCOUNT', `New Bank ${k}`, 1000_00);
      const later = fraudRiskScore(await loadScoringInputs(userId));
      expect(later.data.newAccountCount).toBe(3);
      await pool.query(`DELETE FROM canonical_assets WHERE user_id = $1 AND institution_name LIKE 'New Bank %'`, [userId]);
    });

    it('insurance: AA zero values and INSURANCE_OTHER are never life/health cover', async () => {
      expect(canonicalPolicyType('INSURANCE_LIFE', 'Term plan')).toBe('TERM');
      expect(canonicalPolicyType('INSURANCE_OTHER', null)).toBe('OTHER');
      const policies = await loadCoverPolicies(pool, userId);
      expect(policies.map(p => p.policy_type).sort()).toEqual(['HEALTH', 'OTHER']);
    });

    it('notification feed: one item per open anomaly, nominee unknowns are not "missing"', async () => {
      const sources = NOTIFICATION_SOURCES.filter(s => s.name === 'anomalies' || s.name === 'nominees');
      const feed = await buildFeed(pool, userId, { sources });
      const anomalies = feed.items.filter(i => i.source === 'anomalies');
      expect(anomalies).toHaveLength(2);
      expect(anomalies.every(i => i.actionUrl === '/dashboard?tab=overview')).toBe(true);
      const nominee = feed.items.find(i => i.id.startsWith('action:nominee:'));
      expect(nominee?.title).toBe('1 account has no nominee');

      // Dismissed stays dismissed when the agent sees the same condition again
      await pool.query(`INSERT INTO notification_state (user_id, item_key, read_at, dismissed_at) VALUES ($1,$2,NOW(),NOW())`,
        [userId, anomalies[0].id]);
      await pool.query(`UPDATE asset_anomalies SET occurrences = occurrences + 1, last_seen_at = NOW() WHERE user_id = $1`, [userId]);
      const again = await buildFeed(pool, userId, { sources });
      expect(again.items.filter(i => i.source === 'anomalies')).toHaveLength(1);
    });

    it('fraud risk: resolving an anomaly lowers the penalty, never raises it', async () => {
      // The AI flagged HDFC and recorded it as an (open) anomaly row: counted once, as -15
      await pool.query(`UPDATE canonical_assets SET ai_anomaly_flag = true WHERE id = $1`, [ids.hdfc]);
      const open = fraudRiskScore(await loadScoringInputs(userId));
      expect(open.data.activeAnomalies).toBe(0);

      await pool.query(`UPDATE asset_anomalies SET is_resolved = true WHERE canonical_id = $1`, [ids.hdfc]);
      const resolved = fraudRiskScore(await loadScoringInputs(userId));
      expect(resolved.data.activeAnomalies).toBe(0);
      expect(resolved.data.unresolvedAgentAnomalies).toBe(open.data.unresolvedAgentAnomalies - 1);
      expect(resolved.score).toBeGreaterThan(open.score);

      // A flag with no anomaly row at all still gets the AI-flag penalty
      await pool.query(`UPDATE canonical_assets SET ai_anomaly_flag = true WHERE id = $1`, [ids.sbi]);
      const bare = fraudRiskScore(await loadScoringInputs(userId));
      expect(bare.data.activeAnomalies).toBe(1);

      await pool.query(`UPDATE canonical_assets SET ai_anomaly_flag = false WHERE id = ANY($1)`, [[ids.hdfc, ids.sbi]]);
      await pool.query(`UPDATE asset_anomalies SET is_resolved = false WHERE canonical_id = $1`, [ids.hdfc]);
    });

    it('insurance: AA rows with a value count as cover until insurance_policies holds AA policies', async () => {
      await addAsset('aa_lic', 'INSURANCE_LIFE', 'LIC', 2500000_00);
      const fallback = await loadCoverPolicies(pool, userId);
      expect(fallback.filter(p => p.policy_type === 'LIFE').map(p => p.sum_assured_paise)).toEqual([2500000_00]);

      await pool.query(`INSERT INTO insurance_policies (user_id, insurer_name, policy_type, sum_assured_paise, policy_status, source, source_policy_id)
        VALUES ($1,'LIC','LIFE',300000000,'ACTIVE','aa',$2)`, [userId, `pol-${tag}`]);
      const stored = await loadCoverPolicies(pool, userId);
      expect(stored.filter(p => p.policy_type === 'LIFE').map(p => p.sum_assured_paise)).toEqual([3000000_00]);

      await pool.query(`DELETE FROM insurance_policies WHERE user_id = $1`, [userId]);
      await pool.query(`DELETE FROM canonical_assets WHERE id = $1`, [ids.aa_lic]);
    });

    it('family net worth counts holdings only; drill-down still lists shared non-holdings', async () => {
      const vaultId = await familyVault.createVault(pool, userId, 'Reader Test');
      await pool.query(`UPDATE family_vault_members SET share_bank_accounts = true, share_land = true, share_insurance = true,
        share_gold = true, share_total_networth = true WHERE vault_id = $1`, [vaultId]);
      const net = await familyAggregator.getCombinedNetWorth(pool, vaultId, userId);
      const holdings = await pool.query(`SELECT COALESCE(SUM(current_value_paise),0)::bigint AS t FROM canonical_assets
        WHERE user_id = $1 AND is_active = true AND asset_class = ANY($2)`, [userId, COUNTED_ASSET_CLASSES]);
      expect(net.totalPaise).toBe(Number(holdings.rows[0].t));
      expect(Object.keys(net.byAssetClass).some(c => c === 'UNCLAIMED' || c.startsWith('INSURANCE_'))).toBe(false);

      const drill = await familyAggregator.getMemberAssets(pool, vaultId, userId, net.members[0].memberId);
      expect(drill.assets.some((a: any) => a.asset_class === 'UNCLAIMED')).toBe(true);
      expect(drill.assets.some((a: any) => a.asset_class === 'INSURANCE_HEALTH')).toBe(true);
    });

    it('empty data: no FOIR warning without income, neutral nominee score without accounts', async () => {
      const income = incomeStabilityScore(await loadScoringInputs(emptyUserId), 5000000_00);
      expect(income.warnings).toEqual(['No salary credits found in linked accounts']);
      const nominee = nomineeComplianceScore(await loadScoringInputs(emptyUserId));
      expect(nominee.score).toBe(50);
      expect(nominee.warnings).toHaveLength(0);
      expect(nominee.data.assessed).toBe(false);
    });

    it('notification feed: an unknown-nominee item does not hide a stored nominee_missing alert', async () => {
      await pool.query(`INSERT INTO canonical_assets (user_id, asset_class, institution_name, current_value_paise, has_nominee, primary_source, source, dedup_hash)
        VALUES ($1,'BANK_ACCOUNT','Axis Bank',1000000,NULL,'setu_aa','setu_aa',$2)`, [emptyUserId, `${tag}-axis`]);
      await pool.query(`INSERT INTO user_alerts (user_id, alert_type, severity, title, body)
        VALUES ($1,'nominee_missing','warning','No nominee on Axis Bank','Add a nominee.')`, [emptyUserId]);
      const sources = NOTIFICATION_SOURCES.filter(s => s.name === 'alerts' || s.name === 'nominees');
      const feed = await buildFeed(pool, emptyUserId, { sources });
      expect(feed.items.some(i => i.id.startsWith('action:nominee-unknown:'))).toBe(true);
      expect(feed.items.some(i => i.id.startsWith('alert:') && i.title === 'No nominee on Axis Bank')).toBe(true);
    });

    it('nominee snapshots: pre_update_nominee is ciphertext; legacy plaintext still reads', async () => {
      await pool.query(`UPDATE canonical_assets SET nominee_name_enc = $2 WHERE id = $1`, [ids.hdfc, encryptPII('Asha Verma')]);
      const all = await nomineeOrchestrator.createBatch(userId, []);
      // "Update all" covers confirmed-missing (FALSE) accounts only — not SBI, whose status is unknown
      expect(all.tasks.map(t => t.institutionName)).toEqual(['HDFC Bank']);
      const row = await pool.query(`SELECT pre_update_nominee FROM nominee_update_tasks WHERE batch_id = $1`, [all.batchId]);
      const stored = row.rows[0].pre_update_nominee;
      expect(looksEncrypted(stored)).toBe(true);
      expect(stored.includes('Asha')).toBe(false);
      expect(readNomineeSnapshot(stored)).toBe('Asha Verma');

      // An unverified (NULL) account is included when picked by id
      const picked = await nomineeOrchestrator.createBatch(userId, [], [ids.sbi]);
      expect(picked.tasks.map(t => t.institutionName)).toEqual(['SBI']);

      expect(readNomineeSnapshot('Legacy Plain Name')).toBe('Legacy Plain Name');
      expect(readNomineeSnapshot(`${'0'.repeat(32)}:${'0'.repeat(32)}:00`)).toBeNull();
      expect(readNomineeSnapshot(encryptLegacySnapshot('Legacy Plain Name'))).toBe('Legacy Plain Name');

      await pool.query(`DELETE FROM nominee_update_tasks WHERE batch_id = ANY($1)`, [[all.batchId, picked.batchId]]);
      await pool.query(`DELETE FROM nominee_update_batches WHERE id = ANY($1)`, [[all.batchId, picked.batchId]]);
      await pool.query(`UPDATE canonical_assets SET nominee_name_enc = NULL WHERE id = $1`, [ids.hdfc]);
    });

    it('covers the agent audit actions in the activity copy', () => {
      for (const a of ['AGENT_RUN_REQUESTED', 'AGENT_RUN_COMPLETED', 'AGENT_RUN_FAILED']) {
        expect(Object.prototype.hasOwnProperty.call(ACTIVITY_COPY, a)).toBe(true);
      }
    });

    it('nominee verifier: has_nominee=TRUE without a readable name verifies without crashing', async () => {
      const b = await pool.query(`INSERT INTO nominee_update_batches (user_id) VALUES ($1) RETURNING id`, [userId]);
      await pool.query(`UPDATE canonical_assets SET nominee_name_enc = 'aa:bb:' WHERE id = $1`, [ids.icici]);
      for (const [cid, name] of [[ids.icici, 'ICICI Bank'], [ids.hdfc, 'HDFC Bank']]) {
        await pool.query(`INSERT INTO nominee_update_tasks (batch_id, user_id, canonical_asset_id, institution_name, institution_type, update_method, status)
          VALUES ($1,$2,$3,$4,'bank','guided_otp','user_completed')`, [b.rows[0].id, userId, cid, name]);
      }
      const tasks = await pool.query(`
        SELECT t.*, ca.has_nominee, ca.nominee_name_enc AS current_nominee_enc
          FROM nominee_update_tasks t LEFT JOIN canonical_assets ca ON ca.id = t.canonical_asset_id
         WHERE t.batch_id = $1 ORDER BY t.institution_name`, [b.rows[0].id]);
      const verified = [];
      for (const t of tasks.rows) verified.push(await nomineeVerifier.verifyTask(t));
      expect(verified).toEqual([false, true]); // HDFC (no nominee), ICICI (flag only)
      const icici = await pool.query(`SELECT status, post_update_nominee FROM nominee_update_tasks WHERE canonical_asset_id = $1`, [ids.icici]);
      expect(icici.rows[0].status).toBe('verified');
      expect(icici.rows[0].post_update_nominee).toBeNull();
    });
  });
}
