// The service topology of the consumer backend: which API service owns which URL prefixes, and
// how background jobs are grouped into processes. Pure data, no imports with side effects: the
// edge router, the API services, the job runners, the supervisor and the tests all read it.
//
// One codebase, many processes. `SERVICE` selects what a process runs:
//   all            everything in one process (default; today's deployment)
//   edge           the public router on PORT (default 3000): /api/* -> the owning API service
//   api:<name>     one API service (e.g. api:identity), on its own port
//   jobs:<group>   one group of background jobs (e.g. jobs:spend-jobs), with a small health server
// See docs/service-architecture.md.

import type { ServiceName } from '../platform/ownership'

export interface ApiService {
  /** Stable id used in SERVICE=api:<name> and SERVICE_URL_<NAME> */
  name: string
  description: string
  /** Default port when run by the supervisor or compose */
  port: number
  /** URL prefixes this service owns (longest match wins at the edge) */
  prefixes: string[]
  /** Postgres pool size for this process (PG_POOL_MAX) */
  pgPoolMax: number
}

export const API_SERVICES: readonly ApiService[] = [
  {
    name: 'identity', port: 3101, pgPoolMax: 6,
    description: 'Sign-in, sessions, two-factor, account settings, client error logs and the pre-launch lock',
    prefixes: ['/api/auth', '/api/2fa', '/api/settings', '/api/logs', '/api/prelaunch'],
  },
  {
    name: 'accounts', port: 3102, pgPoolMax: 8,
    description: 'Account Aggregator consent, assets and land, insurance, manual assets, reports, alerts, notifications, agent runs',
    prefixes: ['/api/consent', '/api/assets', '/api/insurance', '/api/benefits', '/api/manual', '/api/reports', '/api/engagement', '/api/notifications', '/api/agent'],
  },
  {
    name: 'spend', port: 3103, pgPoolMax: 6,
    description: 'Spend analytics and transaction classification requests',
    prefixes: ['/api/spend'],
  },
  {
    name: 'legacy', port: 3104, pgPoolMax: 6,
    description: 'Estate, documents, will, nominee updates, recovery and unclaimed assets',
    prefixes: ['/api/estate', '/api/documents', '/api/will', '/api/nominee', '/api/recovery', '/api/unclaimed'],
  },
  {
    name: 'family', port: 3105, pgPoolMax: 4,
    description: 'Family vault and ancestral property search',
    prefixes: ['/api/family', '/api/ancestral'],
  },
  {
    name: 'commerce', port: 3106, pgPoolMax: 4,
    description: 'Plans and billing (incl. the Razorpay webhook), support, the launch waitlist, loans, scoring and admin tools',
    prefixes: ['/api/plans', '/api/support', '/api/waitlist', '/api/loan', '/api/scoring', '/api/admin'],
  },
]

/** Background jobs, by id. Each runs in exactly one job group. */
export const JOBS = [
  'land-sync', 'asset-change', 'net-worth-snapshot', 'unclaimed-sync', 'status-sweeper',
  'nominee-verification', 'classifier', 'family-snapshot', 'ancestral-search', 'two-factor-sweeper', 'spend-alerts',
  'erasure-reconciler',
] as const
export type JobName = typeof JOBS[number]

export interface JobGroup {
  name: string
  /** The one API service that owns every job in the group (checked by tests against the code's owner) */
  service: ServiceName
  description: string
  /** Port of the group's health server (/health/live, /health) */
  port: number
  jobs: JobName[]
  pgPoolMax: number
}

// A group holds jobs of exactly one service, so that service's image/bundle can run it (an entry
// point has only its own service's code). Jobs of one service are split into groups only for an
// isolation reason: paid external lookups (land-sync), heavy AI work (classifier).
export const JOB_GROUPS: readonly JobGroup[] = [
  { name: 'identity-sweepers', service: 'identity', port: 3201, pgPoolMax: 2, jobs: ['two-factor-sweeper', 'erasure-reconciler'], description: 'Expired 2FA cleanup, stalled account-deletion retries' },
  { name: 'land-sync', service: 'accounts', port: 3202, pgPoolMax: 3, jobs: ['land-sync'], description: 'Nightly land-registry sync (paid external lookups, kept alone)' },
  { name: 'accounts-jobs', service: 'accounts', port: 3203, pgPoolMax: 3, jobs: ['asset-change', 'net-worth-snapshot'], description: 'Asset-change alerts (SMS, email, push) and daily net-worth snapshots' },
  { name: 'spend-jobs', service: 'spend', port: 3204, pgPoolMax: 3, jobs: ['spend-alerts', 'classifier'], description: 'Spend alerts and the transaction classification queue' },
  { name: 'legacy-jobs', service: 'legacy', port: 3205, pgPoolMax: 3, jobs: ['status-sweeper', 'nominee-verification', 'unclaimed-sync'], description: 'Status sweeps, nominee verification alerts, unclaimed-asset search requests' },
  { name: 'family-jobs', service: 'family', port: 3206, pgPoolMax: 3, jobs: ['family-snapshot', 'ancestral-search'], description: 'Month-end family snapshots and the ancestral property search queue' },
]

/** The edge router's own port in split mode (the address the frontend already uses). */
export const EDGE_PORT = 3000

/** Env var holding an API service's base URL for the edge, e.g. SERVICE_URL_IDENTITY. */
export const serviceUrlVar = (name: string) => `SERVICE_URL_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

/** The API service that owns a request path, by longest matching prefix (null if none). */
export function ownerOf(path: string): ApiService | null {
  let best: ApiService | null = null
  let bestLen = -1
  for (const s of API_SERVICES) {
    for (const p of s.prefixes) {
      if ((path === p || path.startsWith(p + '/') || path.startsWith(p + '?')) && p.length > bestLen) {
        best = s
        bestLen = p.length
      }
    }
  }
  return best
}
