// Phase M7 part B: what a service's own database login can and cannot reach (migration 059), the
// login-role helper behind `npm run db:service-logins`, and the compatibility-view drop/restore
// script. Real database: temporary LOGIN roles (random names and passwords) are created IN ROLE
// svc_<service> and dropped in afterAll, even when a test fails.
import crypto from 'crypto';
import { Client, Pool } from 'pg';
import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { SERVICES, SEARCH_PATH, type ServiceName } from '../../src/platform/ownership';
import { ensureServiceLogin, groupRoleName, loginRoleName, passwordEnvVar, scramVerifier, serviceDatabaseUrl, serviceUrlTemplate } from '../../src/platform/serviceLogins';
import { compatViewList, dropCompatViews, restoreCompatViews } from '../../scripts/dropCompatViews';
import { buildSpecs } from '../../src/runtime/supervisor';
import { listNomineeCandidates, getNomineeStates } from '../../src/accounts/legacyAssetApi';
import { summariseTransactions, summariseAnomalies } from '../../src/accounts/scoringInputs';
import { ensureMockUser } from '../../src/identity/mockUser';
import { insightItems, budgetItems } from '../../src/spend/feedRoutes';
import { willItems, recoveryItems, nomineeTaskFacts } from '../../src/legacy/feedRoutes';

const SEARCH = SEARCH_PATH.replace(/\s+/g, '');
const RUN = crypto.randomBytes(4).toString('hex');
const roleOf = (s: string) => `svctest_${RUN}_${s}`;

interface Login { role: string; password: string; client: Client; pool: Pool }
const logins = {} as Record<ServiceName, Login>;
let userId = '';
let consentsTable = false;

function urlFor(role: string, password: string): string {
  const u = new URL(process.env.DATABASE_URL!);
  u.username = role;
  u.password = password;
  return u.toString();
}

/** Runs fn in a transaction on the service's restricted login and rolls it back. */
async function rolledBack<T>(s: ServiceName, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = logins[s].client;
  await c.query('BEGIN');
  try { return await fn(c); } finally { await c.query('ROLLBACK'); }
}

async function code(c: Client, sql: string, params: unknown[] = []): Promise<string> {
  try { await c.query(sql, params); return 'ok'; } catch (e) { return (e as { code?: string }).code ?? 'error'; }
}

/** A statement that fails inside a transaction needs a savepoint to keep the transaction usable. */
async function codeInTx(c: Client, sql: string, params: unknown[] = []): Promise<string> {
  await c.query('SAVEPOINT t');
  const r = await code(c, sql, params);
  await c.query(r === 'ok' ? 'RELEASE SAVEPOINT t' : 'ROLLBACK TO SAVEPOINT t');
  return r;
}

// One representative table per service, with an own-row filter (every table here has user_id or a
// primary_user_id and, except identity.users and the support ticket, an RLS isolation policy).
interface Rep { table: string; insert: string; params: (u: string) => unknown[]; update: string; del: string; rls: boolean }
const REP: Record<ServiceName, Rep> = {
  identity: {
    table: 'identity.users', rls: false,
    insert: `INSERT INTO identity.users (name_encrypted) VALUES ('rep') RETURNING id::text AS k`,
    params: () => [], update: `UPDATE identity.users SET name_encrypted = 'rep2' WHERE id::text = $1`,
    del: `DELETE FROM identity.users WHERE id::text = $1`,
  },
  accounts: {
    table: 'accounts.user_alerts', rls: true,
    insert: `INSERT INTO accounts.user_alerts (user_id, alert_type, severity, title, body) VALUES ($1, 'balance_drop', 'info', 'rep', 'rep') RETURNING id::text AS k`,
    params: (u) => [u], update: `UPDATE accounts.user_alerts SET title = 'rep2' WHERE id::text = $1`,
    del: `DELETE FROM accounts.user_alerts WHERE id::text = $1`,
  },
  spend: {
    table: 'spend.category_budgets', rls: true,
    insert: `INSERT INTO spend.category_budgets (user_id, category, budget_paise) VALUES ($1, 'rep', 100) RETURNING id::text AS k`,
    params: (u) => [u], update: `UPDATE spend.category_budgets SET budget_paise = 200 WHERE id::text = $1`,
    del: `DELETE FROM spend.category_budgets WHERE id::text = $1`,
  },
  legacy: {
    table: 'legacy.wills', rls: true,
    insert: `INSERT INTO legacy.wills (user_id, testator_name_enc) VALUES ($1, 'rep') RETURNING id::text AS k`,
    params: (u) => [u], update: `UPDATE legacy.wills SET testator_name_enc = 'rep2' WHERE id::text = $1`,
    del: `DELETE FROM legacy.wills WHERE id::text = $1`,
  },
  family: {
    table: 'family.family_vaults', rls: true,
    insert: `INSERT INTO family.family_vaults (primary_user_id) VALUES ($1) RETURNING id::text AS k`,
    params: (u) => [u], update: `UPDATE family.family_vaults SET primary_user_id = primary_user_id WHERE id::text = $1`,
    del: `DELETE FROM family.family_vaults WHERE id::text = $1`,
  },
  commerce: {
    table: 'commerce.support_tickets', rls: false,
    insert: `INSERT INTO commerce.support_tickets (reference, user_id, category, subject) VALUES ($2, $1, 'other', 'rep') RETURNING id::text AS k`,
    params: (u) => [u, `REP-${RUN}`], update: `UPDATE commerce.support_tickets SET subject = 'rep2' WHERE id::text = $1`,
    del: `DELETE FROM commerce.support_tickets WHERE id::text = $1`,
  },
};

