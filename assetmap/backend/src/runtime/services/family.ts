// Code catalog of the family service: every entry is a lazy loader, so a process imports only what it runs.
// This file belongs to family (platform/ownership.ts) and imports only that service's code plus the
// shared kit; src/entry/family.ts registers it alone, which keeps the family bundle free of other services' code.
import { plugin, type ServiceCatalog } from '../registry'

export const catalog: ServiceCatalog = {
  service: 'family',
  routes: [
    plugin('routes/family', () => import('../../routes/family'), 'familyRoutes', '/api/family'),
    plugin('routes/ancestral', () => import('../../routes/ancestral'), 'ancestralRoutes'), // declares /api/ancestral
  ],
  internalRoutes: [async (app) => (await import('../../family/feedRoutes')).registerFamilyFeedRoutes(app)],
  subscriptions: [async () => (await import('../../family/userErasure')).erasureSubscription()],
  jobs: {
    'family-snapshot': { module: 'workers/familySnapshotWorker', start: async (pool) => (await import('../../workers/familySnapshotWorker')).startFamilySnapshotWorker(pool) },
    'ancestral-search': { module: 'workers/ancestralSearchWorker', start: async (pool) => (await import('../../workers/ancestralSearchWorker')).startAncestralSearchWorker(pool) },
  },
}
