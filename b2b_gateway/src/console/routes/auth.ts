import type { FastifyInstance } from 'fastify'
import { withTenant } from '../../tenancy/context.js'
import { getOrgAccess } from '../../tenancy/orgAccess.js'
import { acceptInvite, changePassword, inspectInvite, login, logout, regenerateRecoveryCodes, startTotpEnrolment, stepUp } from '../accounts.js'
import { csrfTokenFor, orgLevel, resolveSession, STEP_UP_MS, type ConsoleSession } from '../sessions.js'
import { getBranding } from '../branding.js'
import { clearSessionCookie, meta, session, setSessionCookie } from '../http.js'

const str = (max: number) => ({ type: 'string', maxLength: max })
const pub = { console: { public: true } }

/** What the console needs after sign-in or on reload. */
export async function sessionSummary(s: ConsoleSession) {
  const access = await getOrgAccess(s.orgId)
  return withTenant(orgLevel(s.orgId), async c => {
    const org = (await c.query(`SELECT id, legal_name, display_name, status FROM b2b.organizations WHERE id = $1`, [s.orgId])).rows[0]
    const m = (await c.query(`SELECT cardinality(recovery_code_hashes) AS codes_left FROM b2b.org_members WHERE id = $1`, [s.memberId])).rows[0]
    return {
      csrfToken: csrfTokenFor(s.sessionId),
      member: { id: s.memberId, email: s.email, role: s.role, permissions: s.permissions, recoveryCodesLeft: Number(m?.codes_left ?? 0) },
      organization: {
        id: org.id as string, name: (org.display_name ?? org.legal_name) as string, legalName: org.legal_name as string, status: org.status as string,
        environments: { sandbox: org.status !== 'suspended', production: org.status === 'active' && !!access?.productionEnabled },
      },
      branding: await getBranding(c, s.orgId),
      session: {
        expiresAt: s.expiresAt.toISOString(), idleExpiresAt: s.idleExpiresAt.toISOString(),
        stepUpValidUntil: s.stepUpAt && Date.now() - s.stepUpAt.getTime() < STEP_UP_MS ? new Date(s.stepUpAt.getTime() + STEP_UP_MS).toISOString() : null,
      },
    }
  })
}

export function registerAuthRoutes(app: FastifyInstance): void {
  app.post('/login', {
    config: pub,
    schema: { body: { type: 'object', additionalProperties: false, required: ['email', 'password', 'code'], properties: { email: str(320), password: str(1024), code: str(16) } } },
  }, async (req, reply) => {
    const b = req.body as { email: string; password: string; code: string }
    const signed = await login(b.email, b.password, b.code, meta(req))
    setSessionCookie(reply, signed.token)
    const s = await resolveSession(signed.token)
    return { success: true, data: { ...(await sessionSummary(s!)), recoveryCodesLeft: signed.recoveryCodesLeft } }
  })

  app.post('/invites/inspect', {
    config: pub, schema: { body: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: str(128) } } },
  }, async (req) => ({ success: true, data: await inspectInvite((req.body as { token: string }).token) }))

  app.post('/invites/totp-setup', {
    config: pub, schema: { body: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: str(128) } } },
  }, async (req) => ({ success: true, data: await startTotpEnrolment((req.body as { token: string }).token) }))

  app.post('/invites/accept', {
    config: pub,
    schema: { body: { type: 'object', additionalProperties: false, required: ['token', 'password', 'code'], properties: { token: str(128), password: str(1024), code: str(16) } } },
  }, async (req, reply) => {
    const b = req.body as { token: string; password: string; code: string }
    const r = await acceptInvite(b.token, b.password, b.code, meta(req))
    setSessionCookie(reply, r.token)
    const s = await resolveSession(r.token)
    // Recovery codes are shown once, here
    return { success: true, data: { ...(await sessionSummary(s!)), recoveryCodes: r.recoveryCodes } }
  })

  app.get('/session', async (req) => ({ success: true, data: await sessionSummary(session(req)) }))

  app.post('/logout', async (req, reply) => {
    await logout(session(req), meta(req))
    clearSessionCookie(reply)
    return { success: true, data: { signedOut: true } }
  })

  app.post('/session/step-up', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['code'], properties: { code: str(16) } } },
  }, async (req) => {
    const at = await stepUp(session(req), (req.body as { code: string }).code, meta(req))
    return { success: true, data: { stepUpValidUntil: new Date(at.getTime() + STEP_UP_MS).toISOString() } }
  })

  app.post('/account/password', {
    config: { console: { stepUp: 'always' } },
    schema: { body: { type: 'object', additionalProperties: false, required: ['currentPassword', 'newPassword'], properties: { currentPassword: str(1024), newPassword: str(1024) } } },
  }, async (req) => {
    const b = req.body as { currentPassword: string; newPassword: string }
    await changePassword(session(req), b.currentPassword, b.newPassword, meta(req))
    return { success: true, data: { changed: true, otherSessionsEnded: true } }
  })

  app.post('/account/recovery-codes', { config: { console: { stepUp: 'always' } } }, async (req) => (
    { success: true, data: { recoveryCodes: await regenerateRecoveryCodes(session(req), meta(req)) } }))
}