export function registerServiceRolesTests() {
  describe('service roles (migration 059)', () => {
    beforeAll(async () => {
      userId = (await pool.query(`INSERT INTO identity.users (name_encrypted) VALUES ('svc-roles-test') RETURNING id::text AS id`)).rows[0].id;
      consentsTable = !!(await pool.query(`SELECT to_regclass('public.b2b_user_consents') AS t`)).rows[0].t;
      const admin = await pool.connect();
      try {
        for (const s of SERVICES) {
          const password = crypto.randomBytes(24).toString('hex');
          await ensureServiceLogin(admin, s, password, roleOf(s));
          const client = new Client({ connectionString: urlFor(roleOf(s), password), options: `-c search_path=${SEARCH}` });
          await client.connect();
          const p = new Pool({ connectionString: urlFor(roleOf(s), password), options: `-c search_path=${SEARCH}`, max: 2 });
          logins[s] = { role: roleOf(s), password, client, pool: p };
        }
      } finally {
        admin.release();
      }
    });

    afterAll(async () => {
      for (const s of SERVICES) {
        const l = logins[s];
        if (l) { await l.client.end().catch(() => undefined); await l.pool.end().catch(() => undefined); }
      }
      for (const s of [...SERVICES, 'rot']) {
        await pool.query(`DROP ROLE IF EXISTS ${roleOf(s)}`).catch(() => undefined);
      }
      if (userId) await pool.query('DELETE FROM identity.users WHERE id::text = $1', [userId]).catch(() => undefined);
    });

    it('login helper: names, env vars, urls and SCRAM verifier', () => {
      expect(loginRoleName('identity')).toBe('svc_identity_login');
      expect(groupRoleName('identity')).toBe('svc_identity');
      expect(passwordEnvVar('accounts')).toBe('SVC_ACCOUNTS_DB_PASSWORD');
      const t = serviceUrlTemplate('postgresql://u:p@db.example:5432/app?sslmode=require', 'spend');
      expect(t).toBe('postgresql://svc_spend_login:${SVC_SPEND_DB_PASSWORD}@db.example:5432/app?sslmode=require');
      const u = serviceDatabaseUrl('postgresql://u:p@db.example:5432/app', 'spend', 'a b/c');
      expect(u.includes('svc_spend_login')).toBe(true);
      expect(new URL(u).password).toBe('a%20b%2Fc');
      expect(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(scramVerifier('x'.repeat(20)))).toBe(true);
    });

    it('login helper: refuses a short password and re-running rotates it', async () => {
      let rotated = '';
      const admin = await pool.connect();
      try {
        let msg = '';
        try { await ensureServiceLogin(admin, 'spend', 'short', roleOf('rot')); } catch (e) { msg = (e as Error).message; }
        expect(msg.includes('at least')).toBe(true);
        const first = crypto.randomBytes(20).toString('hex');
        expect(await ensureServiceLogin(admin, 'spend', first, roleOf('rot'))).toBe('created');
        expect(await ensureServiceLogin(admin, 'spend', crypto.randomBytes(20).toString('hex'), roleOf('rot'))).toBe('updated');
        rotated = first;
      } finally {
        admin.release();
      }
      // the rotated password no longer matches the one the open client used: a fresh login fails
      const bad = new Client({ connectionString: urlFor(roleOf('rot'), rotated) });
      let failed = false;
      try { await bad.connect(); } catch { failed = true; } finally { await bad.end().catch(() => undefined); }
      expect(failed).toBe(true);
    });

    it('login roles are plain: LOGIN, one group role, no superuser, createrole, createdb, bypassrls', async () => {
      for (const s of SERVICES) {
        const r = await pool.query(
          `SELECT r.rolcanlogin, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, r.rolreplication,
                  (SELECT array_agg(g.rolname::text) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS member_of
             FROM pg_roles r WHERE r.rolname = $1`, [roleOf(s)]);
        const row = r.rows[0];
        expect(row.rolcanlogin).toBe(true);
        expect(row.rolsuper || row.rolcreaterole || row.rolcreatedb || row.rolbypassrls || row.rolreplication).toBe(false);
        expect(JSON.stringify(row.member_of)).toBe(JSON.stringify([`svc_${s}`]));
        const g = await pool.query('SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = $1', [`svc_${s}`]);
        expect(g.rows[0].rolcanlogin || g.rows[0].rolsuper || g.rows[0].rolbypassrls || g.rows[0].rolcreaterole || g.rows[0].rolcreatedb).toBe(false);
      }
    });

    it('each service can SELECT, INSERT, UPDATE and DELETE a representative own table', async () => {
      for (const s of SERVICES) {
        const rep = REP[s];
        await rolledBack(s, async (c) => {
          const ins = await c.query(rep.insert, rep.params(userId));
          const key = ins.rows[0].k as string;
          const sel = await c.query(`SELECT count(*)::int AS n FROM ${rep.table} WHERE id::text = $1`, [key]);
          expect(sel.rows[0].n).toBe(1);
          expect((await c.query(rep.update, [key])).rowCount).toBe(1);
          expect((await c.query(rep.del, [key])).rowCount).toBe(1);
        });
      }
    });

    it('each service can read every table of its own schema (RLS tables included) and use its outbox and inbox', async () => {
      for (const s of SERVICES) {
        const tables = (await pool.query(
          `SELECT c.relname FROM pg_class c WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r','p','v')`, [s])).rows;
        expect(tables.length).toBeGreaterThan(2);
        for (const t of tables) {
          const r = await code(logins[s].client, `SELECT 1 FROM ${s}.${t.relname} LIMIT 1`);
          expect(`${s}.${t.relname} ${r}`).toBe(`${s}.${t.relname} ok`);
        }
        await rolledBack(s, async (c) => {
          const o = await c.query(`INSERT INTO ${s}.outbox_events (event_type, payload) VALUES ('rep.test', '{}') RETURNING id`);
          expect((await c.query(`UPDATE ${s}.outbox_events SET attempts = attempts + 1, published_at = now() WHERE id = $1`, [o.rows[0].id])).rowCount).toBe(1);
          await c.query(`INSERT INTO ${s}.inbox_events (consumer, event_id, event_type) VALUES ('rep', gen_random_uuid(), 'rep.test')`);
          expect((await c.query(`DELETE FROM ${s}.inbox_events WHERE consumer = 'rep'`)).rowCount).toBe(1);
        });
      }
    });

    it('every RLS table of a service schema has its svc_<service>_access policy', async () => {
      for (const s of SERVICES) {
        const r = await pool.query(
          `SELECT c.relname FROM pg_class c
            WHERE c.relnamespace = ($1::text)::regnamespace AND c.relkind IN ('r','p') AND c.relrowsecurity
              AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = $1::text AND p.tablename = c.relname
                               AND p.policyname = $2::text AND $3::name = ANY (p.roles))`,
          [s, `svc_${s}_access`, `svc_${s}`]);
        expect(r.rows.map(x => `${s}.${x.relname}`).join(', ')).toBe('');
      }
    });

    it('every service can INSERT into platform.audit_logs (also RETURNING id, and via the search path)', async () => {
      for (const s of SERVICES) {
        await rolledBack(s, async (c) => {
          const a = await c.query(`INSERT INTO platform.audit_logs (user_id, action, entity_type) VALUES ($1, 'AUDIT_LOG_VIEWED'::audit_action, 'svc-roles-test') RETURNING id`, [userId]);
          expect(a.rows[0].id === undefined).toBe(false);
          await c.query(`INSERT INTO audit_logs (user_id, action, entity_type) VALUES ($1, 'AUDIT_LOG_VIEWED'::audit_action, 'svc-roles-test')`, [userId]);
        });
      }
    });

    it('audit_logs: UPDATE and DELETE are denied to every service, whole-table SELECT only to identity and accounts', async () => {
      for (const s of SERVICES) {
        const c = logins[s].client;
        expect(await code(c, `UPDATE platform.audit_logs SET entity_type = 'x' WHERE false`)).toBe('42501');
        expect(await code(c, `DELETE FROM platform.audit_logs WHERE false`)).toBe('42501');
        expect(await code(c, `TRUNCATE platform.audit_logs`)).toBe('42501');
        const sel = await code(c, `SELECT * FROM platform.audit_logs LIMIT 1`);
        expect(sel).toBe(s === 'identity' || s === 'accounts' ? 'ok' : '42501');
        expect(await code(c, `SELECT id FROM platform.audit_logs LIMIT 1`)).toBe('ok');
      }
    });

    it('denied matrix: no privilege on any table, view or sequence of another service schema, and no CREATE anywhere', async () => {
      const lines: string[] = [];
      for (const s of SERVICES) {
        const r = await pool.query(
          `SELECT n.nspname || '.' || c.relname AS obj,
                  c.relkind IN ('S') AS seq
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = ANY ($2) AND n.nspname <> $3 AND c.relkind IN ('r','p','v','S')
              AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($1, c.oid, 'USAGE,SELECT,UPDATE')
                       ELSE has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') END`,
          [roleOf(s), SERVICES.filter(x => x !== s), s]);
        for (const row of r.rows) lines.push(`${s} -> ${row.obj}`);
        const sch = await pool.query(
          `SELECT n.nspname FROM pg_namespace n
            WHERE n.nspname = ANY ($2) AND (has_schema_privilege($1, n.oid, 'USAGE') OR has_schema_privilege($1, n.oid, 'CREATE'))
              AND n.nspname <> $3`, [roleOf(s), SERVICES.filter(x => x !== s), s]);
        for (const row of sch.rows) lines.push(`${s} -> schema ${row.nspname}`);
        const create = await pool.query(
          `SELECT n.nspname FROM pg_namespace n WHERE n.nspname IN ('public','platform', $2) AND has_schema_privilege($1, n.oid, 'CREATE')`,
          [roleOf(s), s]);
        for (const row of create.rows) lines.push(`${s} may CREATE in ${row.nspname}`);
      }
      expect(lines.join('\n')).toBe('');
    });

    it('denied matrix: SELECT on every table of every other service schema is permission denied (42501)', async () => {
      const all = (await pool.query(
        `SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY ($1) AND c.relkind IN ('r','p','v') ORDER BY 1, 2`, [[...SERVICES]])).rows as Array<{ nspname: string; relname: string }>;
      const wrong: string[] = [];
      let checked = 0;
      for (const s of SERVICES) {
        for (const t of all) {
          if (t.nspname === s) continue;
          checked++;
          const r = await code(logins[s].client, `SELECT 1 FROM ${t.nspname}.${t.relname} LIMIT 1`);
          if (r !== '42501') wrong.push(`${s} -> ${t.nspname}.${t.relname}: ${r}`);
        }
      }
      expect(checked).toBeGreaterThan(300);
      expect(wrong.join('\n')).toBe('');
    });

    it('denied matrix: the public compatibility views and the migrator table are denied to every service', async () => {
      const views = (await pool.query(
        `SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'v'`)).rows as Array<{ relname: string }>;
      const wrong: string[] = [];
      for (const s of SERVICES) {
        const c = logins[s].client;
        for (const v of views) {
          const r = await code(c, `SELECT 1 FROM public.${v.relname} LIMIT 1`);
          if (r !== '42501') wrong.push(`${s} -> public.${v.relname}: ${r}`);
        }
        const mig = await code(c, `SELECT 1 FROM public._migrations_tracker LIMIT 1`);
        if (mig !== '42501') wrong.push(`${s} -> public._migrations_tracker: ${mig}`);
        // an unqualified name of another service's table falls through the search path to the view (or to nothing)
        const other = s === 'identity' ? 'sessions_dummy_none' : 'users';
        const r = await code(c, `SELECT 1 FROM ${other} LIMIT 1`);
        if (r === 'ok') wrong.push(`${s} -> unqualified ${other} succeeded`);
      }
      expect(wrong.join('\n')).toBe('');
    });

    it('b2b_user_consents (gateway-owned): no service role may read, write or delete it (migration 060 removed the identity erasure exception)', async () => {
      if (!consentsTable) return;
      for (const s of SERVICES) {
        const c = logins[s].client;
        const del = await rolledBack(s, (cl) => codeInTx(cl, `DELETE FROM public.b2b_user_consents WHERE user_id = $1`, [userId]));
        expect(del).toBe('42501');
        expect(await code(c, `SELECT * FROM public.b2b_user_consents LIMIT 1`)).toBe('42501');
        expect(await code(c, `SELECT user_id FROM public.b2b_user_consents LIMIT 1`)).toBe('42501');
        expect(await code(c, `UPDATE public.b2b_user_consents SET user_id = user_id WHERE false`)).toBe('42501');
        expect(await code(c, `INSERT INTO public.b2b_user_consents (user_id) SELECT $1 WHERE false`, [userId])).toBe('42501');
      }
    });

    it('default privileges: a table the migration owner creates in a service schema is usable by that service only', async () => {
      const owner = (await pool.query('SELECT current_user AS u')).rows[0].u as string;
      const def = await pool.query(
        `SELECT 1 FROM pg_default_acl d WHERE d.defaclrole = $1::regrole AND d.defaclnamespace = 'accounts'::regnamespace AND d.defaclobjtype = 'r'`, [owner]);
      if (!def.rowCount) return; // the test database was set up by a different owner than the migration
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('CREATE TABLE accounts.zz_defpriv_probe (id int)');
        const own = await c.query(`SELECT has_table_privilege('svc_accounts', 'accounts.zz_defpriv_probe', 'SELECT,INSERT,UPDATE,DELETE') AS ok`);
        const other = await c.query(`SELECT has_table_privilege('svc_spend', 'accounts.zz_defpriv_probe', 'SELECT') AS ok`);
        expect(own.rows[0].ok).toBe(true);
        expect(other.rows[0].ok).toBe(false);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    // These run after the grants suite's beforeAll, which created the logins.
    it('accounts: nominee candidates, nominee states, scoring inputs', async () => {
      const p = logins.accounts.pool;
      const rows = await listNomineeCandidates(p, userId, { order: 'value' });
      expect(Array.isArray(rows)).toBe(true);
      expect((await getNomineeStates(p, [crypto.randomUUID()])).length).toBe(0);
      expect(typeof (await summariseTransactions(p, userId))).toBe('object');
      expect(typeof (await summariseAnomalies(p, userId, 30))).toBe('object');
    });

    it('identity: mock-user upsert and a contact lookup', async () => {
      const c = logins.identity.client;
      await c.query('BEGIN');
      try {
        await ensureMockUser({ query: (sql: string, p?: unknown[]) => c.query(sql, p) } as unknown as Pool);
        const r = await c.query(`SELECT id FROM users WHERE id = $1`, ['00000000-0000-4000-a000-000000000001']);
        expect(r.rowCount).toBe(1);
        const me = await c.query(`SELECT id FROM users WHERE id = $1`, [userId]);
        expect(me.rowCount).toBe(1);
        // two-factor status, as identity's internal route reads it
        await c.query('SELECT is_enabled, disabled_at FROM user_two_factor WHERE user_id = $1', [userId]);
      } finally {
        await c.query('ROLLBACK');
      }
    });

    it('spend: insight and budget feed items', async () => {
      const p = logins.spend.pool;
      expect(Array.isArray(await insightItems(p, userId))).toBe(true);
      expect(Array.isArray(await budgetItems(p, userId, new Date()))).toBe(true);
      const net = await p.query(
        `SELECT COALESCE(SUM(amount_paise / 100), 0)::bigint AS n FROM classified_transactions WHERE user_id = $1`, [userId]);
      expect(net.rowCount).toBe(1);
    });

    it('legacy: will, recovery and nominee-task feed items', async () => {
      const p = logins.legacy.pool;
      expect(Array.isArray(await willItems(p, userId, new Date()))).toBe(true);
      expect(Array.isArray(await recoveryItems(p, userId))).toBe(true);
      expect(Array.isArray((await nomineeTaskFacts(p, userId)).items)).toBe(true);
    });

    it('family and commerce: own tables, the plan view and the plan catalogue', async () => {
      // (their feed functions call identity over the service client, which is not reachable in a test process)
      const f = await logins.family.pool.query('SELECT count(*)::int AS n FROM family_vaults WHERE primary_user_id = $1', [userId]);
      expect(f.rows[0].n).toBe(0);
      const plan = await logins.commerce.pool.query('SELECT * FROM user_current_plan WHERE user_id = $1', [userId]);
      expect(plan.rowCount).toBe(0);
      expect((await logins.commerce.pool.query('SELECT id FROM plans')).rowCount).toBeGreaterThan(0);
      expect((await logins.commerce.pool.query('SELECT count(*)::int AS n FROM support_tickets WHERE user_id = $1', [userId])).rows[0].n).toBe(0);
    });

    it('a service cannot read another service through the real code path either', async () => {
      // legacy's pool asking for accounts' tables: denied, not empty
      let c = '';
      try { await logins.legacy.pool.query('SELECT 1 FROM canonical_assets LIMIT 1'); c = 'ok'; } catch (e) { c = (e as { code?: string }).code ?? 'error'; }
      expect(c === 'ok').toBe(false);
      try { await logins.spend.pool.query('SELECT 1 FROM accounts.transactions LIMIT 1'); c = 'ok'; } catch (e) { c = (e as { code?: string }).code ?? 'error'; }
      expect(c).toBe('42501');
    });

    it('SPLIT_SERVICE_DB_LOGINS=1 gives each service and job group its own login, and the edge none', () => {
      const env: NodeJS.ProcessEnv = { DATABASE_URL: 'postgresql://owner:ownerpw@dbhost:5432/app' };
      for (const s of SERVICES) env[passwordEnvVar(s)] = `pw-${s}-0123456789`;
      const specs = buildSpecs({}, { ...env, SPLIT_SERVICE_DB_LOGINS: '1' });
      for (const sp of specs) {
        if (sp.kind === 'edge') { expect(sp.env.DATABASE_URL).toBe(''); continue; }
        const svc = sp.kind === 'api' ? sp.service.replace('api:', '') : sp.bundle;
        const u = new URL(sp.env.DATABASE_URL);
        expect(u.username).toBe(`svc_${svc}_login`);
        expect(u.password).toBe(`pw-${svc}-0123456789`);
        expect(u.host).toBe('dbhost:5432');
        expect(u.pathname).toBe('/app');
      }
      // off by default: children inherit DATABASE_URL untouched
      expect(buildSpecs({}, env).every(sp => sp.env.DATABASE_URL === undefined)).toBe(true);
      let msg = '';
      try { buildSpecs({}, { DATABASE_URL: env.DATABASE_URL, SPLIT_SERVICE_DB_LOGINS: '1' }); } catch (e) { msg = (e as Error).message; }
      expect(msg.includes('SVC_')).toBe(true);
    });

    it('lists the 85 views of migration 056', () => {
      expect(compatViewList().length).toBe(85);
      expect(compatViewList().some(v => v.table === 'user_erasures')).toBe(false);
    });

    it('refuses to drop anything when 056-058 are not recorded as applied', async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`DELETE FROM public._migrations_tracker WHERE filename = '058_commerce_current_plan.sql'`);
        let msg = '';
        try { await dropCompatViews(c, { apply: false }); } catch (e) { msg = (e as Error).message; }
        expect(msg.includes('058_commerce_current_plan.sql')).toBe(true);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });

    it('dry run lists, apply drops (code keeps working), a second apply is a no-op, restore brings back identical views', async () => {
      const snapshot = async () => (await pool.query(
        `SELECT c.relname, c.relkind, c.reloptions::text AS opts, COALESCE(c.relacl, acldefault('r', c.relowner))::text AS acl, pg_get_viewdef(c.oid) AS def
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'v' ORDER BY 1`)).rows;
      const before = await snapshot();
      const wasDropped = before.length === 0; // an operator may already have dropped them on this database
      const admin = await pool.connect();
      try {
        if (!wasDropped) {
          const dry = await dropCompatViews(admin, { apply: false });
          expect(dry.items.filter(i => i.action === 'drop').length).toBe(before.length);
          expect((await snapshot()).length).toBe(before.length);

          const done = await dropCompatViews(admin, { apply: true });
          expect(done.items.filter(i => i.action === 'drop').length).toBe(before.length);
          expect((await snapshot()).length).toBe(0);
        }
        // service code runs through the normal pool with the views gone
        expect(Array.isArray(await listNomineeCandidates(pool, userId, {}))).toBe(true);
        expect((await pool.query('SELECT 1 FROM users WHERE id::text = $1', [userId])).rowCount).toBe(1);
        expect((await pool.query('SELECT count(*)::int AS n FROM audit_logs')).rows[0].n >= 0).toBe(true);
        const again = await dropCompatViews(admin, { apply: true });
        expect(again.items.filter(i => i.action === 'drop').length).toBe(0);
      } finally {
        // always leave the views as they were found (restore is idempotent)
        if (!wasDropped) {
          const dry = await restoreCompatViews(admin, { apply: false });
          expect(dry.items.filter(i => i.action === 'create').length).toBeGreaterThan(0);
          await restoreCompatViews(admin, { apply: true });
        }
        admin.release();
      }
      if (!wasDropped) {
        const after = await snapshot();
        expect(after.length).toBe(before.length);
        // Same views, kinds, options and privileges
        const shape = (rows: typeof before) => JSON.stringify(rows.map(r => ({ relname: r.relname, relkind: r.relkind, opts: r.opts, acl: r.acl })));
        expect(shape(after)).toBe(shape(before));
        // Each single-table view exposes exactly its table's current columns (what 056 creates). A view
        // made by 056 before a later migration added columns to its table (e.g. 061 on a freshly built
        // database) lists fewer; restore rebuilds it from the table as it is now, so only views whose
        // columns already matched must keep an identical definition.
        const cols = async (schema: string, rel: string) => (await pool.query(
          `SELECT string_agg(column_name, ',' ORDER BY ordinal_position) AS c FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = $2`, [schema, rel])).rows[0].c as string;
        const bases = new Map<string, { schema: string; table: string }[]>();
        for (const r of (await pool.query(
          `SELECT view_name, table_schema, table_name FROM information_schema.view_table_usage WHERE view_schema = 'public'`)).rows) {
          bases.set(r.view_name, [...(bases.get(r.view_name) ?? []), { schema: r.table_schema, table: r.table_name }]);
        }
        const beforeDef = new Map(before.map(r => [r.relname, r.def]));
        for (const r of after) {
          const base = bases.get(r.relname) ?? [];
          if (base.length !== 1) { expect(r.def).toBe(beforeDef.get(r.relname)); continue; } // e.g. user_current_plan (a join)
          const tableCols = await cols(base[0].schema, base[0].table);
          expect(await cols('public', r.relname)).toBe(tableCols);
          if (beforeDef.get(r.relname) === r.def) continue;
          // Only a view that was missing some of its table's columns may come back different
          const beforeCols = (beforeDef.get(r.relname) ?? '').match(/^\s*SELECT\s+([\s\S]*?)\s+FROM\s/i)?.[1]
            .split(',').map(s => s.trim()) ?? [];
          expect(beforeCols.length < tableCols.split(',').length).toBe(true);
        }
        const c2 = await pool.connect();
        try {
          const again = await restoreCompatViews(c2, { apply: true });
          expect(again.items.filter(i => i.action === 'create').length).toBe(0);
        } finally {
          c2.release();
        }
      }
    });
  });
}
