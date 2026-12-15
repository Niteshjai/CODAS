import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { pool } from '../../src/db/connection';
import consentRoutes, { consentStatusFromNotification } from '../../src/routes/consent';

// POST /api/consent/callback against the payloads in Setu's AA notification docs
// (https://docs.setu.co/data/account-aggregator/api-integration/notifications): the consent status
// is in data.status, failures carry error.code with data null, and SESSION_STATUS_UPDATE (a data
// session's progress) also carries consentId but must never be read as a consent approval.

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
  }
  try { return await fn(); } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

export function registerSetuNotificationTests() {
  describe('Setu AA notifications (POST /api/consent/callback)', () => {
    let app: FastifyInstance;
    let userId: string;
    // Local dev without a webhook secret: the body is trusted (as for the mock approval)
    const dev = { NODE_ENV: 'development', SETU_WEBHOOK_SECRET: undefined };

    const consent = async (status: string) => {
      const consentId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status)
         VALUES ($1, $2, ARRAY['DEPOSIT']::fi_type[], 'Setu notification test', CURRENT_DATE - 365, CURRENT_DATE + 300, $3::consent_status)`,
        [userId, consentId, status]
      );
      return consentId;
    };
    const row = async (consentId: string) =>
      (await pool.query('SELECT status, revoked_at FROM consents WHERE consent_id = $1', [consentId])).rows[0];
    const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/consent/callback', payload: payload as any });
    // Only this consent's rows: earlier tests' approvals fetch in the background for the same user
    const snapshots = async (consentId: string) => Number((await pool.query(
      'SELECT COUNT(*) FROM asset_snapshots_aa WHERE consent_id = (SELECT id FROM consents WHERE consent_id = $1)', [consentId]
    )).rows[0].count);

    // Setu's documented payloads
    const consentUpdate = (consentId: string, status: string) => ({
      data: { status, detail: { accounts: [{ maskedAccNumber: 'XXXXXXXX6053', accType: 'CURRENT', fipId: 'setu-fip', fiType: 'DEPOSIT', linkRefNumber: crypto.randomUUID() }] } },
      timestamp: '2023-04-03T09:14:43.323Z', success: true, type: 'CONSENT_STATUS_UPDATE', error: null, consentId,
    });
    const consentError = (consentId: string, code: string, message: string) => ({
      success: false, error: { code, message }, data: null, consentId,
      notificationId: crypto.randomUUID(), timestamp: '2024-01-29T07:28:24.547Z', type: 'CONSENT_STATUS_UPDATE',
    });
    const sessionUpdate = (consentId: string) => ({
      data: { status: 'COMPLETED', fips: [{ accounts: [{ FIStatus: 'READY', description: 'fi status description not found from FIP', linkRefNumber: crypto.randomUUID() }], fipID: 'setu-fip' }], format: 'json' },
      timestamp: '2023-04-03T09:20:53.424Z', dataSessionId: crypto.randomUUID(), success: true, type: 'SESSION_STATUS_UPDATE', error: null, consentId,
    });

    beforeAll(async () => {
      userId = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, NULL) RETURNING id',
        [crypto.randomBytes(16).toString('hex')]
      )).rows[0].id;
      app = Fastify();
      await app.register(consentRoutes, { prefix: '/api/consent' });
      await app.ready();
    });

    afterAll(async () => {
      await app?.close();
      if (!userId) return;
      await new Promise((r) => setTimeout(r, 500));   // let a background fetch settle
      for (const t of ['user_alerts', 'nominee_status', 'insurance_policies', 'net_worth_history', 'asset_snapshots_aa', 'transactions', 'agent_runs', 'consents']) {
        await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => {});
      }
      await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    });

    it('reads the status from data.status, Setu error codes, or the mock approval\'s top level', () => {
      expect(consentStatusFromNotification(consentUpdate('c', 'ACTIVE'))).toBe('ACTIVE');
      expect(consentStatusFromNotification(consentError('c', 'UserRejected', 'reject_other'))).toBe('REJECTED');
      expect(consentStatusFromNotification(consentError('c', 'UserCancelled', 'cancel_will_share_later'))).toBe(undefined);
      expect(consentStatusFromNotification(consentError('c', 'FIPDenied', 'FIP_DENIED_CONSENT'))).toBe(undefined);
      expect(consentStatusFromNotification({ consentId: 'c', status: 'ACTIVE' })).toBe('ACTIVE');
      expect(consentStatusFromNotification({ consentId: 'c' })).toBe(undefined);
    });

    it('activates a consent from a CONSENT_STATUS_UPDATE with data.status ACTIVE', async () => {
      const id = await consent('PENDING');
      const res = await withEnv(dev, () => post(consentUpdate(id, 'ACTIVE')));
      expect(res.statusCode).toBe(200);
      expect((await row(id)).status).toBe('ACTIVE');
    });

    it('UserCancelled keeps the consent PENDING; UserRejected revokes it', async () => {
      const cancelled = await consent('PENDING');
      const r1 = await withEnv(dev, () => post(consentError(cancelled, 'UserCancelled', 'cancel_not_understand')));
      expect(r1.statusCode).toBe(200);
      expect((await row(cancelled)).status).toBe('PENDING');

      const rejected = await consent('PENDING');
      const r2 = await withEnv(dev, () => post(consentError(rejected, 'UserRejected', 'reject_not_want_to_share')));
      expect(r2.statusCode).toBe(200);
      const after = await row(rejected);
      expect(after.status).toBe('REVOKED');
      expect(after.revoked_at !== null).toBe(true);
    });

    it('maps REJECTED to REVOKED and PAUSED to PENDING; resuming reactivates', async () => {
      const rejected = await consent('PENDING');
      expect((await withEnv(dev, () => post(consentUpdate(rejected, 'REJECTED')))).statusCode).toBe(200);
      expect((await row(rejected)).status).toBe('REVOKED');

      const paused = await consent('ACTIVE');
      expect((await withEnv(dev, () => post(consentUpdate(paused, 'PAUSED')))).statusCode).toBe(200);
      expect((await row(paused)).status).toBe('PENDING');
      expect((await withEnv(dev, () => post(consentUpdate(paused, 'ACTIVE')))).statusCode).toBe(200);
      expect((await row(paused)).status).toBe('ACTIVE');
    });

    it('acknowledges SESSION_STATUS_UPDATE without touching the consent or starting a fetch', async () => {
      const id = await consent('ACTIVE');
      const before = await snapshots(id);
      const res = await withEnv(dev, () => post(sessionUpdate(id)));
      expect(res.statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 400));
      expect((await row(id)).status).toBe('ACTIVE');
      expect(await snapshots(id)).toBe(before);
    });

    it('in production, a session update is acknowledged without asking Setu; an unconfirmed consent update is refused', async () => {
      const id = await consent('PENDING');
      // Unreachable Setu: the status lookup fails fast without leaving the machine
      const prod = { NODE_ENV: 'production', SETU_WEBHOOK_SECRET: undefined, SETU_AA_BASE_URL: 'http://127.0.0.1:9' };
      const session = await withEnv(prod, () => post(sessionUpdate(id)));
      expect(session.statusCode).toBe(200);
      const update = await withEnv(prod, () => post(consentUpdate(id, 'ACTIVE')));
      expect(update.statusCode).toBe(401);
      expect((await row(id)).status).toBe('PENDING');
    });

    it('still accepts the local mock approval and refuses a body without any status', async () => {
      const id = await consent('PENDING');
      expect((await withEnv(dev, () => post({ consentId: id, status: 'ACTIVE' }))).statusCode).toBe(200);
      expect((await row(id)).status).toBe('ACTIVE');
      expect((await withEnv(dev, () => post({ consentId: id }))).statusCode).toBe(400);
    });
  });
}
