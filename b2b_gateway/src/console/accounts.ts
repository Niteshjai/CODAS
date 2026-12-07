import { randomBytes } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { decryptField, encryptField, keyedHash } from '../crypto/fieldCrypto.js'
import { b2bConfig } from '../config/b2bConfig.js'
import { tenantPool } from '../db/tenantPool.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { withTenant } from '../tenancy/context.js'
import { assertPasswordPolicy, burnPasswordCheck, hashPassword, verifyPassword } from './passwords.js'
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp.js'
import { createSession, hashToken, orgLevel, revokeMemberSessions, type ConsoleSession } from './sessions.js'
import { mailer } from './mailer.js'

// Console accounts: invitations (enrolment links), sign-in, step-up, password and recovery codes.
//
// Credentials belong to a membership (one organisation), so they are org-scoped like all b2b data.
// Every member signs in with email + password + an authenticator code (or a one-time recovery
// code); there is no password-only sign-in. Accepting an invitation sets both, which also makes
// an invitation the way to reset a member who lost their authenticator.

export const INVITE_TTL_MS = 72 * 3_600_000
export const MAX_FAILED_LOGINS = 5
export const LOCK_MS = 15 * 60_000
export const RECOVERY_CODE_COUNT = 10
const LOGIN_WINDOW_S = 15 * 60
const LOGIN_LIMIT_PER_IP = 30
const LOGIN_LIMIT_PER_EMAIL = 10

const emailAad = (orgId: string) => `org_members.email:${orgId}`
export const totpAad = (orgId: string, memberId: string) => `org_members.totp:${orgId}:${memberId}`
export const inviteTotpAad = (orgId: string, inviteId: string) => `member_invites.totp:${orgId}:${inviteId}`
const recoveryHash = (memberId: string, code: string) => keyedHash(code.toLowerCase().replace(/[^a-z0-9]/g, ''), `console-recovery:${memberId}`)

export interface RequestMeta { requestId?: string; sourceIp?: string | null }

const invalidInvite = () => new ApiError(410, 'INVITE_INVALID', 'This invitation link is invalid, already used or expired. Ask an administrator for a new one.')
const badCredentials = () => new ApiError(401, 'INVALID_CREDENTIALS', 'The email, password or code is incorrect')

function generateRecoveryCodes(): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const bytes = randomBytes(10)
    const s = [...bytes].map(b => alphabet[b % alphabet.length]).join('')
    return `${s.slice(0, 5)}-${s.slice(5)}`
  })
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@')
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(1, Math.min(local.length - 1, 6)))}@${domain}`
}

// ── Invitations

/**
 * Issue an enrolment link for a member (inside the caller's transaction). Any earlier unused link
 * for the member stops working. Issuing one to an active member resets their sign-in once accepted.
 */
export async function issueInvite(client: pg.PoolClient, orgId: string, memberId: string, issuedBy: string | null, meta: RequestMeta & { actorType: 'member' | 'platform_operator'; actorId: string }): Promise<{ inviteId: string; token: string; url: string; expiresAt: string }> {
  const member = (await client.query(`SELECT id, status, password_hash IS NOT NULL AS enrolled FROM b2b.org_members WHERE id = $1 FOR UPDATE`, [memberId])).rows[0]
  if (!member) throw new ApiError(404, 'NOT_FOUND', 'Member not found')
  if (member.status === 'disabled') throw new ApiError(409, 'MEMBER_DISABLED', 'Re-enable this member before sending an invitation')
  await client.query(`UPDATE b2b.member_invites SET revoked_at = NOW() WHERE member_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`, [memberId])
  const token = `ami_${randomBytes(32).toString('base64url')}`
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS)
  const inviteId = (await client.query(
    `INSERT INTO b2b.member_invites (org_id, member_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [orgId, memberId, hashToken(token), issuedBy, expiresAt])).rows[0].id as string
  await appendAuditEvent(client, orgId, {
    action: 'member.invite_issued', actorType: meta.actorType, actorId: meta.actorId, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
    resourceType: 'org_member', resourceId: memberId, metadata: { inviteId, resetsSignIn: member.enrolled, expiresAt: expiresAt.toISOString() },
  })
  // The token travels in the URL fragment, which browsers never send to a server or a Referer
  return { inviteId, token, url: `${b2bConfig().console.baseUrl}/console/accept-invite#${token}`, expiresAt: expiresAt.toISOString() }
}

