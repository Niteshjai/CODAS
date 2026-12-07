import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import Fastify from 'fastify';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { ServiceCallError } from '../../src/platform/serviceClient';
import { encryptPII } from '../../src/utils/encryption';
import { planEnforcer } from '../../src/plans/planEnforcer';
import {
  getEntitlements, canAccess, checkLimit, consumeQuota, recordUsage, releaseQuota, requireFeature,
  canAccessOrDegrade, setEntitlementsClientForTests,
} from '../../src/platform/entitlements';
import { ancestralSearch } from '../../src/ancestral/ancestralSearch';
import { getAncestralSearchQueue } from '../../src/workers/queues';

const AS = { as: 'accounts' };
const mkUser = async (): Promise<string> => (await pool.query(
  `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1, $2, $3) RETURNING id`,
  [crypto.randomBytes(16).toString('hex'), encryptPII('Plan Tester'), encryptPII('+919800000002')],
)).rows[0].id;
const subscribe = (userId: string, planId: string, status = 'active') => pool.query(
  `INSERT INTO user_subscriptions (user_id, plan_id, status, billing_cycle, current_period_end, price_paise)
   VALUES ($1, $2, $3, 'monthly', NOW() + INTERVAL '1 month', 0)`, [userId, planId, status]);
const usageOf = async (userId: string, feature: string, period: 'month' | 'year') => parseInt((await pool.query(
  `SELECT COALESCE(SUM(usage_count), 0) AS n FROM feature_usage
   WHERE user_id = $1 AND feature_key = $2 AND period = DATE_TRUNC($3, CURRENT_DATE)::DATE`,
  [userId, feature, period])).rows[0].n);
