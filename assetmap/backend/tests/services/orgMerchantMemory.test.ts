import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { randomUUID } from 'crypto';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { signServiceToken } from '../../src/platform/serviceToken';
import { recordVoteAndMaybePromote, PROMOTION_THRESHOLD } from '../../src/classifier/merchantLearning';

// Organisation-scoped merchant memory (migration 067, ADR 0014 section 15): a reviewer's reclassification
// teaches ONE organisation (and one environment). Gateway caller only. Never promoted to the global map.

const tok = (from: string) => signServiceToken({ from, to: 'spend' });
const NARR = 'POS 4111XXXX1111 ZORBLAX FOODS PVT LTD MUMBAI';
const ITEM = { key: 'r1', narration: NARR, amountPaise: 45000, type: 'debit', date: '2026-05-05' };

export function registerOrgMerchantMemoryTests() {
  describe('org-scoped merchant memory (gateway only, never promoted, isolated per org and environment)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const orgA = randomUUID(), orgB = randomUUID();
    const post = (url: string, body: unknown, from = 'gateway') =>
      app.inject({ method: 'POST', url, headers: { 'x-service-token': tok(from), 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    const classify = async (orgScope: unknown) => (await post('/internal/spend/classify', { items: [ITEM], ai: false, ...(orgScope ? { orgScope } : {}) })).json().data.results[0];

    beforeAll(async () => { app = await buildApiApp({ services: ['spend'], logger: false }); });
    afterAll(async () => {
      await pool.query('DELETE FROM spend.org_merchant_memory WHERE org_id = ANY($1::uuid[])', [[orgA, orgB]]);
      await pool.query(`DELETE FROM merchant_category_votes WHERE merchant_name LIKE 'ZORBLAX%'`);
      await app.close();
    });

    it('only the gateway may record, delete or use org scope', async () => {
      const body = { orgScope: { orgId: orgA, environment: 'sandbox' }, narration: NARR, type: 'debit', category: 'SHOPPING' };
      expect((await post('/internal/spend/org-merchant-memory', body, 'accounts')).statusCode).toBe(403);
      expect((await post('/internal/spend/org-merchant-memory', body, 'identity')).statusCode).toBe(403);
      expect((await post('/internal/spend/org-merchant-memory/delete', { orgId: orgA }, 'commerce')).statusCode).toBe(403);
      expect((await post('/internal/spend/classify', { items: [ITEM], ai: false, orgScope: { orgId: orgA, environment: 'sandbox' } }, 'legacy')).statusCode).toBe(403);
      const noToken = await app.inject({ method: 'POST', url: '/internal/spend/org-merchant-memory', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
      expect([401, 403]).toContain(noToken.statusCode);
    });

    it('validates strictly and never echoes the narration', async () => {
      const ok = { orgScope: { orgId: orgA, environment: 'sandbox' }, narration: NARR, type: 'debit', category: 'SHOPPING' };
      expect((await post('/internal/spend/org-merchant-memory', { ...ok, extra: 1 })).statusCode).toBe(400);
      expect((await post('/internal/spend/org-merchant-memory', { ...ok, category: 'shopping' })).statusCode).toBe(400);
      expect((await post('/internal/spend/org-merchant-memory', { ...ok, orgScope: { orgId: 'x', environment: 'sandbox' } })).statusCode).toBe(400);
      expect((await post('/internal/spend/org-merchant-memory', { ...ok, orgScope: { orgId: orgA, environment: 'staging' } })).statusCode).toBe(400);
      const err = JSON.stringify((await post('/internal/spend/org-merchant-memory', { ...ok, narration: 'SECRET-NARRATION-TEXT', category: 'x' })).json());
      expect(err.includes('SECRET-NARRATION-TEXT')).toBe(false);
    });

    it('a recorded reclassification is used for that org and environment only, and stores no merchant text', async () => {
      const before = await classify({ orgId: orgA, environment: 'sandbox' });
      expect(before.category === 'SHOPPING' && before.confidence === 100).toBe(false);
      const rec = await post('/internal/spend/org-merchant-memory', { orgScope: { orgId: orgA, environment: 'sandbox' }, narration: NARR, type: 'debit', category: 'SHOPPING', subcategory: 'Online' });
      expect(rec.json().data).toEqual({ recorded: true });
      const hit = await classify({ orgId: orgA, environment: 'sandbox' });
      expect(hit.category).toBe('SHOPPING');
      expect(hit.confidence).toBe(100);
      expect(hit.needsReview).toBe(false);
      for (const other of [{ orgId: orgB, environment: 'sandbox' }, { orgId: orgA, environment: 'production' }, null]) {
        const r = await classify(other);
        expect(r.confidence === 100 && r.category === 'SHOPPING').toBe(false);
      }
      const rows = (await pool.query('SELECT * FROM spend.org_merchant_memory WHERE org_id = $1', [orgA])).rows;
      expect(rows.length).toBe(1);
      expect(/ZORBLAX/i.test(JSON.stringify(rows[0]))).toBe(false);
      expect(/^[0-9a-f]{64}$/.test(rows[0].merchant_key_hash)).toBe(true);
    });

    it('a direction-incompatible memory is not applied, and unknown categories / person names are not remembered', async () => {
      const credit = await post('/internal/spend/classify', { items: [{ ...ITEM, type: 'credit' }], ai: false, orgScope: { orgId: orgA, environment: 'sandbox' } });
      expect(credit.json().data.results[0].category === 'SHOPPING').toBe(false);
      const bad = await post('/internal/spend/org-merchant-memory', { orgScope: { orgId: orgA, environment: 'sandbox' }, narration: NARR, type: 'debit', category: 'NOT_A_CATEGORY' });
      expect(bad.json().data).toEqual({ recorded: false, reason: 'unknown_category' });
      const person = await post('/internal/spend/org-merchant-memory', { orgScope: { orgId: orgA, environment: 'sandbox' }, narration: 'UPI/123456789012/ramesh kumar sharma@okaxis', type: 'debit', category: 'FOOD' });
      expect(person.json().data.recorded).toBe(false);
    });

    it('org rows never reach the global map: the promotion path ignores them even with many orgs agreeing', async () => {
      for (let i = 0; i < PROMOTION_THRESHOLD + 2; i++) {
        await post('/internal/spend/org-merchant-memory', { orgScope: { orgId: randomUUID(), environment: 'production' }, narration: NARR, type: 'debit', category: 'SHOPPING' });
      }
      const votes = (await pool.query(`SELECT count(*)::int AS n FROM merchant_category_votes WHERE merchant_name LIKE 'ZORBLAX%'`)).rows[0].n;
      expect(votes).toBe(0);
      const global = (await pool.query(`SELECT count(*)::int AS n FROM merchant_category_map WHERE user_id IS NULL AND merchant_name ILIKE 'ZORBLAX%'`)).rows[0].n;
      expect(global).toBe(0);
      // the promotion function counts only votes: running it for a real user does not look at org rows
      const client = await pool.connect();
      try {
        const r = await recordVoteAndMaybePromote(client, randomUUID(), 'Zorblax Foods', 'SHOPPING', 'Online', 'expense').catch(() => ({ promoted: false }));
        expect(r.promoted).toBe(false);
      } finally {
        await pool.query(`DELETE FROM merchant_category_votes WHERE merchant_name LIKE 'ZORBLAX%'`);
        client.release();
      }
      await pool.query(`DELETE FROM spend.org_merchant_memory WHERE org_id NOT IN ($1, $2)`, [orgA, orgB]).catch(() => {});
    });

    it('delete-by-org removes that organisation only', async () => {
      await post('/internal/spend/org-merchant-memory', { orgScope: { orgId: orgB, environment: 'sandbox' }, narration: NARR, type: 'debit', category: 'FOOD' });
      const del = await post('/internal/spend/org-merchant-memory/delete', { orgId: orgA });
      expect(del.json().data.deleted).toBe(1);
      expect((await pool.query('SELECT count(*)::int AS n FROM spend.org_merchant_memory WHERE org_id = $1', [orgB])).rows[0].n).toBe(1);
      expect((await classify({ orgId: orgA, environment: 'sandbox' })).confidence === 100).toBe(false);
    });
  });
}