/** Email an invitation (after the commit). Delivery problems never fail the request. */
export async function sendInviteEmail(orgId: string, memberId: string, url: string, log?: { warn: (o: object, m: string) => void }): Promise<boolean> {
  try {
    const info = await withTenant(orgLevel(orgId), async c => (await c.query(`
      SELECT m.email_enc, m.role, COALESCE(o.display_name, o.legal_name) AS org_name, b.email_sender_name
        FROM b2b.org_members m JOIN b2b.organizations o ON o.id = m.org_id
        LEFT JOIN b2b.org_branding b ON b.org_id = m.org_id
       WHERE m.id = $1`, [memberId])).rows[0])
    if (!info) return false
    const r = await mailer().send({
      to: decryptField(info.email_enc, emailAad(orgId)),
      senderName: info.email_sender_name,
      subject: `You're invited to the ${info.org_name} console on AssetMap`,
      text: [
        `You have been invited to ${info.org_name}'s AssetMap console as ${info.role}.`, '',
        `Open this link within 72 hours to set your password and authenticator app:`, url, '',
        `If you were not expecting this, ignore this email. The link works only once.`,
      ].join('\n'),
    })
    return r.sent
  } catch (err) {
    log?.warn({ err: (err as Error).message }, 'invite email failed')
    return false
  }
}

async function loadInvite(client: pg.PoolClient, inviteId: string, lock = false) {
  const r = (await client.query(`
    SELECT i.id, i.org_id, i.member_id, i.expires_at, i.accepted_at, i.revoked_at, i.pending_totp_enc,
           m.email_enc, m.role, m.status, m.password_hash IS NOT NULL AS enrolled,
           COALESCE(o.display_name, o.legal_name) AS org_name, o.status AS org_status
      FROM b2b.member_invites i
      JOIN b2b.org_members m ON m.id = i.member_id
      JOIN b2b.organizations o ON o.id = i.org_id
     WHERE i.id = $1 ${lock ? 'FOR UPDATE OF i, m' : ''}`, [inviteId])).rows[0]
  if (!r || r.accepted_at || r.revoked_at || new Date(r.expires_at).getTime() <= Date.now() || r.status === 'disabled') throw invalidInvite()
  return r
}

async function resolveInvite(token: unknown): Promise<{ orgId: string; inviteId: string }> {
  if (typeof token !== 'string' || !/^ami_[A-Za-z0-9_-]{43}$/.test(token)) throw invalidInvite()
  const r = (await tenantPool().query(`SELECT org_id, invite_id FROM b2b.resolve_member_invite($1)`, [hashToken(token)])).rows[0]
  if (!r) throw invalidInvite()
  return { orgId: r.org_id, inviteId: r.invite_id }
}

export async function inspectInvite(token: unknown) {
  const { orgId, inviteId } = await resolveInvite(token)
  return withTenant(orgLevel(orgId), async c => {
    const i = await loadInvite(c, inviteId)
    return {
      organization: i.org_name as string, role: i.role as string,
      email: maskEmail(decryptField(i.email_enc, emailAad(orgId))),
      expiresAt: new Date(i.expires_at).toISOString(), resetsExistingSignIn: i.enrolled as boolean,
    }
  })
}

/** A fresh authenticator secret for this invitation (calling again replaces it). */
export async function startTotpEnrolment(token: unknown): Promise<{ secret: string; otpauthUri: string }> {
  const { orgId, inviteId } = await resolveInvite(token)
  return withTenant(orgLevel(orgId), async c => {
    const i = await loadInvite(c, inviteId, true)
    const secret = generateTotpSecret()
    await c.query(`UPDATE b2b.member_invites SET pending_totp_enc = $2 WHERE id = $1`, [inviteId, encryptField(secret, inviteTotpAad(orgId, inviteId))])
    const email = decryptField(i.email_enc, emailAad(orgId))
    return { secret, otpauthUri: otpauthUri('AssetMap', `${email} (${String(i.org_name).replace(/[:]/g, ' ')})`, secret) }
  })
}

