import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { createConsentRequest, devMockDataPreHandler, ensureDevMockData, fetchFinancialData, isDevConsentMode } from '../../src/services/accountAggregator';
import { FI_TYPES } from '../../src/utils/constants';

const startDate = () => new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);

/** Runs fn with the given env values, restoring the previous ones afterwards. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

export function registerDevConsentTests() {
  describe('dev-mode consent (all FI types, non-production only)', () => {
    let userId: string;

    const consentRow = async (consentId: string) =>
      (await pool.query('SELECT fi_types, status, replaces_consent_id FROM consents WHERE consent_id = $1', [consentId])).rows[0];
    const fiTypesOf = (row: { fi_types: string[] | string }): string[] =>
      Array.isArray(row.fi_types) ? row.fi_types : String(row.fi_types).replace(/[{}]/g, '').split(',').filter(Boolean);

    beforeAll(async () => {
      userId = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, NULL) RETURNING id',
        [crypto.randomBytes(16).toString('hex')]
      )).rows[0].id;
    });

    afterAll(async () => {
      if (!userId) return;
      await new Promise((r) => setTimeout(r, 500));
      for (const t of ['user_alerts', 'nominee_status', 'insurance_policies', 'net_worth_history', 'land_sync_log', 'land_records', 'asset_snapshots_aa', 'transactions', 'agent_runs', 'consents']) {
        await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => {});
      }
      await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    });

    it('is dev mode for any NODE_ENV except production', async () => {
      await withEnv({ NODE_ENV: 'development' }, async () => expect(isDevConsentMode()).toBe(true));
      await withEnv({ NODE_ENV: 'test' }, async () => expect(isDevConsentMode()).toBe(true));
      await withEnv({ NODE_ENV: 'production' }, async () => expect(isDevConsentMode()).toBe(false));
    });

    it('MOCK_MODE stores the consent with every FI type and a callback redirect the consent page reads', async () => {
      const created = await withEnv({ NODE_ENV: 'development', MOCK_MODE: 'true', FRONTEND_URL: 'http://localhost:5173' }, () =>
        createConsentRequest(userId, ['DEPOSIT'], 'Dev consent test purpose', startDate(), '', ''));
      expect(created.status).toBe('PENDING');
      expect(created.redirectUrl).toBe(`http://localhost:5173/consent/callback?consentId=${created.consentId}&status=SUCCESS`);

      const row = await consentRow(created.consentId);
      expect(row?.status).toBe('PENDING');
      expect([...fiTypesOf(row)].sort().join(',')).toBe([...FI_TYPES].sort().join(','));
    });

    it('the Setu-failure fallback also grants every FI type and keeps the renewal link', async () => {
      const stale = crypto.randomUUID();
      await pool.query(
        `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status)
         VALUES ($1, $2, ARRAY['DEPOSIT']::fi_type[], 'Dev consent test purpose', CURRENT_DATE - 365, CURRENT_DATE, 'ACTIVE')`,
        [userId, stale]
      );
      // Unreachable Setu: the request fails fast without leaving the machine
      const created = await withEnv({ NODE_ENV: 'development', MOCK_MODE: 'false', SETU_AA_BASE_URL: 'http://127.0.0.1:9' }, () =>
        createConsentRequest(userId, ['EQUITY'], 'Dev consent test purpose', startDate(), '', '', stale));
      const row = await consentRow(created.consentId);
      expect(fiTypesOf(row).length).toBe(FI_TYPES.length);
      expect(row.replaces_consent_id).toBe(stale);
      expect(created.redirectUrl.includes(`consentId=${created.consentId}`)).toBe(true);
    });

    it('an approved dev consent fetches every mock asset class, not just the one selected', async () => {
      const created = await withEnv({ NODE_ENV: 'development', MOCK_MODE: 'true' }, () =>
        createConsentRequest(userId, ['DEPOSIT'], 'Dev consent test purpose', startDate(), '', ''));
      // Approve without the callback's background fetch, then fetch directly
      await pool.query(`UPDATE consents SET status = 'ACTIVE' WHERE consent_id = $1`, [created.consentId]);
      const items = await withEnv({ NODE_ENV: 'development' }, () => fetchFinancialData(created.consentId, userId));
      const types = new Set(items.map((i) => i.fiType));
      for (const t of ['DEPOSIT', 'EQUITY', 'MUTUAL_FUND', 'INSURANCE_POLICIES', 'NPS']) {
        expect(types.has(t as (typeof FI_TYPES)[number])).toBe(true);
      }
    });

    it('production never creates a mock consent, even with MOCK_MODE set', async () => {
      const before = Number((await pool.query('SELECT COUNT(*) FROM consents WHERE user_id = $1', [userId])).rows[0].count);
      let threw = false;
      await withEnv({ NODE_ENV: 'production', MOCK_MODE: 'true', SETU_AA_BASE_URL: 'http://127.0.0.1:9' }, async () => {
        try {
          await createConsentRequest(userId, ['DEPOSIT'], 'Dev consent test purpose', startDate(), '', '');
        } catch {
          threw = true;
        }
      });
      expect(threw).toBe(true);
      const after = Number((await pool.query('SELECT COUNT(*) FROM consents WHERE user_id = $1', [userId])).rows[0].count);
      expect(after).toBe(before);
    });
  });

  describe('dev mock data (users without consent, non-production only)', () => {
    const users: string[] = [];
    const newUser = async () => {
      const id = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, NULL) RETURNING id',
        [crypto.randomBytes(16).toString('hex')]
      )).rows[0].id as string;
      users.push(id);
      return id;
    };
    const consentsOf = async (userId: string) =>
      (await pool.query('SELECT fi_types, status FROM consents WHERE user_id = $1', [userId])).rows;
    const snapshotCount = async (userId: string) =>
      Number((await pool.query('SELECT COUNT(*) FROM asset_snapshots_aa WHERE user_id = $1', [userId])).rows[0].count);
    const dev = { NODE_ENV: 'development', DEV_MOCK_DATA: 'true' };

    afterAll(async () => {
      await new Promise((r) => setTimeout(r, 500));
      for (const userId of users) {
        for (const t of ['user_alerts', 'nominee_status', 'insurance_policies', 'net_worth_history', 'land_sync_log', 'land_records', 'asset_snapshots_aa', 'transactions', 'agent_runs', 'consents']) {
          await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => {});
        }
        await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
      }
    });

    it('gives a user without consent one ACTIVE all-types consent, the mock AA data and mock land records, once', async () => {
      const userId = await newUser();
      // the dashboard loads several endpoints at once: they must share one seeding
      await withEnv(dev, () => Promise.all([ensureDevMockData(userId), ensureDevMockData(userId), devMockDataPreHandler({ user: { id: userId } })]));
      const rows = await consentsOf(userId);
      expect(rows.length).toBe(1);
      expect(rows[0].status).toBe('ACTIVE');
      expect(fiTypesOfRow(rows[0]).length).toBe(FI_TYPES.length);
      expect((await snapshotCount(userId)) > 0).toBe(true);
      const land = Number((await pool.query('SELECT COUNT(*) FROM land_records WHERE user_id = $1', [userId])).rows[0].count);
      expect(land).toBe(2);
      // a later request does not seed again
      await withEnv(dev, () => ensureDevMockData(userId));
      expect((await consentsOf(userId)).length).toBe(1);
    });

    it('leaves a user who already has a consent, even a revoked one, alone', async () => {
      const userId = await newUser();
      await pool.query(
        `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status)
         VALUES ($1, $2, ARRAY['DEPOSIT']::fi_type[], 'Dev consent test purpose', CURRENT_DATE - 365, CURRENT_DATE, 'REVOKED')`,
        [userId, crypto.randomUUID()]
      );
      await withEnv(dev, () => ensureDevMockData(userId));
      const rows = await consentsOf(userId);
      expect(rows.length).toBe(1);
      expect(rows[0].status).toBe('REVOKED');
      expect(await snapshotCount(userId)).toBe(0);
      expect(Number((await pool.query('SELECT COUNT(*) FROM land_records WHERE user_id = $1', [userId])).rows[0].count)).toBe(0);
    });

    it('does nothing in production or with DEV_MOCK_DATA=false', async () => {
      const prodUser = await newUser();
      await withEnv({ NODE_ENV: 'production', DEV_MOCK_DATA: 'true' }, () => ensureDevMockData(prodUser));
      expect((await consentsOf(prodUser)).length).toBe(0);

      const offUser = await newUser();
      await withEnv({ NODE_ENV: 'development', DEV_MOCK_DATA: 'false' }, () => ensureDevMockData(offUser));
      expect((await consentsOf(offUser)).length).toBe(0);
    });
  });
}

function fiTypesOfRow(row: { fi_types: string[] | string }): string[] {
  return Array.isArray(row.fi_types) ? row.fi_types : String(row.fi_types).replace(/[{}]/g, '').split(',').filter(Boolean);
}
