// What each process role can load. Every API service and every job is a lazy loader: a process
// imports only the modules it serves, so an import-time failure (or a heavy dependency) in one
// area cannot stop another service from booting. serviceMap.ts is the topology (prefixes, ports,
// groups); this file binds it to code.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { API_SERVICES, JOBS, type JobName } from './serviceMap'
import type { EventService } from '../platform/events'
import type { SubscriptionLoader } from '../platform/subscriptions'

type Register = (app: FastifyInstance) => Promise<void>

export interface RouteModule {
  /** Source file under src/ (for the ownership test) */
  module: string
  /** Prefix passed to register; undefined when the plugin declares its own prefixes inside */
  prefix?: string
  register: Register
}

const plugin = (module: string, load: () => Promise<any>, pick: string, prefix?: string): RouteModule => ({
  module,
  prefix,
  register: async (app) => {
    const mod = await load()
    await app.register(mod[pick], { ...(prefix ? { prefix } : {}) })
  },
})

/** Route modules of each API service, in registration order (assets before land: same prefix). */
export const API_ROUTE_MODULES: Record<string, RouteModule[]> = {
  identity: [
    plugin('routes/auth', () => import('../routes/auth'), 'default', '/api/auth'),
    plugin('routes/twoFactor', () => import('../routes/twoFactor'), 'twoFactorRoutes'), // declares /api/2fa
    plugin('routes/settings', () => import('../routes/settings'), 'settingsRoutes', '/api/settings'),
    plugin('routes/logs', () => import('../routes/logs'), 'default', '/api/logs'),
  ],
  accounts: [
    plugin('routes/consent', () => import('../routes/consent'), 'default', '/api/consent'),
    plugin('routes/assets', () => import('../routes/assets'), 'default', '/api/assets'),
    plugin('routes/land', () => import('../routes/land'), 'landRoutes', '/api/assets'),
    plugin('routes/insurance', () => import('../routes/insurance'), 'insuranceRoutes', '/api/insurance'),
    plugin('routes/manual', () => import('../routes/manual'), 'manualRoutes', '/api/manual'),
    plugin('routes/reports', () => import('../routes/reports'), 'default', '/api/reports'),
    plugin('routes/alerts', () => import('../routes/alerts'), 'engagementRoutes', '/api/engagement'),
    plugin('routes/notifications', () => import('../routes/notifications'), 'notificationsRoutes', '/api/notifications'),
    plugin('routes/agent', () => import('../routes/agent'), 'agentRoutes', '/api/agent'),
  ],
  spend: [
    plugin('routes/spend', () => import('../routes/spend'), 'spendAnalyticsRoutes', '/api/spend'),
  ],
  legacy: [
    plugin('routes/estate', () => import('../routes/estate'), 'default', '/api/estate'),
    plugin('routes/documents', () => import('../routes/documents'), 'default', '/api/documents'),
    plugin('routes/will', () => import('../routes/will'), 'willRoutes', '/api/will'),
    plugin('routes/nominee', () => import('../routes/nominee'), 'nomineeRoutes', '/api/nominee'),
    plugin('routes/recovery', () => import('../routes/recovery'), 'recoveryRoutes', '/api/recovery'),
    plugin('routes/unclaimed', () => import('../routes/unclaimed'), 'unclaimedRoutes', '/api/unclaimed'),
  ],
  family: [
    plugin('routes/family', () => import('../routes/family'), 'familyRoutes', '/api/family'),
    plugin('routes/ancestral', () => import('../routes/ancestral'), 'ancestralRoutes'), // declares /api/ancestral
  ],
  commerce: [
    plugin('routes/plans', () => import('../routes/plans'), 'plansRoutes'), // declares /api/plans/* and /api/admin/billing/*
    plugin('routes/support', () => import('../routes/support'), 'supportRoutes', '/api/support'),
    plugin('routes/loan', () => import('../routes/loan'), 'loanRoutes', '/api/loan'),
    plugin('routes/scoring', () => import('../routes/scoring'), 'scoringRoutes', '/api/scoring'),
    {
      // Formerly defined inline in index.ts
      module: 'runtime/catalog#admin-run-migration',
      register: async (app) => {
        const [{ pool }, { verifyAccessToken, requireRole }] = await Promise.all([
          import('../db/connection'), import('../middleware/auth'),
        ])
        app.post('/api/admin/run-migration', {
          preHandler: [verifyAccessToken, requireRole('admin')],
        }, async () => {
          const fs = require('fs')
          const path = require('path')
          const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', '011_plans_billing.sql'), 'utf-8')
          await pool.query(sql)
          return { success: true }
        })
      },
    },
  ],
}

/**
 * Internal (/internal/<service>/*) route registrars of each service, lazy like the public routes.
 * httpApp registers them for the services the process serves, next to the health route.
 */
