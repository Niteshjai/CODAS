// Accounts' internal API, /internal/accounts/*: alert preferences and the accounts part of the
// data export, for identity's settings page. Guarded by the service-token hook in
// platform/internalRoutes.ts. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { SettingsError } from '../utils/settingsError'
import { NOTIFICATION_COLUMNS, getNotificationPrefs, updateNotificationPrefs } from './alertPreferences'
import { buildAccountsExport } from './dataExport'
import {
  listUserAssets, countNewBankAccounts, summariseAnomalies, summariseAlerts, summariseTransactions,
} from './scoringInputs'

const IdParam = z.object({ id: z.string().uuid() })
const AssetsQuery = z.object({
  activeOnly: z.enum(['true', 'false']).optional(),
  classes: z.string().regex(/^[A-Z_]+(,[A-Z_]+)*$/).optional(),
})
const DaysQuery = (def: number) => z.object({ days: z.coerce.number().int().min(1).max(3650).default(def) })
const PrefsBody = z.object({
  changes: z.object(Object.fromEntries(Object.keys(NOTIFICATION_COLUMNS).map(k => [k, z.boolean().optional()]))),
})

export async function registerAccountsInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'accounts', (scope) => {

    scope.get('/users/:id/notification-preferences', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await getNotificationPrefs(pool, p.data.id))
    })

    // Applies the changes with the same prerequisite checks as before; a failed check keeps its
    // status (400/402) and error code so identity can answer the user exactly as it used to.
    scope.put('/users/:id/notification-preferences', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = PrefsBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      try {
        return successResponse(await updateNotificationPrefs(pool, p.data.id, b.data.changes))
      } catch (err) {
        if (err instanceof SettingsError) return reply.status(err.statusCode).send(errorResponse(err.code, err.message))
        throw err
      }
    })

    scope.get('/users/:id/data-export', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await buildAccountsExport(pool, p.data.id))
    })
    // Scoring/read inputs for other services. Values as stored (bigint as string, encrypted columns
    // are not included at all); never account numbers or transaction narrations.
    scope.get('/users/:id/assets', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = AssetsQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({
        assets: await listUserAssets(pool, p.data.id, {
          activeOnly: q.data.activeOnly === 'true',
          classes: q.data.classes ? q.data.classes.split(',') : undefined,
        }),
      })
    })

    scope.get('/users/:id/assets/new-bank-accounts', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DaysQuery(30).safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ days: q.data.days, count: await countNewBankAccounts(pool, p.data.id, q.data.days) })
    })

    scope.get('/users/:id/anomalies/summary', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DaysQuery(30).safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await summariseAnomalies(pool, p.data.id, q.data.days))
    })

    scope.get('/users/:id/alerts/summary', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DaysQuery(90).safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await summariseAlerts(pool, p.data.id, q.data.days))
    })

    scope.get('/users/:id/transactions/summary', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await summariseTransactions(pool, p.data.id))
    })
  })
}
