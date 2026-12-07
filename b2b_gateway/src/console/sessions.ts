import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type pg from 'pg'
import { keyedHash, decryptField } from '../crypto/fieldCrypto.js'
import { tenantPool } from '../db/tenantPool.js'
import { withTenant, tenantContext, type TenantContext } from '../tenancy/context.js'

// Console sessions. The browser holds an opaque random token in an httpOnly cookie; the database
// holds only its SHA-256. A session ends after 30 minutes without activity or 12 hours in all,
// when the member is disabled, or at sign-out. Sensitive actions also need a "step-up": the
// member re-enters an authenticator code, which counts for 5 minutes.
//
// CSRF: the cookie is SameSite=Strict, and every state-changing request must also carry
// X-CSRF-Token, an HMAC of the session id that only the console's own JavaScript can read
// (from the sign-in response or GET /console/session; cross-origin reads are blocked by CORS).

export const SESSION_COOKIE = 'am_console'
export const IDLE_MS = 30 * 60_000
export const ABSOLUTE_MS = 12 * 3_600_000
export const STEP_UP_MS = 5 * 60_000
const TOUCH_EVERY_MS = 60_000

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')
export const orgLevel = (orgId: string): TenantContext => tenantContext(orgId, 'sandbox')

export interface ConsoleSession {
  sessionId: string
  orgId: string
  memberId: string
  role: string
  permissions: string[]
  email: string
  stepUpAt: Date | null
  expiresAt: Date
  idleExpiresAt: Date
}

export function csrfTokenFor(sessionId: string): string {
  return keyedHash(sessionId, 'console-csrf')
}

export function csrfMatches(sessionId: string, presented: unknown): boolean {
  if (typeof presented !== 'string' || presented.length !== 64) return false
  return timingSafeEqual(Buffer.from(csrfTokenFor(sessionId)), Buffer.from(presented))
}

/** Inside the caller's tenant transaction. Returns the token (cookie value) once. */
export async function createSession(client: pg.PoolClient, orgId: string, memberId: string, sourceIp: string | null): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
  const token = `amc_${randomBytes(32).toString('base64url')}`
  const expiresAt = new Date(Date.now() + ABSOLUTE_MS)
  // Housekeeping: this member's finished sessions are of no further use
  await client.query(`DELETE FROM b2b.console_sessions WHERE member_id = $1 AND (expires_at < NOW() OR revoked_at < NOW() - interval '1 day')`, [memberId])
  const id = (await client.query(
    `INSERT INTO b2b.console_sessions (org_id, member_id, token_hash, expires_at, source_ip) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [orgId, memberId, hashToken(token), expiresAt, sourceIp?.slice(0, 64) ?? null])).rows[0].id as string
  return { token, sessionId: id, expiresAt }
}

export async function revokeMemberSessions(client: pg.PoolClient, memberId: string, exceptSessionId?: string): Promise<number> {
  const r = await client.query(
    `UPDATE b2b.console_sessions SET revoked_at = NOW() WHERE member_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2)`,
    [memberId, exceptSessionId ?? null])
  return r.rowCount ?? 0
}

/** Resolve a cookie token to a live session, or null. Touches last_seen_at at most once a minute. */
export async function resolveSession(token: string | undefined): Promise<ConsoleSession | null> {
  if (!token || !/^amc_[A-Za-z0-9_-]{43}$/.test(token)) return null
  const found = (await tenantPool().query(`SELECT org_id, session_id FROM b2b.resolve_console_session($1)`, [hashToken(token)])).rows[0]
  if (!found) return null
  return withTenant(orgLevel(found.org_id), async client => {
    const r = (await client.query(`
      SELECT s.id, s.org_id, s.member_id, s.last_seen_at, s.expires_at, s.step_up_at,
             m.role, m.status, m.email_enc, r.permissions
        FROM b2b.console_sessions s
        JOIN b2b.org_members m ON m.id = s.member_id
        JOIN b2b.org_roles r ON r.role = m.role
       WHERE s.id = $1 AND s.revoked_at IS NULL`, [found.session_id])).rows[0]
    if (!r) return null
    const now = Date.now()
    const lastSeen = new Date(r.last_seen_at).getTime()
    if (r.status !== 'active' || now - lastSeen > IDLE_MS || new Date(r.expires_at).getTime() <= now) {
      await client.query(`UPDATE b2b.console_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, [r.id])
      return null
    }
    let seen = lastSeen
    if (now - lastSeen > TOUCH_EVERY_MS) {
      await client.query(`UPDATE b2b.console_sessions SET last_seen_at = NOW() WHERE id = $1`, [r.id])
      seen = now
    }
    return {
      sessionId: r.id, orgId: r.org_id, memberId: r.member_id, role: r.role, permissions: r.permissions,
      email: decryptField(r.email_enc, `org_members.email:${r.org_id}`),
      stepUpAt: r.step_up_at ? new Date(r.step_up_at) : null, expiresAt: new Date(r.expires_at),
      idleExpiresAt: new Date(Math.min(seen + IDLE_MS, new Date(r.expires_at).getTime())),
    }
  })
}

export function stepUpValid(s: ConsoleSession, now = Date.now()): boolean {
  return !!s.stepUpAt && now - s.stepUpAt.getTime() < STEP_UP_MS
}
