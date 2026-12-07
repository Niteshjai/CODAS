import * as fs from 'fs';
import { describe, it, expect } from '../testFramework';
import { MODULE_OWNERS, ownerOfModule, ownerOfTable, TABLE_OWNERS, SERVICES } from '../../src/platform/ownership';
import { findImports, findTableRefs, parseSqlTables, scanFile } from '../../src/platform/ownershipScan';
import { listSourceFiles, listSqlFiles, readBaseline, scanTree } from '../../src/platform/ownershipTree';

const HOW = "Call the owning service's internal API or consume its events instead (see docs/microservices-plan.md).";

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

    it('ignores comments and URLs', () => {
      const src =
        "// SELECT * FROM users\n/* JOIN consents */\nconst u = 'https://x.test/a'; // import from '../models/user'\n-- FROM wills";
      expect(scanFile('spend/spendAlerts', src).length).toBe(0);
    });
  });
}
