import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { createConsentRequest, fetchFinancialData, isDevConsentMode } from '../../src/services/accountAggregator';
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
      for (const t of ['asset_snapshots_aa', 'transactions', 'agent_runs', 'consents']) {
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
}
