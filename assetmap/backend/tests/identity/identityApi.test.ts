import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import Fastify from 'fastify';
import { pool, redis, useMemoryStore } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { signServiceToken } from '../../src/platform/serviceToken';
import { serviceClient, ServiceCallError } from '../../src/platform/serviceClient';
import { encryptPII, decryptPII } from '../../src/utils/encryption';
import {
  getUserContact, getUserContacts, getUserIdentifiers, mergeUserContacts, getTwoFactorStatus, getTwoFactorEvents,
} from '../../src/platform/identityClient';
import { getUserPlan, getUserPlanOrFree } from '../../src/platform/commerceClient';
import { getNotificationPrefs, updateNotificationPrefs } from '../../src/platform/accountsClient';
import { requireStepUp } from '../../src/platform/stepUp';
import { publishEvent, startOutboxRelay, subscribe } from '../../src/platform/events';
import { subscriptionTierSubscription } from '../../src/identity/subscriptionTier';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const redisUp = () => !useMemoryStore() && redis.status === 'ready';
const RUN = `t${process.pid}${crypto.randomBytes(3).toString('hex')}`;
const token = (from: string, to: string) => signServiceToken({ from, to });

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(25);
  }
  return false;
}

async function rejects(p: Promise<unknown>): Promise<ServiceCallError> {
  try { await p; } catch (e) { return e as ServiceCallError; }
  throw new Error('expected the call to reject');
}

