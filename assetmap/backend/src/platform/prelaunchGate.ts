// Pre-launch lock. While PRELAUNCH_ACCESS_KEY is set, the API answers only browsers that unlocked
// with that key (POST /api/prelaunch/unlock, routes/prelaunch.ts), so nobody else can sign in or
// reach any account data, MOCK_MODE's mock user included. Everyone else gets 403 PRELAUNCH_LOCKED
// and the site sends them to the waitlist. Unset the variable to open the service.
//
// The cookie holds an HMAC of the key, signed with COOKIE_SECRET: changing the key locks every
// browser out again. The key itself is never stored, logged or returned.
import crypto from 'crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env';
import { ERROR_CODES, errorResponse } from '../utils/constants';

export const PRELAUNCH_COOKIE = 'prelaunch_access';
export const PRELAUNCH_COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

/**
 * Reachable while locked: health checks, the waitlist, the unlock routes themselves, and webhooks
 * that third parties call without a browser (Razorpay payments, Setu consent notifications).
 */
const OPEN_PATHS = new Set([
  '/api/health',
  '/api/health/live',
  '/api/waitlist',
  '/api/plans/webhook/razorpay',
  '/api/consent/callback',
]);
const OPEN_PREFIXES = ['/api/prelaunch/'];

export function prelaunchKey(): string | undefined {
  const key = env.PRELAUNCH_ACCESS_KEY;
  return key ? key : undefined;
}

export function isPrelaunchLocked(): boolean {
  return prelaunchKey() !== undefined;
}

function cookieValue(key: string): string {
  return crypto.createHmac('sha256', key).update('codas-prelaunch-v1').digest('hex');
}

function sameSecret(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** True when `candidate` is the current access key (constant time). */
export function isAccessKey(candidate: string): boolean {
  const key = prelaunchKey();
  return key !== undefined && sameSecret(candidate, key);
}

/** True when this request's browser has unlocked with the current key. */
export function hasPrelaunchAccess(request: FastifyRequest): boolean {
  const key = prelaunchKey();
  if (!key) return true;
  const raw = request.cookies?.[PRELAUNCH_COOKIE];
  if (!raw) return false;
  const unsigned = request.unsignCookie(raw);
  return unsigned.valid && unsigned.value !== null && sameSecret(unsigned.value, cookieValue(key));
}

const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  // Lax, not Strict: the cookie must also travel on top-level redirects back from DigiLocker
  sameSite: 'lax' as const,
  path: '/',
  signed: true,
});

export function grantPrelaunchAccess(reply: FastifyReply): void {
  const key = prelaunchKey();
  if (!key) return;
  reply.setCookie(PRELAUNCH_COOKIE, cookieValue(key), { ...cookieOptions(), maxAge: PRELAUNCH_COOKIE_MAX_AGE });
}

export function revokePrelaunchAccess(reply: FastifyReply): void {
  reply.clearCookie(PRELAUNCH_COOKIE, cookieOptions());
}

export function isOpenPath(url: string): boolean {
  const path = url.split('?')[0];
  if (!path.startsWith('/api/')) return true; // /internal/* (service tokens) and anything outside the API
  return OPEN_PATHS.has(path) || OPEN_PREFIXES.some((p) => path.startsWith(p));
}

/** Adds the lock as an onRequest hook. Register after @fastify/cookie (it parses the cookie). */
export function registerPrelaunchGate(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!isPrelaunchLocked() || request.method === 'OPTIONS' || isOpenPath(request.url)) return;
    if (hasPrelaunchAccess(request)) return;
    return reply.status(403).send(errorResponse(ERROR_CODES.PRELAUNCH_LOCKED, 'Codas is not open yet.'));
  });
}
