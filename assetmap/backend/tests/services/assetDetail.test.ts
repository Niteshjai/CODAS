import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { getAssetDetail } from '../../src/services/assetDetail';

// The account page (GET /api/assets/financial/:id/detail) for one AA bank account.
export function registerAssetDetailTests() {
  describe('asset detail (account page)', () => {
    let userId: string;
    let otherUserId: string;
    let assetId: string;

    const newUser = async () => (await pool.query(
      'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, NULL) RETURNING id',
      [crypto.randomBytes(16).toString('hex')]
    )).rows[0].id as string;

    beforeAll(async () => {
      userId = await newUser();
      otherUserId = await newUser();
      assetId = (await pool.query(
        `INSERT INTO asset_snapshots_aa (user_id, fi_type, institution_name, account_ref_encrypted, balance_encrypted, raw_json_encrypted)
         VALUES ($1, 'DEPOSIT', 'HDFC Bank', $2, $3, $4) RETURNING id`,
        [userId, encryptPII('XXXXXXXX1234'), encryptPII('2500.50'), encryptPII(JSON.stringify({ type: 'savings', ifscCode: 'HDFC0000001' }))]
      )).rows[0].id;
      // A stored AA transaction: the bank sent the mode separately, the narration doesn't name it
      await pool.query(
        `INSERT INTO transactions (account_id, user_id, txn_id, date, narration, type, amount, balance_after, mode)
         VALUES ($1, $2, 'T1', NOW() - interval '1 day', 'SWIGGY BANGALORE', 'DEBIT', 349, 2500.50, 'UPI'),
                ($1, $2, 'T2', NOW() - interval '2 days', 'SALARY DEC', 'CREDIT', 50000, 2849.50, NULL)`,
        [assetId, userId]
      );
    });

    afterAll(async () => {
      for (const id of [userId, otherUserId].filter(Boolean)) {
        await pool.query('DELETE FROM transactions WHERE user_id = $1', [id]).catch(() => {});
        await pool.query('DELETE FROM asset_snapshots_aa WHERE user_id = $1', [id]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
      }
    });

    it('returns the bank\'s transaction mode stored with each transaction', async () => {
      const detail = await getAssetDetail(userId, assetId);
      const byId = new Map(detail!.transactions.map((t) => [t.reference, t]));
      expect(byId.get('T1')!.mode).toBe('UPI');
      expect(byId.get('T1')!.type).toBe('DEBIT');
      expect(byId.get('T2')!.mode).toBe(null);
      expect(detail!.asset.accountRef).toBe('XXXXXXXX1234');   // already masked by the bank: kept as is
      expect(detail!.details.ifsc).toBe('HDFC0000001');
    });

    it('never shows one user\'s account to another', async () => {
      expect(await getAssetDetail(otherUserId, assetId)).toBe(null);
    });
  });
}
