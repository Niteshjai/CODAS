// Accounts' internal alert API, /internal/accounts/users/:id/{alerts,push,sms}: the only way other
// services (spend, family) raise in-app alerts or send push/SMS to a user. Accounts owns user_alerts,
// alert_preferences and the delivery channels. Bodies carry alert text and are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { alertService } from '../services/alertService'
import { createUserAlert, deliverAlert } from './alertDelivery'

const IdParam = z.object({ id: z.string().uuid() })
const AlertParams = z.object({ id: z.string().uuid(), alertId: z.string().uuid() })
const CreateBody = z.object({
  type: z.string().regex(/^[a-z_]{3,64}$/),
  severity: z.enum(['info', 'warning', 'critical']),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(1000),
  metadata: z.record(z.string(), z.unknown()).optional(),
  dedupeKey: z.string().min(1).max(200).optional(),
})
const DeliverBody = z.object({ topic: z.enum(['budget', 'bill']) })
const PushBody = z.object({ title: z.string().min(1).max(200), body: z.string().min(1).max(1000) })
const SmsBody = z.object({ mobile: z.string().min(6).max(20), message: z.string().min(1).max(1000) })

const bad = (reply: any) => reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))

export async function registerAccountsAlertRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'accounts', (scope) => {

    // Creates the in-app alert. With dedupeKey, a repeat returns the existing alert (created: false).
    scope.post('/users/:id/alerts', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = CreateBody.safeParse(request.body)
      if (!p.success || !b.success) return bad(reply)
      return successResponse(await createUserAlert(pool, p.data.id, b.data))
    })

    // Email / push / SMS for an existing alert, as the user's preferences allow
    scope.post('/users/:id/alerts/:alertId/deliver', async (request, reply) => {
      const p = AlertParams.safeParse(request.params)
      const b = DeliverBody.safeParse(request.body)
      if (!p.success || !b.success) return bad(reply)
      const r = await deliverAlert(pool, p.data.id, p.data.alertId, b.data.topic)
      if (!r) return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Alert not found'))
      return successResponse(r)
    })

    // Push to the user's device (honours their push preference); { sent: false } when not sent
    scope.post('/users/:id/push', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = PushBody.safeParse(request.body)
      if (!p.success || !b.success) return bad(reply)
      return successResponse({ sent: await alertService.sendPushNotification(pool, p.data.id, b.data.title, b.data.body) })
    })

    // SMS to an arbitrary number (family invites), counted against the user's daily SMS limit
    scope.post('/users/:id/sms', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = SmsBody.safeParse(request.body)
      if (!p.success || !b.success) return bad(reply)
      return successResponse({ sent: await alertService.sendSMS(p.data.id, b.data.mobile, b.data.message) })
    })
  })
}
