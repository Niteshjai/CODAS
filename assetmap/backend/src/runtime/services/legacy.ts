// Code catalog of the legacy service: every entry is a lazy loader, so a process imports only what it runs.
// This file belongs to legacy (platform/ownership.ts) and imports only that service's code plus the
// shared kit; src/entry/legacy.ts registers it alone, which keeps the legacy bundle free of other services' code.
import { plugin, type ServiceCatalog } from '../registry'

export const catalog: ServiceCatalog = {
  service: 'legacy',
  routes: [
    plugin('routes/estate', () => import('../../routes/estate'), 'default', '/api/estate'),
    plugin('routes/documents', () => import('../../routes/documents'), 'default', '/api/documents'),
    plugin('routes/will', () => import('../../routes/will'), 'willRoutes', '/api/will'),
    plugin('routes/nominee', () => import('../../routes/nominee'), 'nomineeRoutes', '/api/nominee'),
    plugin('routes/recovery', () => import('../../routes/recovery'), 'recoveryRoutes', '/api/recovery'),
    plugin('routes/unclaimed', () => import('../../routes/unclaimed'), 'unclaimedRoutes', '/api/unclaimed'),
  ],
  internalRoutes: [
    async (app) => (await import('../../legacy/internalRoutes')).registerLegacyInternalRoutes(app),
    async (app) => (await import('../../legacy/agentRoutes')).registerLegacyAgentRoutes(app),
    async (app) => (await import('../../legacy/feedRoutes')).registerLegacyFeedRoutes(app),
  ],
  subscriptions: [async () => (await import('../../legacy/userErasure')).erasureSubscription()],
  jobs: {
    'unclaimed-sync': { module: 'workers/unclaimedSyncWorker', start: async (pool) => (await import('../../workers/unclaimedSyncWorker')).runUnclaimedSyncWorker(pool) },
    'status-sweeper': { module: 'cron/statusSweeper', start: async () => (await import('../../cron/statusSweeper')).startStatusSweeper() },
    'nominee-verification': { module: 'workers/nomineeVerificationWorker', start: async () => (await import('../../workers/nomineeVerificationWorker')).startNomineeVerificationWorker() },
  },
}