export const INTERNAL_ROUTE_MODULES: Record<string, Array<(app: FastifyInstance) => Promise<void>>> = {
  identity: [
    async (app) => (await import('../identity/internalRoutes')).registerIdentityInternalRoutes(app),
    async (app) => (await import('../identity/feedRoutes')).registerIdentityFeedRoutes(app),
  ],
  accounts: [
    async (app) => (await import('../accounts/internalRoutes')).registerAccountsInternalRoutes(app),
    async (app) => (await import('../accounts/alertRoutes')).registerAccountsAlertRoutes(app),
    async (app) => (await import('../accounts/aaTransactionRoutes')).registerAccountsAaTransactionRoutes(app),
  ],
  commerce: [
    async (app) => (await import('../commerce/internalRoutes')).registerCommerceInternalRoutes(app),
    async (app) => (await import('../commerce/feedRoutes')).registerCommerceFeedRoutes(app),
  ],
  spend: [
    async (app) => (await import('../spend/internalRoutes')).registerSpendInternalRoutes(app),
    async (app) => (await import('../spend/feedRoutes')).registerSpendFeedRoutes(app),
  ],
  family: [async (app) => (await import('../family/feedRoutes')).registerFamilyFeedRoutes(app)],
  legacy: [
    async (app) => (await import('../legacy/internalRoutes')).registerLegacyInternalRoutes(app),
    async (app) => (await import('../legacy/agentRoutes')).registerLegacyAgentRoutes(app),
    async (app) => (await import('../legacy/feedRoutes')).registerLegacyFeedRoutes(app),
  ],
}

/** MOCK_MODE startup: makes sure the fixed mock user exists (identity owns the users table). */
export const ensureMockUser = async (pool: Pool): Promise<void> =>
  (await import('../identity/mockUser')).ensureMockUser(pool)

/** All API service names, for `services: 'all'`. */
export const ALL_API_SERVICES: string[] = API_SERVICES.map(s => s.name)

/** Registers the routes of the given services (each name must be in the serviceMap). */
export async function registerServiceRoutes(app: FastifyInstance, services: string[]): Promise<void> {
  for (const name of services) {
    const modules = API_ROUTE_MODULES[name]
    if (!modules) throw new Error(`Unknown API service "${name}"`)
    for (const m of modules) await m.register(app)
  }
}

/**
 * Event consumers of each service (src/platform/subscriptions.ts), lazy like routes and jobs: a
 * process imports only the consumer modules of the services it hosts. Each loader returns one or
 * more SubscriptionSpecs whose `service` must be the key it is listed under.
 */
export const EVENT_SUBSCRIPTIONS: Record<EventService, SubscriptionLoader[]> = {
  // Account deletion saga (platform/erasure.ts): identity consumes the acknowledgements, every
  // other service runs its eraser
  identity: [
    async () => (await import('../identity/userErasure')).erasureAckSubscription(),
    async () => (await import('../identity/subscriptionTier')).subscriptionTierSubscription,
  ],
  accounts: [async () => (await import('../accounts/userErasure')).erasureSubscription()],
  spend: [async () => (await import('../spend/userErasure')).erasureSubscription()],
  legacy: [async () => (await import('../legacy/userErasure')).erasureSubscription()],
  family: [async () => (await import('../family/userErasure')).erasureSubscription()],
  commerce: [async () => (await import('../commerce/userErasure')).erasureSubscription()],
}

/** Lazy starters for background jobs: each imports only its own worker module. */
export const JOB_STARTERS: Record<JobName, (pool: Pool) => Promise<unknown> | unknown> = {
  'land-sync': async (pool) => (await import('../workers/landSyncWorker')).startLandSyncWorker(pool),
  'asset-change': async (pool) => (await import('../workers/assetChangeWorker')).startAssetChangeWorker(pool),
  'net-worth-snapshot': async (pool) => (await import('../workers/netWorthSnapshotWorker')).startNetWorthSnapshotWorker(pool),
  'unclaimed-sync': async (pool) => (await import('../workers/unclaimedSyncWorker')).runUnclaimedSyncWorker(pool),
  'status-sweeper': async () => (await import('../cron/statusSweeper')).startStatusSweeper(),
  'nominee-verification': async () => (await import('../workers/nomineeVerificationWorker')).startNomineeVerificationWorker(),
  'classifier': async (pool) => (await import('../workers/classifierWorker')).startClassifierWorker(pool),
  'family-snapshot': async (pool) => (await import('../workers/familySnapshotWorker')).startFamilySnapshotWorker(pool),
  'ancestral-search': async (pool) => (await import('../workers/ancestralSearchWorker')).startAncestralSearchWorker(pool),
  'two-factor-sweeper': async () => (await import('../cron/twoFactorSweeper')).startTwoFactorSweeper(),
  'erasure-reconciler': async () => (await import('../cron/erasureReconciler')).startErasureReconciler(),
  'spend-alerts': async (pool) => (await import('../spend/spendAlerts')).startSpendAlertWorker(pool),
}

/**
 * Starts jobs one by one. A job whose module fails to load or start is logged and skipped, so one
 * broken job cannot stop the others in its group. Returns the ids that started.
 */
export async function startJobs(
  jobs: readonly JobName[], pool: Pool, log: (msg: string, meta?: Record<string, unknown>) => void,
): Promise<JobName[]> {
  const started: JobName[] = []
  for (const id of jobs) {
    try {
      await JOB_STARTERS[id](pool)
      started.push(id)
    } catch (err) {
      log(`Job ${id} failed to start`, { error: (err as Error).message })
    }
  }
  return started
}

export const ALL_JOBS: readonly JobName[] = JOBS
