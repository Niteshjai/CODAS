import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { landRegistryService, LandProviderUnavailableError } from '../../src/services/landRegistry';

async function rejects(p: Promise<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected the call to reject');
}

async function asProduction<T>(fn: () => Promise<T>): Promise<T> {
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { return await fn(); } finally { process.env.NODE_ENV = env; }
}

// No land-record provider is integrated yet: production refuses, development serves mock parcels.
export function registerLandRegistryTests() {
  describe('Land registry: no provider yet', () => {
    let uid: string;
    const search = () => ({ name: `Owner ${crypto.randomUUID()}`, state: 'Maharashtra', stateCode: 'MH' });
    const count = async () => (await pool.query('SELECT count(*)::int AS n FROM land_records WHERE user_id = $1', [uid])).rows[0].n as number;

    beforeAll(async () => {
      uid = (await pool.query(
        `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1,$2,$3) RETURNING id`,
        [crypto.randomBytes(16).toString('hex'), encryptPII('Land Registry Tester'), encryptPII('+919800000006')],
      )).rows[0].id;
    });

    afterAll(async () => {
      await pool.query('DELETE FROM land_sync_log WHERE user_id = $1', [uid]).catch(() => {});
      await pool.query('DELETE FROM land_records WHERE user_id = $1', [uid]);
      await pool.query('DELETE FROM users WHERE id = $1', [uid]);
    });

    it('refuses in production, without calling out or storing anything', async () => {
      expect(await asProduction(async () => landRegistryService.providerAvailable())).toBe(false);
      const e = await asProduction(() => rejects(landRegistryService.fetchAndStoreLandRecords(pool, uid, search(), 'user_request')));
      expect(e instanceof LandProviderUnavailableError).toBe(true);
      expect(e.message).toBe("Automatic land record search isn't available yet. You can add your property manually.");
      expect(await count()).toBe(0);
    });

    it('stores the mock parcels in development', async () => {
      expect(landRegistryService.providerAvailable()).toBe(true);
      const r = await landRegistryService.fetchAndStoreLandRecords(pool, uid, search(), 'user_request');
      expect(r.records.length).toBe(2);
      expect(await count()).toBe(2);
    });
  });
}
