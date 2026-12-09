import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { UnclaimedAssetModel, mapRow } from '../../src/models/unclaimedAsset';

// GET /api/unclaimed/assets reads legacy's unclaimed_assets_found (it used to query an
// unclaimed_assets table that no migration creates, so it failed on every fresh database).
export function registerUnclaimedAssetsTests() {
  describe('unclaimed assets: the list behind GET /api/unclaimed/assets', () => {
    let uid: string;
    let empty: string;
    let latest: string;
    const mockMode = process.env.MOCK_MODE;

    const mkUser = async () => (await pool.query(
      `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1,$2,$3) RETURNING id`,
      [crypto.randomBytes(16).toString('hex'), encryptPII('Unclaimed Tester'), encryptPII('+919800000003')],
    )).rows[0].id as string;

    const mkSearch = async (status: string, completedAgo: string | null) => (await pool.query(
      `INSERT INTO unclaimed_search_requests (user_id, pan_enc, name_enc, search_status, completed_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5::interval IS NULL THEN NULL ELSE NOW() - $5::interval END) RETURNING id`,
      [uid, encryptPII('ABCDE1234F'), encryptPII('Unclaimed Tester'), status, completedAgo],
    )).rows[0].id as string;

    const mkFinding = (searchId: string, source: string, assetType: string | null, company: string | null, paise: number | null, claimed = false) =>
      pool.query(
        `INSERT INTO unclaimed_assets_found (search_id, user_id, source, asset_type, company_name, amount_paise, is_claimed)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [searchId, uid, source, assetType, company, paise, claimed],
      );

    beforeAll(async () => {
      process.env.MOCK_MODE = 'false';
      uid = await mkUser();
      empty = await mkUser();
      const older = await mkSearch('completed', '2 days');
      await mkFinding(older, 'iepf', 'Unclaimed dividend / share', 'Old Co', 100000);
      latest = await mkSearch('completed', '1 hour');
      await mkFinding(latest, 'epfo', 'Unclaimed PF balance', 'Acme Pvt Ltd', 25000000);
      await mkFinding(latest, 'irdai_insurance', null, null, 7500000, true);
      // A newer search that failed: its partial rows must not replace the completed results
      const failed = await mkSearch('failed', null);
      await mkFinding(failed, 'iepf', 'Unclaimed dividend / share', 'Partial Co', 999);
    });

    afterAll(async () => {
      if (mockMode === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = mockMode;
      await pool.query('DELETE FROM unclaimed_assets_found WHERE user_id = ANY($1)', [[uid, empty]]);
      await pool.query('DELETE FROM unclaimed_search_requests WHERE user_id = ANY($1)', [[uid, empty]]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[uid, empty]]);
    });

    it('returns only the latest completed search, largest amount first, in rupees', async () => {
      const rows = await UnclaimedAssetModel.findByUserId(uid);
      const pick = (r: typeof rows[number]) => ({ userId: r.userId, type: r.type, sourceInstitution: r.sourceInstitution, estimatedValue: r.estimatedValue, status: r.status });
      expect(rows.map(pick)).toEqual([
        { userId: uid, type: 'Unclaimed PF balance', sourceInstitution: 'Acme Pvt Ltd', estimatedValue: 250000, status: 'Identified' },
        // missing asset type and company fall back to the source's label; a claimed finding is Recovered
        { userId: uid, type: 'IRDAI', sourceInstitution: 'IRDAI', estimatedValue: 75000, status: 'Recovered' },
      ]);
    });

    it('returns an empty list for a user who never searched', async () => {
      expect(await UnclaimedAssetModel.findByUserId(empty)).toEqual([]);
    });

    it('maps a row without an amount to zero', () => {
      const a = mapRow({ id: 'x', user_id: 'u', source: 'npci', asset_type: null, company_name: null, amount_paise: null, is_claimed: false, created_at: new Date(0) });
      expect(a).toEqual({ id: 'x', userId: 'u', type: 'NPCI', estimatedValue: 0, sourceInstitution: 'NPCI', status: 'Identified', createdAt: '1970-01-01T00:00:00.000Z' });
    });
  });
}
