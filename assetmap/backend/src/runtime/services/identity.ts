// Code catalog of the identity service: every entry is a lazy loader, so a process imports only what it runs.
// This file belongs to identity (platform/ownership.ts) and imports only that service's code plus the
// shared kit; src/entry/identity.ts registers it alone, which keeps the identity bundle free of other services' code.
import { plugin, type ServiceCatalog } from '../registry'

export const catalog: ServiceCatalog = {
  service: 'identity',
  routes: [
    plugin('routes/auth', () => import('../../routes/auth'), 'default', '/api/auth'),
    plugin('routes/twoFactor', () => import('../../routes/twoFactor'), 'twoFactorRoutes'), // declares /api/2fa
    plugin('routes/settings', () => import('../../routes/settings'), 'settingsRoutes', '/api/settings'),
    plugin('routes/logs', () => import('../../routes/logs'), 'default', '/api/logs'),
    plugin('routes/prelaunch', () => import('../../routes/prelaunch'), 'prelaunchRoutes', '/api/prelaunch'),
  ],
  internalRoutes: [
    async (app) => (await import('../../identity/internalRoutes')).registerIdentityInternalRoutes(app),
    async (app) => (await import('../../identity/feedRoutes')).registerIdentityFeedRoutes(app),
  ],
  // Account deletion saga (platform/erasure.ts): identity consumes the acknowledgements
  subscriptions: [
    async () => (await import('../../identity/userErasure')).erasureAckSubscription(),
    async () => (await import('../../identity/subscriptionTier')).subscriptionTierSubscription,
  ],
  jobs: {
    'two-factor-sweeper': { module: 'cron/twoFactorSweeper', start: async () => (await import('../../cron/twoFactorSweeper')).startTwoFactorSweeper() },
    'erasure-reconciler': { module: 'cron/erasureReconciler', start: async () => (await import('../../cron/erasureReconciler')).startErasureReconciler() },
  },
  ensureMockUser: async (pool) => (await import('../../identity/mockUser')).ensureMockUser(pool),
}