export interface SignedIn { token: string; sessionId: string; orgId: string; memberId: string; expiresAt: Date }

/** Set the password and authenticator, activate the member and sign them in. */
export async function acceptInvite(token: unknown, password: unknown, code: unknown, meta: RequestMeta): Promise<SignedIn & { recoveryCodes: string[] }> {
  const { orgId, inviteId } = await resolveInvite(token)
  const hashed = await withTenant(orgLevel(orgId), async c => {
    const i = await loadInvite(c, inviteId)
    assertPasswordPolicy(password, decryptField(i.email_enc, emailAad(orgId)))
    return i
  }).then(async () => hashPassword(password as string))   // scrypt outside the transaction

  return withTenant(orgLevel(orgId), async c => {
    const i = await loadInvite(c, inviteId, true)
    if (!i.pending_totp_enc) throw new ApiError(409, 'TOTP_SETUP_REQUIRED', 'Set up your authenticator app first')
    const secret = decryptField(i.pending_totp_enc, inviteTotpAad(orgId, inviteId))
    const step = typeof code === 'string' ? verifyTotp(secret, code, null) : null
    if (step === null) throw new ApiError(400, 'INVALID_CODE', 'That code is not right. Check the time on your phone and try the newest code.')
    const recoveryCodes = generateRecoveryCodes()
    await c.query(`
      UPDATE b2b.org_members SET password_hash = $2, totp_secret_enc = $3, totp_last_step = $4, recovery_code_hashes = $5,
             failed_logins = 0, locked_until = NULL, password_changed_at = NOW(), last_login_at = NOW(),
             status = CASE WHEN status = 'invited' THEN 'active' ELSE status END
       WHERE id = $1`,
    [i.member_id, hashed, encryptField(secret, totpAad(orgId, i.member_id)), step, recoveryCodes.map(rc => recoveryHash(i.member_id, rc))])
    await c.query(`UPDATE b2b.member_invites SET accepted_at = NOW(), pending_totp_enc = NULL WHERE id = $1`, [inviteId])
    await revokeMemberSessions(c, i.member_id)
    const s = await createSession(c, orgId, i.member_id, meta.sourceIp ?? null)
    await appendAuditEvent(c, orgId, {
      action: 'member.invite_accepted', actorType: 'member', actorId: i.member_id, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
      resourceType: 'org_member', resourceId: i.member_id, metadata: { inviteId, resetSignIn: i.enrolled, role: i.role },
    })
    return { ...s, orgId, memberId: i.member_id as string, recoveryCodes }
  })
}

// ── Sign-in

async function throttle(key: string, limit: number): Promise<void> {
  const n = await withRedisDeadline(async () => {
    const v = await redis.incr(key)
    if (v === 1) await redis.expire(key, LOGIN_WINDOW_S)
    return v
  })
  // Fails open if Redis is unavailable: the per-member lockout in Postgres still applies
  if (typeof n === 'number' && n > limit) {
    throw new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts. Try again in 15 minutes.')
  }
}

type CodeCheck = { ok: false } | { ok: true; method: 'totp'; step: number } | { ok: true; method: 'recovery_code'; remaining: string[] }

function checkSecondFactor(orgId: string, member: Record<string, any>, code: unknown): CodeCheck {
  if (typeof code !== 'string') return { ok: false }
  const trimmed = code.trim()
  if (/^\d{6}$/.test(trimmed)) {
    const secret = decryptField(member.totp_secret_enc, totpAad(orgId, member.id))
    const step = verifyTotp(secret, trimmed, member.totp_last_step === null ? null : Number(member.totp_last_step))
    return step === null ? { ok: false } : { ok: true, method: 'totp', step }
  }
  if (/^[a-z0-9]{5}-?[a-z0-9]{5}$/i.test(trimmed)) {
    const h = recoveryHash(member.id, trimmed)
    const codes = member.recovery_code_hashes as string[]
    if (codes.includes(h)) return { ok: true, method: 'recovery_code', remaining: codes.filter(x => x !== h) }
  }
  return { ok: false }
}

