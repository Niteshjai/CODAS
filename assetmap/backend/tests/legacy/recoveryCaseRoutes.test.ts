import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { buildApiApp } from '../../src/runtime/httpApp';

// GET /api/recovery/cases/:id and /:id/form answer 404 NOT_FOUND for a case that doesn't exist
// (the form route used to answer 500) and 400 for an id that isn't a UUID (it used to reach
// Postgres as a bad uuid cast), and POST /cases answers 400, not 500, when a type-specific field
// is missing. Runs in MOCK_MODE, where auth and step-up let the mock user in
// and cases live in memory.

const MISSING = '3f1c2b9e-7a4d-4c1e-9b2a-1d2e3f4a5b6c';

export function registerRecoveryCaseRouteTests() {
  describe('recovery case routes: missing and malformed case ids', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const mockMode = process.env.MOCK_MODE;

    beforeAll(async () => {
      process.env.MOCK_MODE = 'true';
      app = await buildApiApp({ services: ['legacy'], logger: false });
    });

    afterAll(async () => {
      await app.close();
      if (mockMode === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = mockMode;
    });

    for (const path of ['', '/form']) {
      it(`GET /cases/:id${path} answers 404 NOT_FOUND for a case that doesn't exist`, async () => {
        const res = await app.inject({ method: 'GET', url: `/api/recovery/cases/${MISSING}${path}` });
        expect(res.statusCode).toBe(404);
        const body = res.json();
        expect(body.success).toBe(false);
        expect(body.error.code).toBe('GENERAL_003');
      });

      it(`GET /cases/:id${path} answers 400 for an id that isn't a UUID`, async () => {
        const res = await app.inject({ method: 'GET', url: `/api/recovery/cases/not-a-case${path}` });
        expect(res.statusCode).toBe(400);
        expect(res.json().success).toBe(false);
      });
    }

    it('POST /cases/:id/accept-fee answers 400 for an id that isn\'t a UUID', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/recovery/cases/not-a-case/accept-fee' });
      expect(res.statusCode).toBe(400);
    });

    it('POST /cases answers 400 with the missing field when the recovery type needs more details', async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/recovery/cases',
        payload: { recoveryType: 'mutual_fund', assetDescription: 'Unclaimed fund units', institutionName: 'Test AMC', estimatedValuePaise: 1_000_000 },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('GENERAL_001');
      expect(res.json().error.message).toContain('Folio number is required');
    });

    it('a case the user opened still loads, with its form', async () => {
      const created = await app.inject({
        method: 'POST', url: '/api/recovery/cases',
        payload: { recoveryType: 'mutual_fund', assetDescription: 'Unclaimed fund units', institutionName: 'Test AMC', folioNumber: 'F-1', estimatedValuePaise: 1_000_000 },
      });
      expect(created.statusCode).toBe(200);
      const id = created.json().data.caseId ?? created.json().data.id;
      expect(typeof id).toBe('string');

      const detail = await app.inject({ method: 'GET', url: `/api/recovery/cases/${id}` });
      expect(detail.statusCode).toBe(200);
      const form = await app.inject({ method: 'GET', url: `/api/recovery/cases/${id}/form` });
      expect(form.statusCode).toBe(200);
      expect(form.json().success).toBe(true);
    });
  });
}
