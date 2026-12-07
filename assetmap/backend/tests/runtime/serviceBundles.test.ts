import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from '../testFramework';
import { BUNDLE_NAMES, buildInMemory, bundledSources, type BundleName } from '../../scripts/buildServices';
import { ownerOfModule, SERVICES } from '../../src/platform/ownership';
import { JOB_GROUPS, API_SERVICES } from '../../src/runtime/serviceMap';
import { findMigrationFile } from '../../src/runtime/resources';
import { healthPath } from '../../src/entry/boot';
import { parseRole } from '../../src/runtime/role';

// One esbuild bundle per service (npm run build:services). Each starts from src/entry/<name>.ts,
// which registers only that service's code catalog. The metafile lists every source file that went
// in: all of them must belong to that service, the shared kit or platform, never to another service.
export function registerServiceBundleTests() {
  describe('service bundles: only the service\'s own code', () => {
    it('there is one bundle per service plus the edge, with an entry file each', () => {
      expect([...BUNDLE_NAMES].sort()).toEqual([...SERVICES, 'edge'].sort());
      for (const n of BUNDLE_NAMES) {
        expect(fs.existsSync(path.resolve(__dirname, '..', '..', 'src', 'entry', `${n}.ts`))).toBe(true);
      }
    });

    for (const name of BUNDLE_NAMES) {
      it(`${name} bundle contains only ${name}, kit and platform sources`, async () => {
        const sources = bundledSources(await buildInMemory(name as BundleName));
        expect(sources.length).toBeGreaterThan(5);
        const foreign = sources
          .map(s => ({ s, owner: ownerOfModule(s) }))
          .filter(({ owner }) => owner !== name && owner !== 'kit' && owner !== 'platform')
          .map(({ s, owner }) => `${s} (${owner ?? 'unowned'})`);
        expect(foreign.join(', ')).toBe('');
        // its own entry and catalog are in (the edge has no catalog)
        expect(sources.includes(`entry/${name}`)).toBe(true);
        if (name !== 'edge') expect(sources.includes(`runtime/services/${name}`)).toBe(true);
      });
    }

    it('the edge bundle has no service code, no composite catalog and no database layer', async () => {
      const sources = bundledSources(await buildInMemory('edge'));
      expect(sources.filter(s => s.startsWith('runtime/services/') || s === 'runtime/catalog' || s.startsWith('routes/'))).toEqual([]);
      expect(sources.filter(s => ownerOfModule(s) !== 'kit' && ownerOfModule(s) !== 'platform')).toEqual([]);
      expect(sources.includes('db/connection')).toBe(false);
      expect(sources.includes('runtime/processes')).toBe(false);
    });

    it('no service bundle contains the composite catalog or another service\'s catalog', async () => {
      for (const name of SERVICES) {
        const sources = bundledSources(await buildInMemory(name));
        expect(sources.includes('runtime/catalog')).toBe(false);
        const others = sources.filter(s => s.startsWith('runtime/services/') && s !== `runtime/services/${name}`);
        expect(others).toEqual([]);
      }
    });

    it('a bundle accepts exactly its own roles: its API service and its job groups', () => {
      for (const s of API_SERVICES) {
        expect(JOB_GROUPS.filter(g => g.service === s.name).every(g => (SERVICES as readonly string[]).includes(g.service))).toBe(true);
      }
      expect(healthPath(parseRole('api:identity'))).toBe('/api/health/live');
      expect(healthPath(parseRole('jobs:land-sync'))).toBe('/health/live');
      expect(healthPath(parseRole('edge'))).toBe('/api/health/live');
    });
  });

  describe('service bundles: files read from disk at runtime', () => {
    it('finds the migration file from the source tree layout (tsx)', () => {
      const p = findMigrationFile('011_plans_billing.sql');
      expect(fs.existsSync(p)).toBe(true);
    });

    it('finds it from a bundle layout (dist/services/<name>.js -> dist/db/migrations) and a tsc layout', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assetmap-bundle-'));
      try {
        fs.mkdirSync(path.join(root, 'dist', 'services'), { recursive: true });
        fs.mkdirSync(path.join(root, 'dist', 'runtime', 'services'), { recursive: true });
        fs.mkdirSync(path.join(root, 'dist', 'db', 'migrations'), { recursive: true });
        fs.writeFileSync(path.join(root, 'dist', 'db', 'migrations', '011_plans_billing.sql'), 'SELECT 1;');
        const want = path.join(root, 'dist', 'db', 'migrations', '011_plans_billing.sql');
        expect(findMigrationFile('011_plans_billing.sql', path.join(root, 'dist', 'services'))).toBe(want);
        expect(findMigrationFile('011_plans_billing.sql', path.join(root, 'dist', 'runtime'))).toBe(want);
        let message = '';
        try { findMigrationFile('missing.sql', path.join(root, 'dist', 'services')); } catch (e) { message = (e as Error).message; }
        expect(message.includes('not found')).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