export async function login(emailRaw: unknown, password: unknown, code: unknown, meta: RequestMeta): Promise<SignedIn & { recoveryCodesLeft: number }> {
  if (typeof emailRaw !== 'string' || typeof password !== 'string' || password.length > 1024) throw badCredentials()
  const email = emailRaw.trim().toLowerCase()
  const emailHash = keyedHash(email, 'member-email')
  if (meta.sourceIp) await throttle(`b2b:console:login:ip:${meta.sourceIp}`, LOGIN_LIMIT_PER_IP)
  await throttle(`b2b:console:login:email:${emailHash}`, LOGIN_LIMIT_PER_EMAIL)

  const candidates = (await tenantPool().query(`SELECT org_id, member_id FROM b2b.console_login_candidates($1)`, [emailHash])).rows as { org_id: string; member_id: string }[]
  if (!candidates.length) {
    await burnPasswordCheck(password)
    throw badCredentials()
  }
  // A person may belong to several organisations, each with its own password and authenticator:
  // the first membership whose password AND code both match is the one signed in to
  for (const cand of candidates) {
    const member = await withTenant(orgLevel(cand.org_id), async c => (await c.query(`
      SELECT id, password_hash, totp_secret_enc, totp_last_step, recovery_code_hashes, failed_logins, locked_until, status
        FROM b2b.org_members WHERE id = $1`, [cand.member_id])).rows[0])
    if (!member || member.status !== 'active' || !member.password_hash) continue
    const locked = member.locked_until && new Date(member.locked_until).getTime() > Date.now()
    const passwordOk = await verifyPassword(password, member.password_hash)
    const result = await withTenant(orgLevel(cand.org_id), async c => {
      const m = (await c.query(`SELECT * FROM b2b.org_members WHERE id = $1 FOR UPDATE`, [cand.member_id])).rows[0]
      if (locked) return null
      const second = passwordOk ? checkSecondFactor(cand.org_id, m, code) : { ok: false as const }
      if (!second.ok) {
        const failures = Number(m.failed_logins) + 1
        const lockNow = failures >= MAX_FAILED_LOGINS
        await c.query(`UPDATE b2b.org_members SET failed_logins = $2, locked_until = $3 WHERE id = $1`,
          [m.id, lockNow ? 0 : failures, lockNow ? new Date(Date.now() + LOCK_MS) : m.locked_until])
        if (lockNow) {
          await appendAuditEvent(c, cand.org_id, {
            action: 'member.locked', actorType: 'system', actorId: 'console-sign-in', requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
            resourceType: 'org_member', resourceId: m.id, metadata: { failedAttempts: MAX_FAILED_LOGINS, lockMinutes: LOCK_MS / 60_000 },
          })
        }
        return null
      }
      await c.query(`
        UPDATE b2b.org_members SET failed_logins = 0, locked_until = NULL, last_login_at = NOW(),
               totp_last_step = COALESCE($2, totp_last_step), recovery_code_hashes = COALESCE($3, recovery_code_hashes)
         WHERE id = $1`,
      [m.id, second.method === 'totp' ? second.step : null, second.method === 'recovery_code' ? second.remaining : null])
      const s = await createSession(c, cand.org_id, m.id, meta.sourceIp ?? null)
      const left = second.method === 'recovery_code' ? second.remaining.length : (m.recovery_code_hashes as string[]).length
      await appendAuditEvent(c, cand.org_id, {
        action: 'member.signed_in', actorType: 'member', actorId: m.id, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
        resourceType: 'console_session', resourceId: s.sessionId, metadata: { method: second.method, recoveryCodesLeft: left },
      })
      return { ...s, orgId: cand.org_id, memberId: m.id as string, recoveryCodesLeft: left }
    })
    if (result) return result
  }
  throw badCredentials()
}

