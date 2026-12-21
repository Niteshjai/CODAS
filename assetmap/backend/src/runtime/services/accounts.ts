// Code catalog of the accounts service: every entry is a lazy loader, so a process imports only what it runs.
// This file belongs to accounts (platform/ownership.ts) and imports only that service's code plus the
// shared kit; src/entry/accounts.ts registers it alone, which keeps the accounts bundle free of other services' code.
import { plugin, type ServiceCatalog } from '../registry'

export const catalog: ServiceCatalog = {
  service: 'accounts',
  routes: [
    plugin('routes/consent', () => import('../../routes/consent'), 'default', '/api/consent'),
    plugin('routes/assets', () => import('../../routes/assets'), 'default', '/api/assets'),
    plugin('routes/land', () => import('../../routes/land'), 'landRoutes', '/api/assets'),
    plugin('routes/insurance', () => import('../../routes/insurance'), 'insuranceRoutes', '/api/insurance'),
    plugin('routes/benefits', () => import('../../routes/benefits'), 'benefitsRoutes', '/api/benefits'),
    plugin('routes/manual', () => import('../../routes/manual'), 'manualRoutes', '/api/manual'),
    plugin('routes/reports', () => import('../../routes/reports'), 'default', '/api/reports'),
    plugin('routes/alerts', () => import('../../routes/alerts'), 'engagementRoutes', '/api/engagement'),
    plugin('routes/notifications', () => import('../../routes/notifications'), 'notificationsRoutes', '/api/notifications'),
    plugin('routes/agent', () => import('../../routes/agent'), 'agentRoutes', '/api/agent'),
  ],
  internalRoutes: [
    async (app) => (await import('../../accounts/internalRoutes')).registerAccountsInternalRoutes(app),
    async (app) => (await import('../../accounts/alertRoutes')).registerAccountsAlertRoutes(app),
    async (app) => (await import('../../accounts/aaTransactionRoutes')).registerAccountsAaTransactionRoutes(app),
  ],
  subscriptions: [async () => (await import('../../accounts/userErasure')).erasureSubscription()],
  jobs: {
    'land-sync': { module: 'workers/landSyncWorker', start: async (pool) => (await import('../../workers/landSyncWorker')).startLandSyncWorker(pool) },
    'asset-change': { module: 'workers/assetChangeWorker', start: async (pool) => (await import('../../workers/assetChangeWorker')).startAssetChangeWorker(pool) },
    'net-worth-snapshot': { module: 'workers/netWorthSnapshotWorker', start: async (pool) => (await import('../../workers/netWorthSnapshotWorker')).startNetWorthSnapshotWorker(pool) },
  },
}
