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

const IdParam = z.object({ id: z.string().uuid() })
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
  })
}
