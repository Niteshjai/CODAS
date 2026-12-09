import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '../testFramework';
import { MODULE_OWNERS, ownerOfModule, ownerOfTable, TABLE_OWNERS, SERVICES, SEARCH_PATH, schemaOfTable } from '../../src/platform/ownership';
import { pool } from '../../src/db/connection';
import { findImports, findTableRefs, findUnknownTableRefs, parseSqlTables, parseSqlViews, scanFile } from '../../src/platform/ownershipScan';
import { listSourceFiles, listSqlFiles, readBaseline, scanTree } from '../../src/platform/ownershipTree';

const HOW = "Call the owning service's internal API or consume its events instead (see docs/microservices-plan.md).";

/** Tables the code queries on purpose although no migration creates them, each with the reason. */
const KNOWN_MISSING_TABLES: Record<string, string> = {
  digilocker_tokens: 'agent-worker fetchDocuments.ts treats the missing table (42P01) as "DigiLocker not set up"',
};

export function registerDataOwnershipTests() {
  describe('data ownership: tables and modules', () => {
    it('every table created by the SQL files has an owner', () => {
      const missing: string[] = [];
      for (const f of listSqlFiles()) {
        for (const t of parseSqlTables(fs.readFileSync(f, 'utf8'))) {
          if (!ownerOfTable(t)) missing.push(`${t} (${f.split(/[\\/]/).pop()})`);
        }
      }
      expect(missing.join(', ')).toBe('');
      expect(Object.keys(TABLE_OWNERS).length).toBeGreaterThan(80);
    });

    it('every table the code queries is created by a migration and owned', () => {
      // The ratchet below only sees tables ownership.ts knows, so a query on a table that no
      // migration creates (it fails on every fresh database, and no service's eraser covers it)
      // went unnoticed: public.unclaimed_assets did. Views created by migrations count as known.
      const known = new Set<string>();
      for (const f of listSqlFiles()) for (const v of parseSqlViews(fs.readFileSync(f, 'utf8'))) known.add(v);
      const unknown: string[] = [];
      const seenMissing = new Set<string>();
      for (const f of listSourceFiles()) {
        for (const t of findUnknownTableRefs(fs.readFileSync(f.abs, 'utf8'), known)) {
          if (KNOWN_MISSING_TABLES[t]) seenMissing.add(t);
          else unknown.push(`${t} (${f.rel})`);
        }
      }
      expect(unknown.length ? 'Queried but no migration creates it or ownership.ts has no owner: ' + unknown.join(', ') : '').toBe('');
      const stale = Object.keys(KNOWN_MISSING_TABLES).filter(t => !seenMissing.has(t));
      expect(stale.length ? 'No longer queried, remove from KNOWN_MISSING_TABLES: ' + stale.join(', ') : '').toBe('');
    });

    it('every source file has exactly one module owner', () => {
      const files = listSourceFiles();
      expect(files.length).toBeGreaterThan(150);
      const unowned = files.filter(f => !ownerOfModule(f.rel)).map(f => f.rel);
      expect(unowned.join(', ')).toBe('');
      // no rule key is listed under two owners (ownership.ts also throws at load time)
      const keys = Object.values(MODULE_OWNERS).flat();
      expect(new Set(keys).size).toBe(keys.length);
    });

    it('the agent worker package belongs to accounts', () => {
      expect(ownerOfModule('agent-worker/agent/orchestrator')).toBe('accounts');
      expect(SERVICES.length).toBe(6);
    });
  });

  describe('data ownership: ratchet', () => {
    const current = scanTree();
    const baseline = readBaseline();

    it('has no cross-service access outside the baseline', () => {
      const allowed = new Set(baseline);
      const fresh = current.filter(v => !allowed.has(v.key)).map(v => v.key);
      expect(fresh.length ? 'New cross-service access:\n  ' + fresh.join('\n  ') + '\n' + HOW : '').toBe('');
    });

    it('has no stale baseline entries', () => {
      const now = new Set(current.map(v => v.key));
      const stale = baseline.filter(k => !now.has(k));
      expect(
        stale.length ? 'Fixed, shrink the baseline by running `npm run ownership:baseline`:\n  ' + stale.join('\n  ') : '',
      ).toBe('');
    });

    it('keeps the baseline sorted and unique', () => {
      expect(JSON.stringify(baseline)).toBe(JSON.stringify([...new Set(baseline)].sort()));
    });
  });

  describe('data ownership: scanner', () => {
    it('finds table references and ignores unknown tables', () => {
      const refs = findTableRefs('SELECT * FROM users u JOIN consents c ON 1=1 JOIN other_thing o ON 1=1');
      expect(refs.map(r => r.table).join(',')).toBe('users,consents');
    });

    it('handles schema-qualified references', () => {
      const refs = findTableRefs('SELECT 1 FROM public.users u JOIN b2b.organizations o ON 1=1');
      expect(refs.map(r => r.table).join(',')).toBe('public.users,b2b.organizations');
      expect(ownerOfTable('b2b.organizations')).toBe('gateway');
    });

    it("flags a service touching another service's table", () => {
      const v = scanFile('spend/spendAlerts', 'await pool.query(`SELECT id FROM user_alerts WHERE 1=1`)');
      expect(v.length).toBe(1);
      expect(v[0].key).toBe('table:spend/spendAlerts->user_alerts(accounts)');
    });

    it('allows a service to use its own tables', () => {
      expect(scanFile('spend/spendAlerts', 'SELECT 1 FROM spend_alert_log').length).toBe(0);
    });

    it('flags imports across services but not kit or platform', () => {
      const src =
        "import { a } from '../models/user';\nimport { b } from '../utils/logger';\nimport { c } from '../services/auditLogger';\nconst d = await import('../billing/razorpaySubscription');";
      const keys = scanFile('spend/spendAlerts', src).map(v => v.key).sort();
      expect(keys.join(',')).toBe(
        'import:spend/spendAlerts->billing/razorpaySubscription(commerce),import:spend/spendAlerts->models/user(identity)',
      );
    });

    it('resolves require and re-exports', () => {
      const imps = findImports('routes/a', "const x = require('./b'); export * from '../c/d.js';");
      expect([...imps].sort().join(',')).toBe('c/d,routes/b');
    });

    it('flags kit code that touches a domain table or imports a service', () => {
      const v = scanFile('middleware/auth', "import { s } from '../services/sessionStore'; SELECT 1 FROM users");
      expect(v.map(x => x.key).sort().join(',')).toBe('kit:middleware/auth->services/sessionStore,kit:middleware/auth->users');
    });

    it('lets runtime/catalog and index import anything', () => {
      expect(scanFile('runtime/catalog', "const r = () => import('../routes/auth');").length).toBe(0);
      expect(scanFile('index', "import { x } from './routes/auth';").length).toBe(0);
      expect(scanFile('runtime/httpApp', "import { x } from '../routes/auth';").length).toBe(1);
    });

    it('allows INSERT into audit_logs from any service but flags reads and changes', () => {
      expect(scanFile('spend/spendAlerts', 'INSERT INTO audit_logs (a) VALUES (1)').length).toBe(0);
      const sel = scanFile('spend/spendAlerts', 'SELECT * FROM audit_logs');
      expect(sel.map(v => v.key).join(',')).toBe('table:spend/spendAlerts->audit_logs(platform)');
      expect(scanFile('spend/spendAlerts', 'DELETE FROM audit_logs').length).toBe(1);
      expect(scanFile('routes/logs', 'SELECT * FROM audit_logs').length).toBe(0);
      expect(scanFile('services/auditLogger', 'SELECT * FROM audit_logs').length).toBe(0);
    });

    it('reports queried relations nobody owns, but not CTEs, functions, catalogs or known views', () => {
      const src =
        "WITH latest AS (SELECT 1) SELECT * FROM latest JOIN users u ON 1=1 JOIN unclaimed_assets a ON 1=1\n" +
        "SELECT * FROM jsonb_array_elements(x) JOIN pg_roles r ON 1=1 JOIN information_schema.tables t ON 1=1\n" +
        "SELECT * FROM commerce.user_current_plan; UPDATE mystery_table SET a = 1\n" +
        "UPDATE users SET a = 1 WHERE a IS DISTINCT FROM true AND b IS NOT DISTINCT FROM m.uri_enc\n" +
        "throw new Error('Failed to load from server') // FROM ghost_table";
      expect(findUnknownTableRefs(src, new Set(['user_current_plan'])).join(',')).toBe('mystery_table,unclaimed_assets');
      expect(parseSqlViews('CREATE OR REPLACE VIEW commerce.user_current_plan AS SELECT 1').join(',')).toBe('commerce.user_current_plan,user_current_plan');
    });

    it('ignores comments and URLs', () => {
      const src =
        "// SELECT * FROM users\n/* JOIN consents */\nconst u = 'https://x.test/a'; // import from '../models/user'\n-- FROM wills";
      expect(scanFile('spend/spendAlerts', src).length).toBe(0);
    });
  });

  describe('data ownership: schemas (migration 056)', () => {
    // Skipped, with a message, when the database cannot be reached; the schema checks need the
    // migrated local database (docker compose, or `node migrate_azure.js`).
    async function dbReachable(): Promise<boolean> {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch (err) {
        console.log(`    (skipped: database unreachable: ${(err as Error).message})`);
        return false;
      }
    }

    it('every CREATE TABLE in migrations numbered 056 or later is schema-qualified', () => {
      const bad: string[] = [];
      for (const f of listSqlFiles()) {
        const name = path.basename(f);
        const num = /^(\d+)_/.exec(name);
        if (!num || parseInt(num[1], 10) < 56) continue;
        for (const t of parseSqlTables(fs.readFileSync(f, 'utf8'))) {
          if (!t.includes('.')) bad.push(`${t} (${name})`);
        }
      }
      expect(
        bad.length
          ? 'Unqualified CREATE TABLE would land in the first schema of the search path (identity): ' + bad.join(', ')
          : '',
      ).toBe('');
    });

    it('the connection search path lists the service schemas before public', () => {
      expect(SEARCH_PATH).toBe('identity, accounts, spend, legacy, family, commerce, platform, public');
      expect(schemaOfTable('users')).toBe('identity');
      expect(schemaOfTable('audit_logs')).toBe('platform');
      expect(schemaOfTable('_migrations_tracker')).toBe(undefined);
      expect(schemaOfTable('b2b_clients')).toBe(undefined);
    });

    it("every owned table lives in its owner's schema in the connected database", async () => {
      if (!(await dbReachable())) return;
      const { rows } = await pool.query(
        `SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE'`,
      );
      const where = new Map<string, string[]>();
      for (const r of rows) {
        const list = where.get(r.table_name) ?? [];
        list.push(r.table_schema);
        where.set(r.table_name, list);
      }
      const wrong: string[] = [];
      let checked = 0;
      for (const table of Object.keys(TABLE_OWNERS)) {
        const schema = schemaOfTable(table);
        if (!schema) continue;
        const found = where.get(table);
        if (!found) continue; // not in this database at all (older database): nothing to move
        checked++;
        if (!found.includes(schema) || found.includes('public')) {
          wrong.push(`${table}: in ${found.join('+')}, expected ${schema}`);
        }
      }
      expect(wrong.length ? 'Run migration 056: ' + wrong.join('; ') : '').toBe('');
      expect(checked).toBeGreaterThan(80);
    });

    it('unqualified names resolve to the real tables on the app pool, not the public views', async () => {
      if (!(await dbReachable())) return;
      const r = await pool.query(`SELECT relkind, relnamespace::regnamespace::text AS ns FROM pg_class WHERE oid = to_regclass('users')`);
      expect(r.rows[0].relkind).toBe('r');
      expect(r.rows[0].ns).toBe('identity');
    });

    it('public compatibility views exist and accept insert, update, delete (for connections opened before 056)', async () => {
      if (!(await dbReachable())) return;
      const view = await pool.query(
        `SELECT 1 FROM pg_views WHERE schemaname = 'public' AND viewname = 'promo_codes'`,
      );
      expect(view.rowCount).toBe(1);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL search_path TO public'); // what a pre-056 connection sees
        const ins = await client.query(
          `INSERT INTO promo_codes (code, discount_pct) VALUES ('M2-VIEW-TEST', 10) RETURNING id`,
        );
        expect(ins.rowCount).toBe(1);
        const up = await client.query(
          `INSERT INTO promo_codes (code, discount_pct) VALUES ('M2-VIEW-TEST', 5)
             ON CONFLICT (code) DO UPDATE SET discount_pct = EXCLUDED.discount_pct RETURNING discount_pct`,
        );
        expect(up.rows[0].discount_pct).toBe(5);
        const locked = await client.query(
          `SELECT id FROM promo_codes WHERE code = 'M2-VIEW-TEST' FOR UPDATE SKIP LOCKED`,
        );
        expect(locked.rowCount).toBe(1);
        const upd = await client.query(`UPDATE promo_codes SET discount_pct = 7 WHERE code = 'M2-VIEW-TEST' RETURNING discount_pct`);
        expect(upd.rows[0].discount_pct).toBe(7);
        const real = await client.query(`SELECT discount_pct FROM commerce.promo_codes WHERE code = 'M2-VIEW-TEST'`);
        expect(real.rows[0].discount_pct).toBe(7); // the row is in the real table
        const del = await client.query(`DELETE FROM promo_codes WHERE code = 'M2-VIEW-TEST' RETURNING id`);
        expect(del.rowCount).toBe(1);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    });
  });
}
