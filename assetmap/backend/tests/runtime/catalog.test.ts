import { describe, it, expect } from '../testFramework';
import { API_SERVICES, JOBS, JOB_GROUPS, ownerOf } from '../../src/runtime/serviceMap';
import { API_ROUTE_MODULES, JOB_STARTERS } from '../../src/runtime/catalog';
import { buildApiApp } from '../../src/runtime/httpApp';
import { SERVICE_CATALOGS } from '../../src/runtime/catalog';
import { ownerOfModule } from '../../src/platform/ownership';

// The 26 route modules index.ts registered before the split, plus routes/waitlist, routes/prelaunch and routes/benefits. Each must be served by exactly one
// API service, otherwise a feature silently disappears (or is served twice) in split mode.
const ORIGINAL_ROUTE_MODULES = [
  'routes/auth', 'routes/consent', 'routes/assets', 'routes/land', 'routes/estate', 'routes/documents',
  'routes/reports', 'routes/alerts', 'routes/insurance', 'routes/unclaimed', 'routes/scoring',
  'routes/recovery', 'routes/will', 'routes/loan', 'routes/logs', 'routes/plans', 'routes/support',
  'routes/nominee', 'routes/spend', 'routes/family', 'routes/settings', 'routes/manual',
  'routes/ancestral', 'routes/twoFactor', 'routes/notifications', 'routes/agent',
  'routes/waitlist', // added after the split (commerce)
  'routes/prelaunch', // added after the split (identity)
  'routes/benefits', // added after the split (accounts)
];

const HEALTH = new Set(['/api/health', '/api/health/live']);

export function registerRuntimeCatalogTests() {
  describe('runtime catalog: services, routes and jobs', () => {
    it('every route module of the old index.ts is owned by exactly one service', () => {
      const owned: string[] = [];
      for (const s of API_SERVICES) {
        for (const m of API_ROUTE_MODULES[s.name] ?? []) {
          if (!m.module.includes('#')) owned.push(m.module);
        }
      }
      expect([...owned].sort()).toEqual([...ORIGINAL_ROUTE_MODULES].sort());
      expect(new Set(owned).size).toBe(owned.length);
      expect(ORIGINAL_ROUTE_MODULES.length).toBe(29);
    });

    it('the catalog has a loader for exactly the services in the service map', () => {
      expect(Object.keys(API_ROUTE_MODULES).sort()).toEqual(API_SERVICES.map(s => s.name).sort());
    });

    it('the inline admin migration route is served by commerce', () => {
      expect(API_ROUTE_MODULES.commerce.some(m => m.module === 'runtime/services/commerce#admin-run-migration')).toBe(true);
      expect(ownerOf('/api/admin/run-migration')?.name).toBe('commerce');
    });

    for (const service of API_SERVICES) {
      it(`service ${service.name}: registered routes match its prefixes`, async () => {
        const urls: string[] = [];
        const app = await buildApiApp({ services: [service.name], logger: false, onRoute: (r) => urls.push(r.url) });
        try {
          await app.ready();
          // '*' is the CORS plugin's catch-all OPTIONS route
          // Internal (service-to-service) routes live under /internal/<own name> only
          const internal = urls.filter(u => u.startsWith('/internal/'));
          expect(internal.filter(u => !u.startsWith(`/internal/${service.name}/`))).toEqual([]);
          const routes = urls.filter(u => !HEALTH.has(u) && u !== '*' && !u.startsWith('/internal/'));
          expect(routes.length).toBeGreaterThan(0);
          const strays = routes.filter(u => ownerOf(u)?.name !== service.name);
          expect(strays).toEqual([]);
          // Every prefix the map promises (and the edge will route) has at least one real route
          for (const p of service.prefixes) {
            const has = routes.some(u => u === p || u.startsWith(p + '/'));
            if (!has) throw new Error(`prefix ${p} has no routes in service ${service.name}`);
          }
          // Explicit registration prefixes belong to the service
          for (const m of API_ROUTE_MODULES[service.name]) {
            if (m.prefix) expect(ownerOf(m.prefix)?.name).toBe(service.name);
          }
        } finally {
          await app.close();
        }
      });
    }

    it('every job id has a starter and belongs to exactly one group', () => {
      for (const id of JOBS) {
        expect(typeof JOB_STARTERS[id]).toBe('function');
        const groups = JOB_GROUPS.filter(g => g.jobs.includes(id));
        expect(groups.length).toBe(1);
      }
      for (const g of JOB_GROUPS) for (const id of g.jobs) expect(JOBS.includes(id)).toBe(true);
      expect(Object.keys(JOB_STARTERS).sort()).toEqual([...JOBS].sort());
    });

    it('every job group holds jobs of exactly one service and the code of those jobs belongs to it', () => {
      for (const g of JOB_GROUPS) {
        const catalog = (SERVICE_CATALOGS as Record<string, { jobs: Record<string, { module: string }> }>)[g.service];
        expect(catalog).toBeDefined();
        for (const id of g.jobs) {
          const spec = catalog.jobs[id];
          if (!spec) throw new Error('job ' + id + ' of group ' + g.name + ' is not in the ' + g.service + ' catalog');
          expect(ownerOfModule(spec.module)).toBe(g.service);
        }
      }
      // and every catalog job is in a group of its own service
      for (const [service, c] of Object.entries(SERVICE_CATALOGS)) {
        for (const id of Object.keys(c.jobs)) {
          expect(JOB_GROUPS.some(g => g.service === service && g.jobs.includes(id as any))).toBe(true);
        }
      }
    });

    it('service and group ports are unique', () => {
      const ports = [...API_SERVICES.map(s => s.port), ...JOB_GROUPS.map(g => g.port), 3000];
      expect(new Set(ports).size).toBe(ports.length);
    });
  });

  describe('runtime: ownerOf routing table', () => {
    it('routes by longest matching prefix', () => {
      expect(ownerOf('/api/auth/login')?.name).toBe('identity');
      expect(ownerOf('/api/2fa/setup')?.name).toBe('identity');
      expect(ownerOf('/api/spend/summary?month=2026-01')?.name).toBe('spend');
      expect(ownerOf('/api/family')?.name).toBe('family');
      expect(ownerOf('/api/ancestral/search')?.name).toBe('family');
      expect(ownerOf('/api/plans/webhook/razorpay')?.name).toBe('commerce');
    });
    it('sends /api/admin/billing to commerce and /api/assets/land to accounts', () => {
      expect(ownerOf('/api/admin/billing/setup-razorpay-plans')?.name).toBe('commerce');
      expect(ownerOf('/api/assets/land/123')?.name).toBe('accounts');
    });
    it('returns null for unknown paths and look-alike prefixes', () => {
      expect(ownerOf('/api/nothing')).toBeNull();
      expect(ownerOf('/api/authx/login')).toBeNull();
      expect(ownerOf('/health')).toBeNull();
      expect(ownerOf('/')).toBeNull();
    });
  });
}