async function rejects(p: Promise<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected the call to reject');
}
const cleanup = async (ids: string[]) => {
  await pool.query('DELETE FROM ancestral_searches WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM feature_usage WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM user_subscriptions WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]).catch(() => {});
};
const down = { call: async () => { throw new ServiceCallError('commerce', 503, 'GENERAL_004', 'Service commerce is not reachable'); } } as any;

export function registerEntitlementsTests() {
  describe('commerce: entitlements API and usage quotas', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let free: string, plus: string, pro: string, cancelled: string;

    beforeAll(async () => {
      app = await buildApiApp({ services: ['commerce'], logger: false });
      free = await mkUser(); plus = await mkUser(); pro = await mkUser(); cancelled = await mkUser();
      await subscribe(plus, 'plus');
      await subscribe(pro, 'pro', 'trialing');
      await subscribe(cancelled, 'pro', 'cancelled');
    });
    afterAll(async () => {
      setEntitlementsClientForTests(null);
      await cleanup([free, plus, pro, cancelled]);
      await app.close();
    });

    it('answers plan, rank, limits and feature flags per plan (no subscription row = free)', async () => {
      const f = await getEntitlements(free, ['will_builder', 'asset_dashboard'], AS);
      expect(f.planId).toBe('free');
      expect(f.rank).toBe(0);
      expect(f.features.will_builder.allowed).toBe(false);
      expect(f.features.will_builder.requiredPlan).toBe('plus');
      expect(f.features.will_builder.upgradeUrl).toBe('/pricing');
      expect(f.features.asset_dashboard.allowed).toBe(true);
      expect(f.limits.limit_pdf_reports_pm).toBe(1);
      const p = await getEntitlements(plus, ['will_builder'], AS);
      expect(p.planId).toBe('plus');
      expect(p.rank).toBe(1);
      expect(p.features.will_builder.allowed).toBe(true);
      expect(p.limits.limit_pdf_reports_pm).toBe(null);
      const t = await getEntitlements(pro, [], AS);
      expect(t.planId).toBe('pro');
      expect(t.rank).toBe(2);
      // a cancelled subscription does not count: back to free
      expect((await getEntitlements(cancelled, [], AS)).planId).toBe('free');
    });

    it('matches planEnforcer for canAccess and checkLimit', async () => {
      for (const u of [free, plus, pro]) {
        for (const feat of ['will_builder', 'sms_alerts', 'pdf_report', 'asset_dashboard'] as const) {
          const direct = await planEnforcer.canAccess(pool, u, feat);
          const viaApi = await canAccess(u, feat, AS);
          expect(JSON.stringify(viaApi)).toBe(JSON.stringify(direct));
        }
        const d = await planEnforcer.checkLimit(pool, u, 'pdf_report', 'limit_pdf_reports_pm');
        const a = await checkLimit(u, 'pdf_report', 'limit_pdf_reports_pm', AS);
        expect(JSON.stringify(a)).toBe(JSON.stringify(d));
      }
    });

    it('rejects unknown features and limit fields with 400', async () => {
      const e1 = await rejects(getEntitlements(free, ['nope'], AS));
      expect(e1.status).toBe(400);
      const e2 = await rejects(checkLimit(free, 'pdf_report', 'password; drop', AS));
      expect(e2.status).toBe(400);
    });

    it('consumes a quota up to its limit, then refuses without counting', async () => {
      const first = await consumeQuota(free, 'pdf_report', { ...AS, limitField: 'limit_pdf_reports_pm' });
      expect(first.allowed).toBe(true);
      expect(first.consumed).toBe(true);
      const second = await consumeQuota(free, 'pdf_report', { ...AS, limitField: 'limit_pdf_reports_pm' });
      expect(second.allowed).toBe(false);
      expect(second.limitReached).toBe(true);
      expect(second.limit).toBe(1);
      expect(second.currentUsage).toBe(1);
      expect(second.upgradeUrl).toBe('/pricing');
      expect(await usageOf(free, 'pdf_report', 'month')).toBe(1);
      // the read-only check agrees
      expect((await checkLimit(free, 'pdf_report', 'limit_pdf_reports_pm', AS)).limitReached).toBe(true);
      // a feature the plan does not include is not consumable
      const off = await consumeQuota(free, 'will_builder', { ...AS, limitField: 'limit_will_allocations' });
      expect(off.allowed).toBe(false);
      expect(off.requiredPlan).toBe('plus');
      expect(await usageOf(free, 'will_builder', 'month')).toBe(0);
    });

    it('does not exceed the limit under concurrent consumption', async () => {
      const results = await Promise.all(Array.from({ length: 12 }, () =>
        consumeQuota(plus, 'will_builder', { ...AS, limitField: 'limit_will_allocations' })));
      expect(results.filter(r => r.allowed).length).toBe(5);
      expect(await usageOf(plus, 'will_builder', 'month')).toBe(5);
    });

    it('records and releases units (never below zero); unlimited plans are only counted', async () => {
      await recordUsage(plus, 'pdf_report', { ...AS });
      await recordUsage(plus, 'pdf_report', { ...AS });
      expect(await usageOf(plus, 'pdf_report', 'month')).toBe(2);
      const c = await consumeQuota(plus, 'pdf_report', { ...AS, limitField: 'limit_pdf_reports_pm' });
      expect(c.allowed).toBe(true);
      expect(await usageOf(plus, 'pdf_report', 'month')).toBe(3);
      await releaseQuota(plus, 'pdf_report', { ...AS, period: 'month' });
      expect(await usageOf(plus, 'pdf_report', 'month')).toBe(2);
      await releaseQuota(pro, 'pdf_report', { ...AS, period: 'month' });
      expect(await usageOf(pro, 'pdf_report', 'month')).toBe(0);
      await recordUsage(plus, 'unclaimed_search', { ...AS, period: 'year' });
      expect(await usageOf(plus, 'unclaimed_search', 'year')).toBe(1);
    });

    it('refuses calls without a service token', async () => {
      const res = await app.inject({ method: 'GET', url: `/internal/commerce/users/${free}/entitlements` });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('platform/entitlements: preHandlers', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let free: string, plus: string;

    beforeAll(async () => {
      app = await buildApiApp({ services: ['commerce'], logger: false });
      free = await mkUser(); plus = await mkUser();
      await subscribe(plus, 'plus');
    });
    afterAll(async () => {
      setEntitlementsClientForTests(null);
      await cleanup([free, plus]);
      await app.close();
    });

    async function gate() {
      const f = Fastify({ logger: false });
      f.addHook('onRequest', async (req) => {
        const id = req.headers['x-test-user'];
        if (id) (req as any).user = { id };
      });
      f.get('/new', { preHandler: [requireFeature('will_builder', { as: 'legacy' })] }, async () => ({ ok: true }));
      f.get('/old', { preHandler: [planEnforcer.requireFeature('will_builder', pool)] }, async () => ({ ok: true }));
      await f.ready();
      return f;
    }

    it('402 body and headers are identical to the old planEnforcer preHandler', async () => {
      const f = await gate();
      const a = await f.inject({ method: 'GET', url: '/new', headers: { 'x-test-user': free } });
      const b = await f.inject({ method: 'GET', url: '/old', headers: { 'x-test-user': free } });
      expect(a.statusCode).toBe(402);
      expect(a.body).toBe(b.body);
      expect(a.headers['content-type']).toBe(b.headers['content-type']);
      const err = a.json().error;
      expect(err.code).toBe('FEATURE_NOT_IN_PLAN');
      expect(err.currentPlan).toBe('free');
      expect(err.requiredPlan).toBe('plus');
      expect(err.upgradeUrl).toBe('/pricing');
      expect(err.feature).toBe('will_builder');
      await f.close();
    });

    it('lets an entitled user through and answers 401 without a user', async () => {
      const f = await gate();
      const ok = await f.inject({ method: 'GET', url: '/new', headers: { 'x-test-user': plus } });
      expect(ok.statusCode).toBe(200);
      const anon = await f.inject({ method: 'GET', url: '/new' });
      expect(anon.statusCode).toBe(401);
      expect(anon.json().error.code).toBe('UNAUTHENTICATED');
      await f.close();
    });

    it('fails closed with 503 (never 402) when commerce is unreachable', async () => {
      setEntitlementsClientForTests(down);
      try {
        const f = await gate();
        const res = await f.inject({ method: 'GET', url: '/new', headers: { 'x-test-user': plus } });
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe('GENERAL_004');
        await f.close();
        // decoration-only reads degrade to "not allowed"; quota calls throw
        expect(await canAccessOrDegrade(plus, 'spend_analyser', AS)).toBe(false);
        const e = await rejects(consumeQuota(plus, 'pdf_report', { ...AS, limitField: 'limit_pdf_reports_pm' }));
        expect(e.status).toBe(503);
      } finally { setEntitlementsClientForTests(null); }
    });
  });

  describe('commerce: user_current_plan view', () => {
    let a: string, b: string;
    beforeAll(async () => { a = await mkUser(); b = await mkUser(); await subscribe(b, 'plus'); });
    afterAll(async () => { await cleanup([a, b]); });

    it('resolves unqualified to commerce.user_current_plan, built from commerce tables only', async () => {
      const r = await pool.query(`SELECT n.nspname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = 'user_current_plan'::regclass`);
      expect(r.rows[0].name).toBe('commerce');
      const deps = await pool.query(`
        SELECT DISTINCT n.nspname AS schema, c.relname AS rel
        FROM pg_rewrite rw
        JOIN pg_depend d ON d.objid = rw.oid AND d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
        JOIN pg_class c ON c.oid = d.refobjid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE rw.ev_class = 'commerce.user_current_plan'::regclass AND c.oid <> 'commerce.user_current_plan'::regclass
      `);
      expect(deps.rows.map((x: any) => `${x.schema}.${x.rel}`).sort().join(',')).toBe('commerce.plans,commerce.user_subscriptions');
    });

    it('has a row only for subscribed users; the free plan comes from code', async () => {
      const none = await pool.query('SELECT * FROM commerce.user_current_plan WHERE user_id = $1', [a]);
      expect(none.rows.length).toBe(0);
      expect(await planEnforcer.getCurrentPlanId(pool, a)).toBe('free');
      const sub = await pool.query('SELECT plan_id, subscription_status, plan_name FROM commerce.user_current_plan WHERE user_id = $1', [b]);
      expect(sub.rows[0].plan_id).toBe('plus');
      expect(sub.rows[0].subscription_status).toBe('active');
      expect(await planEnforcer.getCurrentPlanId(pool, b)).toBe('plus');
    });

    it('returns the same values as the old users-joined view for subscribed users', async () => {
      const cols = `plan_id, subscription_status, billing_cycle, plan_name, price_monthly_paise, limit_land_parcels,
        limit_networth_months, limit_pdf_reports_pm, limit_unclaimed_searches_py, limit_family_members,
        limit_will_allocations, limit_property_valuations_pm, limit_ai_messages_pm, limit_api_calls_pm`;
      const oldRow = (await pool.query(`SELECT ${cols} FROM public.user_current_plan WHERE user_id = $1`, [b])).rows[0];
      const newRow = (await pool.query(`SELECT ${cols} FROM commerce.user_current_plan WHERE user_id = $1`, [b])).rows[0];
      expect(JSON.stringify(newRow)).toBe(JSON.stringify(oldRow));
    });
  });

  describe('data ownership: views in service schemas', () => {
    it('every view in a service schema reads only tables of its own schema', async () => {
      // pg_depend sees through the view definition, so a hidden cross-service join (the old
      // public.user_current_plan joined identity's users) is caught here, not by the SQL scanner.
      const r = await pool.query(`
        SELECT DISTINCT vn.nspname AS view_schema, v.relname AS view, tn.nspname AS dep_schema, t.relname AS dep
        FROM pg_class v
        JOIN pg_namespace vn ON vn.oid = v.relnamespace
        JOIN pg_rewrite rw ON rw.ev_class = v.oid
        JOIN pg_depend d ON d.objid = rw.oid AND d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
        JOIN pg_class t ON t.oid = d.refobjid AND t.oid <> v.oid
        JOIN pg_namespace tn ON tn.oid = t.relnamespace
        WHERE v.relkind = 'v'
          AND vn.nspname IN ('identity', 'accounts', 'spend', 'legacy', 'family', 'commerce')
          AND tn.nspname <> vn.nspname
      `);
      const bad = r.rows.map((x: any) => `${x.view_schema}.${x.view} -> ${x.dep_schema}.${x.dep}`);
      expect(bad.join(', ')).toBe('');
    });
  });

  describe('family: ancestral search quota via commerce', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let free: string, plus: string;
    const input = (state: string | null = 'Maharashtra') => ({
      ancestorName: 'Test Ancestor', relationship: 'grandfather', relationshipLabel: 'Grandfather', state: state as string,
    });
    // Searches enqueue a worker job; drop it again so nothing real runs for a test user.
    async function dropJobs(userIds: string[]) {
      const q = getAncestralSearchQueue();
      for (const j of await q.getJobs(['waiting', 'delayed', 'prioritized'])) {
        if (userIds.includes(j.data?.userId)) await j.remove().catch(() => {});
      }
    }

    beforeAll(async () => {
      app = await buildApiApp({ services: ['commerce'], logger: false });
      free = await mkUser(); plus = await mkUser(); await subscribe(plus, 'plus');
    });
    afterAll(async () => {
      setEntitlementsClientForTests(null);
      await dropJobs([free, plus]);
      await cleanup([free, plus]);
      await app.close();
    });

    it('free plan: one search per year, the second is refused without a row or a charge', async () => {
      const id = await ancestralSearch.startSearch(pool, free, input());
      expect(typeof id).toBe('string');
      expect(await usageOf(free, 'ancestral_search', 'year')).toBe(1);
      const row = await pool.query('SELECT plan_at_search FROM ancestral_searches WHERE id = $1', [id]);
      expect(row.rows[0].plan_at_search).toBe('free');
      const err = await rejects(ancestralSearch.startSearch(pool, free, input()));
      expect(/^FREE_PLAN_LIMIT/.test(err.message)).toBe(true);
      expect(await usageOf(free, 'ancestral_search', 'year')).toBe(1);
      const n = await pool.query('SELECT COUNT(*)::int AS n FROM ancestral_searches WHERE user_id = $1', [free]);
      expect(n.rows[0].n).toBe(1);
    });

    it('concurrent free searches: only one gets through', async () => {
      const u = await mkUser();
      try {
        const rs = await Promise.allSettled([1, 2, 3, 4].map(() => ancestralSearch.startSearch(pool, u, input())));
        expect(rs.filter(r => r.status === 'fulfilled').length).toBe(1);
        expect(await usageOf(u, 'ancestral_search', 'year')).toBe(1);
      } finally {
        await dropJobs([u]);
        await cleanup([u]);
      }
    });

    it('plus plan: unlimited, every search is counted', async () => {
      await ancestralSearch.startSearch(pool, plus, input());
      await ancestralSearch.startSearch(pool, plus, input());
      expect(await usageOf(plus, 'ancestral_search', 'year')).toBe(2);
    });

    it('a search that fails before it is queued does not cost quota', async () => {
      const u = await mkUser();
      try {
        const err = await rejects(ancestralSearch.startSearch(pool, u, input(null)));
        expect(!!err).toBe(true);
        expect(await usageOf(u, 'ancestral_search', 'year')).toBe(0);
        // the free search is still available afterwards
        await ancestralSearch.startSearch(pool, u, input());
        expect(await usageOf(u, 'ancestral_search', 'year')).toBe(1);
      } finally {
        await dropJobs([u]);
        await cleanup([u]);
      }
    });

    it('fails closed when commerce is unreachable: no row, no charge', async () => {
      const u = await mkUser();
      setEntitlementsClientForTests(down);
      try {
        const err = await rejects(ancestralSearch.startSearch(pool, u, input()));
        expect(err.status).toBe(503);
        const n = await pool.query('SELECT COUNT(*)::int AS n FROM ancestral_searches WHERE user_id = $1', [u]);
        expect(n.rows[0].n).toBe(0);
      } finally {
        setEntitlementsClientForTests(null);
        await cleanup([u]);
      }
    });
  });
}
