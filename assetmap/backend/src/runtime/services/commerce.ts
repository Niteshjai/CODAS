// Code catalog of the commerce service: every entry is a lazy loader, so a process imports only what it runs.
// This file belongs to commerce (platform/ownership.ts) and imports only that service's code plus the
// shared kit; src/entry/commerce.ts registers it alone, which keeps the commerce bundle free of other services' code.
import { plugin, type ServiceCatalog } from '../registry'
import { findMigrationFile } from '../resources'

export const catalog: ServiceCatalog = {
  service: 'commerce',
  routes: [
    plugin('routes/plans', () => import('../../routes/plans'), 'plansRoutes'), // declares /api/plans/* and /api/admin/billing/*
    plugin('routes/support', () => import('../../routes/support'), 'supportRoutes', '/api/support'),
    plugin('routes/waitlist', () => import('../../routes/waitlist'), 'waitlistRoutes', '/api/waitlist'),
    plugin('routes/loan', () => import('../../routes/loan'), 'loanRoutes', '/api/loan'),
    plugin('routes/scoring', () => import('../../routes/scoring'), 'scoringRoutes', '/api/scoring'),
    {
      // Formerly defined inline in index.ts
      module: 'runtime/services/commerce#admin-run-migration',
      register: async (app) => {
        const [{ pool }, { verifyAccessToken, requireRole }] = await Promise.all([
          import('../../db/connection'), import('../../middleware/auth'),
        ])
        app.post('/api/admin/run-migration', {
          preHandler: [verifyAccessToken, requireRole('admin')],
        }, async () => {
          const fs = require('fs')
          // Read from disk next to the build output (a bundle has no src/ tree): see runtime/resources.ts
          const sql = fs.readFileSync(findMigrationFile('011_plans_billing.sql'), 'utf-8')
          await pool.query(sql)
          return { success: true }
        })
      },
    },
  ],
  internalRoutes: [
    async (app) => (await import('../../commerce/internalRoutes')).registerCommerceInternalRoutes(app),
    async (app) => (await import('../../commerce/feedRoutes')).registerCommerceFeedRoutes(app),
  ],
  subscriptions: [async () => (await import('../../commerce/userErasure')).erasureSubscription()],
  jobs: {},
}