export async function logout(session: ConsoleSession, meta: RequestMeta): Promise<void> {
  await withTenant(orgLevel(session.orgId), async c => {
    await c.query(`UPDATE b2b.console_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, [session.sessionId])
    await appendAuditEvent(c, session.orgId, {
      action: 'member.signed_out', actorType: 'member', actorId: session.memberId, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
      resourceType: 'console_session', resourceId: session.sessionId,
    })
  })
}

/** Re-confirm with an authenticator code before a sensitive action (valid 5 minutes). */
export async function stepUp(session: ConsoleSession, code: unknown, meta: RequestMeta): Promise<Date> {
  await throttle(`b2b:console:stepup:${session.sessionId}`, MAX_FAILED_LOGINS)
  return withTenant(orgLevel(session.orgId), async c => {
    const m = (await c.query(`SELECT id, totp_secret_enc, totp_last_step FROM b2b.org_members WHERE id = $1 FOR UPDATE`, [session.memberId])).rows[0]
    const step = typeof code === 'string' && m?.totp_secret_enc
      ? verifyTotp(decryptField(m.totp_secret_enc, totpAad(session.orgId, m.id)), code.trim(), m.totp_last_step === null ? null : Number(m.totp_last_step))
      : null
    if (step === null) throw new ApiError(400, 'INVALID_CODE', 'That code is not right')
    await c.query(`UPDATE b2b.org_members SET totp_last_step = $2 WHERE id = $1`, [m.id, step])
    const at = (await c.query(`UPDATE b2b.console_sessions SET step_up_at = NOW() WHERE id = $1 RETURNING step_up_at`, [session.sessionId])).rows[0].step_up_at as Date
    await appendAuditEvent(c, session.orgId, {
      action: 'member.step_up', actorType: 'member', actorId: session.memberId, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
      resourceType: 'console_session', resourceId: session.sessionId,
    })
    return new Date(at)
  })
}

/** Change password (needs the current one); every other session of the member ends. */
export async function changePassword(session: ConsoleSession, current: unknown, next: unknown, meta: RequestMeta): Promise<void> {
  if (typeof current !== 'string') throw new ApiError(400, 'INVALID_CREDENTIALS', 'Your current password is incorrect')
  assertPasswordPolicy(next, session.email)
  const stored = await withTenant(orgLevel(session.orgId), async c => (await c.query(`SELECT password_hash FROM b2b.org_members WHERE id = $1`, [session.memberId])).rows[0]?.password_hash as string | undefined)
  if (!stored || !(await verifyPassword(current, stored))) throw new ApiError(400, 'INVALID_CREDENTIALS', 'Your current password is incorrect')
  if (await verifyPassword(next, stored)) throw new ApiError(400, 'WEAK_PASSWORD', 'Choose a password you have not used here before')
  const hashed = await hashPassword(next)
  await withTenant(orgLevel(session.orgId), async c => {
    await c.query(`UPDATE b2b.org_members SET password_hash = $2, password_changed_at = NOW() WHERE id = $1`, [session.memberId, hashed])
    const ended = await revokeMemberSessions(c, session.memberId, session.sessionId)
    await appendAuditEvent(c, session.orgId, {
      action: 'member.password_changed', actorType: 'member', actorId: session.memberId, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
      resourceType: 'org_member', resourceId: session.memberId, metadata: { otherSessionsEnded: ended },
    })
  })
}

export async function regenerateRecoveryCodes(session: ConsoleSession, meta: RequestMeta): Promise<string[]> {
  const codes = generateRecoveryCodes()
  await withTenant(orgLevel(session.orgId), async c => {
    await c.query(`UPDATE b2b.org_members SET recovery_code_hashes = $2 WHERE id = $1`, [session.memberId, codes.map(rc => recoveryHash(session.memberId, rc))])
    await appendAuditEvent(c, session.orgId, {
      action: 'member.recovery_codes_regenerated', actorType: 'member', actorId: session.memberId, requestId: meta.requestId ?? null, sourceIp: meta.sourceIp ?? null,
      resourceType: 'org_member', resourceId: session.memberId,
    })
  })
  return codes
}
