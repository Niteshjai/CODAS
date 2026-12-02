import { describe, it, expect } from '../testFramework';
import { buildApiApp } from '../../src/runtime/httpApp';

export function registerHttpAppTests() {
  describe('runtime: buildApiApp serves only the selected services', () => {
    it('identity answers /api/auth and 404s /api/spend', async () => {
      const app = await buildApiApp({ services: ['identity'], logger: false });
      try {
        const auth = await app.inject({ method: 'GET', url: '/api/auth/me' });
        expect(auth.statusCode === 404).toBe(false);
        const spend = await app.inject({ method: 'GET', url: '/api/spend/summary' });
        expect(spend.statusCode).toBe(404);
        const live = await app.inject({ method: 'GET', url: '/api/health/live' });
        expect(live.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("'all' serves both, with the JSON error envelope for unauthenticated calls", async () => {
      const app = await buildApiApp({ services: 'all', logger: false });
      try {
        const spend = await app.inject({ method: 'GET', url: '/api/spend/summary' });
        expect(spend.statusCode === 404).toBe(false);
        const body = JSON.parse(spend.body);
        expect(body.success).toBe(false);
        const auth = await app.inject({ method: 'GET', url: '/api/auth/me' });
        expect(auth.statusCode === 404).toBe(false);
      } finally {
        await app.close();
      }
    });
  });
}
