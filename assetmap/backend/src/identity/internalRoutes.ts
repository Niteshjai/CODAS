// Identity's internal API, /internal/identity/* (guarded by the service-token hook in
// platform/internalRoutes.ts, never forwarded by the edge). It is the only way other services
// read user data. PII columns are returned ENCRYPTED, exactly as stored; consumers decrypt with
// the shared ENCRYPTION_KEY, so cleartext identifiers never cross the wire or reach a log.
// Request bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { PARTNER_DATA_CALLERS } from '../platform/partnerCallers'
import { evaluateStepUp } from '../auth/twoFactorMiddleware'
import { decryptPII } from '../utils/encryption'
import { ageRange } from './age'

/** Services allowed to read PAN and the Aadhaar hash: legacy uses them for nominee-change forms and wills. */
// (the agent worker, signing as 'agent-worker', needs the PAN for the optional MCA21 lookup only)
export const IDENTIFIER_CALLERS: readonly string[] = ['legacy', 'agent-worker']

/** Services allowed to read a user's age (never the date of birth): accounts, for the Atal Pension Yojana check. */
export const AGE_CALLERS: readonly string[] = ['accounts']

const todayInIndia = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)

const IdParam = z.object({ id: z.string().uuid() })
const ContactsBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) })
const StepUpBody = z.object({
  userId: z.string().uuid(),
  deviceToken: z.string().min(1).max(512).optional(),
  twoFactorVerified: z.boolean().optional(),
})
const ExistsBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) })
const EventsQuery = z.object({ events: z.string().min(1).max(1000) })

const CONTACT_COLUMNS = 'id, name_encrypted, mobile_encrypted, email_encrypted, fcm_token, subscription_tier'

function toContact(r: any) {
  return {
    id: r.id as string,
    nameEnc: (r.name_encrypted ?? null) as string | null,
    mobileEnc: (r.mobile_encrypted ?? null) as string | null,
    emailEnc: (r.email_encrypted ?? null) as string | null,
    fcmToken: (r.fcm_token ?? null) as string | null,
    subscriptionTier: (r.subscription_tier ?? null) as string | null,
  }
}

const badRequest = (reply: any, message = 'Invalid request') =>
  reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, message))
const notFound = (reply: any) =>
  reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'User not found'))

export async function registerIdentityInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'identity', (scope) => {

    scope.get('/users/:id/contact', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      const r = await pool.query(`SELECT ${CONTACT_COLUMNS} FROM users WHERE id = $1`, [p.data.id])
      if (!r.rows[0]) return notFound(reply)
      return successResponse(toContact(r.rows[0]))
    })

    scope.post('/users/contacts', async (request, reply) => {
      const b = ContactsBody.safeParse(request.body)
      if (!b.success) return badRequest(reply)
      const r = await pool.query(`SELECT ${CONTACT_COLUMNS} FROM users WHERE id = ANY($1::uuid[])`, [[...new Set(b.data.ids)]])
      return successResponse({ users: r.rows.map(toContact) })
    })

    // PAN and Aadhaar hash: only the callers on the allowlist
    scope.get('/users/:id/identifiers', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      if (!IDENTIFIER_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read user identifiers'))
      }
      const r = await pool.query('SELECT pan_encrypted, aadhaar_hash FROM users WHERE id = $1', [p.data.id])
      if (!r.rows[0]) return notFound(reply)
      return successResponse({ panEnc: r.rows[0].pan_encrypted ?? null, aadhaarHash: r.rows[0].aadhaar_hash ?? null })
    })

    // Age in whole years from the KYC date of birth: only the allowlisted callers, and never the
    // date itself. An unreadable or missing date answers { age: null }.
    scope.get('/users/:id/age', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      if (!AGE_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read a user\'s age'))
      }
      const r = await pool.query('SELECT dob_encrypted FROM users WHERE id = $1', [p.data.id])
      if (!r.rows[0]) return notFound(reply)
      let dob: string | null = null
      try { dob = r.rows[0].dob_encrypted ? decryptPII(r.rows[0].dob_encrypted) : null } catch { dob = null }
      return successResponse({ age: ageRange(dob, todayInIndia()) })
    })

    // Whether a PAN and an Aadhaar hash are on file (booleans only, nothing encrypted leaves), for
    // the B2B gateway's law-firm report. Unknown users answer false/false, as the old query did.
    scope.get('/users/:id/identifier-presence', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      if (!PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read user identifiers'))
      }
      const r = await pool.query('SELECT aadhaar_hash IS NOT NULL AS has_aadhaar, pan_encrypted IS NOT NULL AS has_pan FROM users WHERE id = $1', [p.data.id])
      return successResponse({ hasAadhaar: r.rows[0]?.has_aadhaar ?? false, hasPan: r.rows[0]?.has_pan ?? false })
    })

    // Which of these ids are users (not deleted). The gateway sweeps its own consent rows of
    // erased users with it. Ids only, no user data.
    scope.post('/users/exists', async (request, reply) => {
      const b = ExistsBody.safeParse(request.body)
      if (!b.success) return badRequest(reply)
      if (!PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not look up users'))
      }
      const r = await pool.query('SELECT id FROM users WHERE id = ANY($1::uuid[])', [[...new Set(b.data.ids)]])
      return successResponse({ existing: r.rows.map((row: any) => row.id as string) })
    })

    // Two-factor status and recent events: what the notification feed shows
    scope.get('/users/:id/two-factor', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      const r = await pool.query('SELECT is_enabled, disabled_at FROM user_two_factor WHERE user_id = $1', [p.data.id])
      const row = r.rows[0]
      return successResponse({
        status: row ? { isEnabled: !!row.is_enabled, disabledAt: row.disabled_at ? new Date(row.disabled_at).toISOString() : null } : null,
      })
    })

    scope.get('/users/:id/two-factor-events', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = EventsQuery.safeParse(request.query)
      if (!p.success || !q.success) return badRequest(reply)
      const events = q.data.events.split(',').map(s => s.trim()).filter(Boolean).slice(0, 50)
      const r = await pool.query(`
        SELECT id, event, method, ip_address, user_agent, metadata, created_at
          FROM two_factor_audit_log
         WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days' AND event = ANY($2)
         ORDER BY created_at DESC
         LIMIT 30
      `, [p.data.id, events])
      return successResponse({
        events: r.rows.map((row: any) => ({
          id: String(row.id), event: row.event, method: row.method ?? null,
          ipAddress: row.ip_address ?? null, userAgent: row.user_agent ?? null,
          metadata: row.metadata ?? null, createdAt: new Date(row.created_at).toISOString(),
        })),
      })
    })

    // Step-up 2FA decision for routes in other services (see platform/stepUp.ts)
    scope.post('/step-up/verify', async (request, reply) => {
      const b = StepUpBody.safeParse(request.body)
      if (!b.success) return badRequest(reply)
      const satisfied = await evaluateStepUp(pool, b.data)
      return successResponse({ satisfied })
    })
  })
}
