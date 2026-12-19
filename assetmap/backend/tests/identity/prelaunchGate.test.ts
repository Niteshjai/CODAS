import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { env } from '../../src/config/env';
import { buildApiApp } from '../../src/runtime/httpApp';
import { PRELAUNCH_COOKIE, isOpenPath } from '../../src/platform/prelaunchGate';

// Pre-launch lock (platform/prelaunchGate.ts, routes/prelaunch.ts): with PRELAUNCH_ACCESS_KEY set,
// only a browser holding the unlock cookie reaches the API, even in MOCK_MODE (whose auth injects a
// mock user without any login); health, the waitlist, the unlock routes and payment/consent webhooks
// stay open. Without the key nothing changes.

const KEY = 'test-prelaunch-key-0123456789';

export function registerPrelaunchGateTests() {
  describe('pre-launch lock', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const mockMode = process.env.MOCK_MODE;
    const previousKey = env.PRELAUNCH_ACCESS_KEY;
    const setKey = (k: string | undefined) => { (env as { PRELAUNCH_ACCESS_KEY?: string }).PRELAUNCH_ACCESS_KEY = k; };
    const me = (cookies?: Record<string, string>) => app.inject({ method: 'GET', url: '/api/auth/me', cookies });
    const status = async (cookies?: Record<string, string>) =>
      (await app.inject({ method: 'GET', url: '/api/prelaunch/status', cookies })).json().data;
    const unlock = (key: string) => app.inject({ method: 'POST', url: '/api/prelaunch/unlock', payload: { key } });
    let granted = '';

    beforeAll(async () => {
      process.env.MOCK_MODE = 'true';
      setKey(undefined);
      app = await buildApiApp({ services: ['identity', 'commerce', 'accounts'], logger: false });
    });

    afterAll(async () => {
      setKey(previousKey);
      await app.close();
      if (mockMode === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = mockMode;
    });

    it('changes nothing while no key is set', async () => {
      expect(await status()).toEqual({ locked: false, unlocked: true });
      expect((await me()).statusCode).toBe(200);
    });

    it('refuses the API, mock user included, once a key is set', async () => {
      setKey(KEY);
      expect(await status()).toEqual({ locked: true, unlocked: false });
      const res = await me();
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ success: false, error: { code: 'AUTH_009', message: 'Codas is not open yet.' } });
      const send = await app.inject({ method: 'POST', url: '/api/auth/phone/initiate', payload: { phone: '9800000123' } });
      expect(send.statusCode).toBe(403);
    });

    it('keeps health, the waitlist, CORS preflights and the payment/consent webhooks reachable', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/health/live' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/waitlist', payload: { contact: 'x' } })).statusCode).toBe(400);
      const preflight = await app.inject({ method: 'OPTIONS', url: '/api/auth/me', headers: { origin: env.FRONTEND_URL, 'access-control-request-method': 'GET' } });
      expect(preflight.statusCode === 403).toBe(false);
      for (const url of ['/api/plans/webhook/razorpay', '/api/consent/callback']) {
        expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode === 403).toBe(false);
      }
      expect(isOpenPath('/internal/identity/users/x')).toBe(true);
      expect(isOpenPath('/api/waitlist?x=1')).toBe(true);
      expect(isOpenPath('/api/prelaunchx')).toBe(false);
      expect(isOpenPath('/api/consent/callbackx')).toBe(false);
    });

    it('rejects a wrong key without setting a cookie', async () => {
      const res = await unlock('not-the-key-0000000000');
      expect(res.statusCode).toBe(403);
      expect(res.cookies.some((c) => c.name === PRELAUNCH_COOKIE)).toBe(false);
    });

    it('unlocks the browser that sends the right key, and only with the signed cookie', async () => {
      const res = await unlock(KEY);
      expect(res.statusCode).toBe(200);
      const cookie = res.cookies.find((c) => c.name === PRELAUNCH_COOKIE)!;
      expect(cookie.httpOnly).toBe(true);
      expect(cookie.value.includes(KEY)).toBe(false);
      granted = cookie.value;
      expect(await status({ [PRELAUNCH_COOKIE]: granted })).toEqual({ locked: true, unlocked: true });
      expect((await me({ [PRELAUNCH_COOKIE]: granted })).statusCode).toBe(200);
      // the value without its signature, or someone else's guess, does not pass
      expect((await me({ [PRELAUNCH_COOKIE]: granted.split('.')[0] })).statusCode).toBe(403);
      expect((await me({ [PRELAUNCH_COOKIE]: 'anything' })).statusCode).toBe(403);
    });

    it('locks every browser out again when the key changes, and /lock clears the cookie', async () => {
      setKey(`${KEY}-rotated`);
      expect((await me({ [PRELAUNCH_COOKIE]: granted })).statusCode).toBe(403);
      setKey(KEY);
      expect((await me({ [PRELAUNCH_COOKIE]: granted })).statusCode).toBe(200);
      const res = await app.inject({ method: 'POST', url: '/api/prelaunch/lock', cookies: { [PRELAUNCH_COOKIE]: granted } });
      const cleared = res.cookies.find((c) => c.name === PRELAUNCH_COOKIE)!;
      expect(cleared.value).toBe('');
    });

    it('limits guessing to 5 tries per 15 minutes', async () => {
      let last = 0;
      for (let i = 0; i < 6; i++) last = (await unlock(`guess-${i}-000000000000`)).statusCode;
      expect(last).toBe(429);
    });
  });
}
