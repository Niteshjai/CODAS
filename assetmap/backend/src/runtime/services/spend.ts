// Code catalog of the spend service: every entry is a lazy loader, so a process imports only what it runs.
// This file belongs to spend (platform/ownership.ts) and imports only that service's code plus the
// shared kit; src/entry/spend.ts registers it alone, which keeps the spend bundle free of other services' code.
import { plugin, type ServiceCatalog } from '../registry'

export const catalog: ServiceCatalog = {
  service: 'spend',
  routes: [
    plugin('routes/spend', () => import('../../routes/spend'), 'spendAnalyticsRoutes', '/api/spend'),
  ],
  internalRoutes: [
    async (app) => (await import('../../spend/internalRoutes')).registerSpendInternalRoutes(app),
    async (app) => (await import('../../spend/feedRoutes')).registerSpendFeedRoutes(app),
  ],
  subscriptions: [async () => (await import('../../spend/userErasure')).erasureSubscription()],
  jobs: {
    'classifier': { module: 'workers/classifierWorker', start: async (pool) => (await import('../../workers/classifierWorker')).startClassifierWorker(pool) },
    'spend-alerts': { module: 'spend/spendAlerts', start: async (pool) => (await import('../../spend/spendAlerts')).startSpendAlertWorker(pool) },
  },
}