async function makeUser(name: string, extra: { email?: string; fcm?: string; pan?: string } = {}): Promise<string> {
  const r = await pool.query(
    `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted, email_encrypted, pan_encrypted, fcm_token)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [crypto.randomBytes(16).toString('hex'), encryptPII(name), encryptPII('+919800000001'),
      extra.email ? encryptPII(extra.email) : null, extra.pan ? encryptPII(extra.pan) : null, extra.fcm ?? null],
  );
  return r.rows[0].id;
}

export function registerIdentityApiTests() {
  describe('identity: internal API (/internal/identity/*)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let uid: string;
    let uid2: string;
    const missing = '11111111-2222-4333-8444-555555555555';

    beforeAll(async () => {
      app = await buildApiApp({ services: ['identity'], logger: false });
      uid = await makeUser('Contact One', { email: 'one@example.com', fcm: 'fcm-token-1', pan: 'ABCDE1234F' });
      uid2 = await makeUser('Contact Two');
    });
    afterAll(async () => {
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[uid, uid2]]);
      await app.close();
    });

    const get = (url: string, from = 'accounts', headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url, headers: { 'x-service-token': token(from, 'identity'), ...headers } });

    it('refuses calls without a valid service token (401 envelope)', async () => {
      const none = await app.inject({ method: 'GET', url: `/internal/identity/users/${uid}/contact` });
      expect(none.statusCode).toBe(401);
      expect(JSON.parse(none.body).success).toBe(false);
      const wrongAudience = await app.inject({
        method: 'GET', url: `/internal/identity/users/${uid}/contact`, headers: { 'x-service-token': token('accounts', 'legacy') },
      });
      expect(wrongAudience.statusCode).toBe(401);
    });

    it('contact returns the stored (encrypted) columns, never cleartext', async () => {
      const res = await get(`/internal/identity/users/${uid}/contact`);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      const c = body.data;
      expect(c.id).toBe(uid);
      expect(decryptPII(c.nameEnc)).toBe('Contact One');
      expect(decryptPII(c.emailEnc)).toBe('one@example.com');
      expect(c.fcmToken).toBe('fcm-token-1');
      expect(res.body).not.toContain('Contact One');
      expect(res.body).not.toContain('one@example.com');
      expect(res.body).not.toContain('ABCDE1234F');
    });

    it('contact: 404 envelope for an unknown user, 400 for a malformed id', async () => {
      const nf = await get(`/internal/identity/users/${missing}/contact`);
      expect(nf.statusCode).toBe(404);
      expect(JSON.parse(nf.body).error.code).toBe('GENERAL_003');
      expect((await get('/internal/identity/users/not-a-uuid/contact')).statusCode).toBe(400);
    });

    it('batch contacts omit missing users and validate the id list', async () => {
      const post = (body: unknown) => app.inject({
        method: 'POST', url: '/internal/identity/users/contacts', payload: body as any,
        headers: { 'x-service-token': token('family', 'identity') },
      });
      const ok = await post({ ids: [uid, uid2, missing, uid] });
      expect(ok.statusCode).toBe(200);
      const users = JSON.parse(ok.body).data.users as Array<{ id: string }>;
      expect(users.map(u => u.id).sort()).toEqual([uid, uid2].sort());
      expect((await post({ ids: [] })).statusCode).toBe(400);
      expect((await post({ ids: Array.from({ length: 501 }, () => missing) })).statusCode).toBe(400);
      expect((await post({ ids: ['nope'] })).statusCode).toBe(400);
    });

    it('identifiers: only allowlisted callers (legacy); others get 403', async () => {
      const ok = await get(`/internal/identity/users/${uid}/identifiers`, 'legacy');
      expect(ok.statusCode).toBe(200);
      const d = JSON.parse(ok.body).data;
      expect(decryptPII(d.panEnc)).toBe('ABCDE1234F');
      expect(typeof d.aadhaarHash).toBe('string');
      for (const from of ['accounts', 'family', 'spend', 'commerce', 'all']) {
        const denied = await get(`/internal/identity/users/${uid}/identifiers`, from);
        expect(denied.statusCode).toBe(403);
        expect(denied.body).not.toContain(d.aadhaarHash);
      }
      expect((await get(`/internal/identity/users/${missing}/identifiers`, 'legacy')).statusCode).toBe(404);
    });
  });

  describe('platform: identityClient / commerceClient / accountsClient (in-process)', () => {
    let uid: string;
    let uid2: string;
    const missing = '11111111-2222-4333-8444-555555555556';

    beforeAll(async () => {
      uid = await makeUser('Client One', { pan: 'PQRSX9876L' });
      uid2 = await makeUser('Client Two', { email: 'two@example.com' });
    });
    afterAll(async () => {
      await pool.query('DELETE FROM alert_preferences WHERE user_id = ANY($1)', [[uid, uid2]]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[uid, uid2]]);
    });

    it('getUserContact returns typed data and null for a missing user', async () => {
      const c = await getUserContact(uid, { as: 'family' });
      expect(c?.id).toBe(uid);
      expect(decryptPII(c!.nameEnc!)).toBe('Client One');
      expect(await getUserContact(missing, { as: 'family' })).toBe(null);
    });

    it('getUserContacts batches (dedupes, drops null ids) and omits missing users', async () => {
      const m = await getUserContacts([uid, uid2, uid, missing, null, undefined], { as: 'accounts' });
      expect([...m.keys()].sort()).toEqual([uid, uid2].sort());
      expect((await getUserContacts([], { as: 'accounts' })).size).toBe(0);
    });

    it('getUserIdentifiers: legacy reads, others are refused with 403', async () => {
      const ids = await getUserIdentifiers(uid, { as: 'legacy' });
      expect(decryptPII(ids!.panEnc!)).toBe('PQRSX9876L');
      const err = await rejects(getUserIdentifiers(uid, { as: 'family' }));
      expect(err instanceof ServiceCallError).toBe(true);
      expect(err.status).toBe(403);
      expect(await getUserIdentifiers(missing, { as: 'legacy' })).toBe(null);
    });

    it('mergeUserContacts fills fields like a LEFT JOIN: null for no id or a deleted user', async () => {
      const rows: any[] = [{ user_id: uid }, { user_id: null }, { user_id: missing }];
      await mergeUserContacts(rows, 'user_id', 'family', { user_name_enc: 'nameEnc', mobile_encrypted: 'mobileEnc' });
      expect(decryptPII(rows[0].user_name_enc)).toBe('Client One');
      expect(rows[1].user_name_enc).toBe(null);
      expect(rows[2].mobile_encrypted).toBe(null);
    });

    it('two-factor status and events', async () => {
      expect(await getTwoFactorStatus(uid, { as: 'accounts' })).toBe(null);
      await pool.query('INSERT INTO user_two_factor (user_id, is_enabled) VALUES ($1, true)', [uid]);
      expect((await getTwoFactorStatus(uid, { as: 'accounts' }))?.isEnabled).toBe(true);
      await pool.query(`INSERT INTO two_factor_audit_log (user_id, event, method) VALUES ($1, '2fa_enabled', 'totp'), ($1, 'other_event', null)`, [uid]);
      const ev = await getTwoFactorEvents(uid, ['2fa_enabled'], { as: 'accounts' });
      expect(ev.length).toBe(1);
      expect(ev[0].event).toBe('2fa_enabled');
      expect(ev[0].method).toBe('totp');
      await pool.query('DELETE FROM two_factor_audit_log WHERE user_id = $1', [uid]);
    });

    it('commerce plan route: free by default, feature checks, unknown feature is a 400', async () => {
      const plan = await getUserPlan(uid2, { as: 'identity', features: ['sms_alerts', 'push_alerts'] });
      expect(plan.planId).toBe('free');
      expect(plan.features['sms_alerts'].allowed).toBe(false);
      expect(plan.features['sms_alerts'].requiredPlan).toBeTruthy();
      const err = await rejects(getUserPlan(uid2, { as: 'identity', features: ['not_a_feature'] }));
      expect(err.status).toBe(400);
    });

    it('commerce plan route reflects an active subscription', async () => {
      await pool.query(
        `INSERT INTO user_subscriptions (user_id, plan_id, status, billing_cycle, current_period_end, price_paise)
         VALUES ($1, 'pro', 'active', 'monthly', NOW() + INTERVAL '1 month', 29900)`, [uid2]);
      try {
        const plan = await getUserPlan(uid2, { as: 'identity', features: ['sms_alerts'] });
        expect(plan.planId).toBe('pro');
        expect(plan.features['sms_alerts'].allowed).toBe(true);
      } finally {
        await pool.query('DELETE FROM user_subscriptions WHERE user_id = $1', [uid2]);
      }
    });

    it('getUserPlanOrFree falls back to the free plan when commerce is unreachable', async () => {
      const original = serviceClient.call;
      (serviceClient as any).call = async () => { throw new ServiceCallError('commerce', 503, 'GENERAL_004', 'down'); };
      try {
        const plan = await getUserPlanOrFree(uid, { as: 'identity', features: ['sms_alerts'] });
        expect(plan.planId).toBe('free');
        expect(plan.features['sms_alerts'].allowed).toBe(false);
      } finally { (serviceClient as any).call = original; }
    });

    it('the dev-plan route is refused unless dev login is enabled', async () => {
      const saved = { ...process.env };
      delete process.env.ENABLE_DEV_LOGIN;
      try {
        const { grantDevPlan } = await import('../../src/platform/commerceClient');
        const err = await rejects(grantDevPlan(uid, 'pro', { as: 'identity' }));
        expect(err.status).toBe(403);
      } finally { Object.assign(process.env, saved); }
    });

    it('accounts preferences route applies changes and keeps 400/402 status and code of a failed check', async () => {
      const base = await getNotificationPrefs(uid, { as: 'identity' });
      expect(base.email).toBe(false);
      const e1 = await rejects(updateNotificationPrefs(uid, { email: true }, { as: 'identity' }));
      expect(e1.status).toBe(400);
      expect(e1.code).toBe('EMAIL_REQUIRED');
      const e2 = await rejects(updateNotificationPrefs(uid, { sms: true }, { as: 'identity' }));
      expect(e2.status).toBe(402);
      expect(e2.code).toBe('UPGRADE_REQUIRED');
      const ok = await updateNotificationPrefs(uid2, { email: true, landChange: false }, { as: 'identity' });
      expect(ok.email).toBe(true);
      expect(ok.landChange).toBe(false);
    });
  });

  describe('identity: commerce.subscription_changed -> users.subscription_tier (event bus end to end)', () => {
    it('publish -> relay -> identity consumer updates the tier, once', async () => {
      if (!redisUp()) return;
      const uid = await makeUser('Tier User');
      const stopRelay = startOutboxRelay(pool, ['commerce'], { intervalMs: 30, name: `${RUN}-tier` });
      const stop = await subscribe(pool, {
        ...subscriptionTierSubscription, consumer: `${RUN}_tier`, blockMs: 100,
      });
      try {
        const c = await pool.connect();
        let eventId: string;
        try {
          await c.query('BEGIN');
          eventId = await publishEvent(c, 'commerce', {
            type: 'commerce.subscription_changed', aggregateId: uid, payload: { userId: uid, tier: 'premium' },
          });
          await c.query('COMMIT');
        } finally { c.release(); }
        const tier = async () => (await pool.query('SELECT subscription_tier FROM users WHERE id = $1', [uid])).rows[0]?.subscription_tier;
        expect(await waitFor(async () => (await tier()) === 'premium')).toBe(true);
        // a malformed payload is ignored rather than failing the consumer
        await pool.query('UPDATE users SET subscription_tier = $2 WHERE id = $1', [uid, 'free']);
        const c2 = await pool.connect();
        try {
          await c2.query('BEGIN');
          await publishEvent(c2, 'commerce', { type: 'commerce.subscription_changed', payload: { userId: uid, tier: 'gold' } });
          await c2.query('COMMIT');
        } finally { c2.release(); }
        await sleep(400);
        expect(await tier()).toBe('free');
        void eventId;
      } finally {
        await stop();
        await stopRelay();
        await pool.query(`DELETE FROM identity.inbox_events WHERE consumer = $1`, [`${RUN}_tier`]);
        await pool.query(`DELETE FROM commerce.outbox_events WHERE payload->>'userId' = $1`, [uid]);
        await pool.query('DELETE FROM users WHERE id = $1', [uid]);
      }
    });

    it('commerce events reject personal data in the payload', async () => {
      const c = { query: async () => { throw new Error('must not be called'); } };
      let msg = '';
      try { await publishEvent(c as any, 'commerce', { type: 'commerce.subscription_changed', payload: { email: 'a@b.c' } }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain('not allowed');
    });
  });

  describe('platform: requireStepUp preHandler (step-up 2FA through identity)', () => {
    let uid: string;

    beforeAll(async () => { uid = await makeUser('StepUp User'); });
    afterAll(async () => {
      await pool.query('DELETE FROM user_two_factor WHERE user_id = $1', [uid]);
      await pool.query('DELETE FROM users WHERE id = $1', [uid]);
    });

    async function run(user: { id: string; twoFactorVerified?: boolean } | null, headers: Record<string, string> = {}) {
      const a = Fastify({ logger: false });
      a.get('/x', {
        preHandler: [async (req) => { if (user) (req as any).user = user; }, requireStepUp({ as: 'legacy' })],
      }, async () => ({ success: true }));
      try {
        const res = await a.inject({ method: 'GET', url: '/x', headers });
        return { status: res.statusCode, body: JSON.parse(res.body) };
      } finally { await a.close(); }
    }

    it('401 UNAUTHENTICATED without a user', async () => {
      const r = await run(null);
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('passes when the user has no two-factor', async () => {
      expect((await run({ id: uid })).status).toBe(200);
    });

    it('403 TWO_FACTOR_REQUIRED (with redirectTo) when 2FA is on and not completed; passes when the JWT is 2FA-verified', async () => {
      await pool.query('INSERT INTO user_two_factor (user_id, is_enabled) VALUES ($1, true) ON CONFLICT (user_id) DO UPDATE SET is_enabled = true', [uid]);
      const denied = await run({ id: uid, twoFactorVerified: false });
      expect(denied.status).toBe(403);
      expect(denied.body.error).toEqual({
        code: 'TWO_FACTOR_REQUIRED', message: 'This action requires 2FA verification.', redirectTo: '/auth/2fa-challenge',
      });
      expect((await run({ id: uid, twoFactorVerified: true })).status).toBe(200);
      // an unknown device token does not help
      expect((await run({ id: uid }, { 'x-device-token': 'unknown-token' })).status).toBe(403);
    });

    it('a trusted device token passes', async () => {
      const deviceToken = crypto.randomBytes(16).toString('hex');
      const hash = crypto.createHash('sha256').update(deviceToken).digest('hex');
      await pool.query(
        `INSERT INTO trusted_devices (user_id, device_token_hash, is_active, expires_at) VALUES ($1, $2, true, NOW() + INTERVAL '1 day')`,
        [uid, hash]);
      try {
        expect((await run({ id: uid }, { 'x-device-token': deviceToken })).status).toBe(200);
      } finally { await pool.query('DELETE FROM trusted_devices WHERE user_id = $1', [uid]); }
    });

    it('fails closed (503) when identity is unreachable, never letting the request through', async () => {
      await pool.query('UPDATE user_two_factor SET is_enabled = false WHERE user_id = $1', [uid]);
      const original = serviceClient.call;
      (serviceClient as any).call = async () => { throw new ServiceCallError('identity', 503, 'GENERAL_004', 'down'); };
      try {
        const r = await run({ id: uid, twoFactorVerified: true });
        expect(r.status).toBe(503);
        expect(r.body.success).toBe(false);
      } finally { (serviceClient as any).call = original; }
    });
  });
}
