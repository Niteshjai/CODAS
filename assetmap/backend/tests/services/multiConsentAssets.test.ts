import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { AssetSnapshotModel, dedupeAccounts, type AssetSnapshot } from '../../src/models/assetSnapshot';
import { buildReportData } from '../../src/services/assetReport';
import { insertLandRecord } from '../../src/db/queries/landRecords';

// A user can hold several ACTIVE consents: each consent can add data types (the consent page
// disables types already linked), and a renewal keeps the old consent until the new one fetched.
// The dashboard, net worth and report must show every active consent's accounts, each once.
export function registerMultiConsentAssetsTests() {
  describe('assets across several active consents', () => {
    let userId: string;

    const consent = async (status: string, fiTypes: string[], createdDaysAgo: number) => (await pool.query(
      `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status, created_at)
       VALUES ($1, $2, $3::fi_type[], 'Multi-consent test', CURRENT_DATE - 365, CURRENT_DATE + 300,
               $4::consent_status, NOW() - make_interval(days => $5::int))
       RETURNING id`,
      [userId, crypto.randomUUID(), fiTypes, status, createdDaysAgo]
    )).rows[0].id as string;
    const account = (consentId: string, fiType: string, institution: string, ref: string, rupees: string, fetchedDaysAgo: number) => pool.query(
      `INSERT INTO asset_snapshots_aa (user_id, consent_id, fi_type, institution_name, account_ref_encrypted, balance_encrypted, fetched_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() - make_interval(days => $7::int))`,
      [userId, consentId, fiType, institution, encryptPII(ref), encryptPII(rupees), fetchedDaysAgo]
    );

    beforeAll(async () => {
      userId = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id',
        [crypto.randomBytes(16).toString('hex'), encryptPII('Multi Consent')]
      )).rows[0].id;

      // Bank accounts and land first, then stocks, then a GST-only consent (the newest, no accounts)
      const banks = await consent('ACTIVE', ['DEPOSIT', 'LAND_RECORDS'], 20);
      const stocks = await consent('ACTIVE', ['EQUITY'], 10);
      const renewal = await consent('ACTIVE', ['DEPOSIT'], 2);      // renews the bank consent
      await consent('ACTIVE', ['GSTN'], 0);
      const revoked = await consent('REVOKED', ['DEPOSIT'], 30);

      await account(banks, 'DEPOSIT', 'HDFC Bank', 'XXXX1234', '100.00', 20);
      await account(banks, 'DEPOSIT', 'HDFC Bank', 'XXXX9999', '50.00', 20);   // a second HDFC account
      await account(stocks, 'EQUITY', 'Zerodha', 'DMAT-1', '200.00', 10);
      await account(renewal, 'DEPOSIT', 'HDFC Bank', 'XXXX1234', '150.00', 1);  // same account, fresher
      await account(revoked, 'DEPOSIT', 'SBI', 'XXXX5555', '999.00', 30);

      await insertLandRecord(pool, userId, {
        source: 'zoop', sourceRecordId: `multi-consent-${userId}`, ownerName: 'Multi Consent',
        state: 'Maharashtra', stateCode: 'MH', titleStatus: 'clear', mutationStatus: 'completed', syncFrequencyDays: 30,
      } as any, {});
    });

    afterAll(async () => {
      if (!userId) return;
      for (const t of ['land_records', 'asset_snapshots_aa', 'consents']) {
        await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => {});
      }
      await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    });

    it('lists every active consent\'s accounts, not only the newest consent\'s', async () => {
      const assets = await AssetSnapshotModel.findByUserId(userId);
      const seen = assets.map((a) => `${a.fiType}:${a.institutionName}:${a.accountRef}:${a.balance}`).sort();
      expect(seen.join(',')).toBe([
        'DEPOSIT:HDFC Bank:XXXX1234:150',   // the renewal's fresher row, not the old 100
        'DEPOSIT:HDFC Bank:XXXX9999:50',    // only under the old consent: still shown
        'EQUITY:Zerodha:DMAT-1:200',
      ].sort().join(','));
    });

    it('sums each account once and leaves revoked consents out', async () => {
      const summary = await AssetSnapshotModel.getSummary(userId);
      expect(summary.totalNetWorth).toBe(400);
    });

    it('the report includes land when an older active consent covers it', async () => {
      const data = await buildReportData(pool, userId);
      expect(data.properties.length).toBe(1);
      expect(data.accounts.length).toBe(3);
    });

    it('dedupeAccounts keeps all rows of the winning consent and drops the same account elsewhere', () => {
      const row = (consentId: string, ref: string, balance: number): AssetSnapshot => ({
        id: crypto.randomUUID(), userId: 'u', consentId, fetchedAt: '', fiType: 'DEPOSIT',
        institutionName: 'Bank', accountRef: ref, balance, currency: 'INR',
      });
      const out = dedupeAccounts([row('new', 'A', 2), row('new', 'B', 3), row('old', 'a ', 1), row('old', 'C', 4)]);
      expect(out.map((r) => `${r.consentId}:${r.accountRef}`).join(',')).toBe('new:A,new:B,old:C');
    });
  });
}
