// The lazy code registry of one process. Each service describes its code in a ServiceCatalog
// (src/runtime/services/<service>.ts): route modules, internal routes, event consumers, jobs and
// startup hooks, every one a lazy loader. A process registers the catalogs it hosts and the rest
// of the runtime (httpApp, processes) asks this registry, so it never names another service:
//   - runtime/catalog.ts registers all six (index.ts, `SERVICE=all`, the supervisor in tsx mode, tests)
//   - src/entry/<service>.ts registers exactly one, so the per-service bundle contains only that
//     service's code plus the shared kit (see docs/service-architecture.md, "One bundle per service")
// This file is shared kit: it must not import any service's code.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { API_SERVICES, type JobName } from './serviceMap'
import type { EventService } from '../platform/events'
import type { SubscriptionLoader } from '../platform/subscriptions'

export type Register = (app: FastifyInstance) => Promise<void>

export interface RouteModule {
  /** Source file under src/ (for the ownership test) */
  module: string
  /** Prefix passed to register; undefined when the plugin declares its own prefixes inside */
  prefix?: string
  register: Register
}

export const plugin = (module: string, load: () => Promise<any>, pick: string, prefix?: string): RouteModule => ({
  module,
  prefix,
  register: async (app) => {
    const mod = await load()
    await app.register(mod[pick], { ...(prefix ? { prefix } : {}) })
  },
})

export type JobStarter = (pool: Pool) => Promise<unknown> | unknown

export interface JobSpec {
  /** Source file under src/ that implements the job (the ownership test checks its owner) */
  module: string
  start: JobStarter
}

export interface ServiceCatalog {
  service: EventService
  /** Route modules in registration order (assets before land: same prefix) */
  routes: RouteModule[]
  /** /internal/<service>/* registrars, next to the health route */
  internalRoutes: Register[]
  /** Event consumers (platform/subscriptions.ts); each spec's `service` must be this service */
  subscriptions: SubscriptionLoader[]
  /** Background jobs this service owns; JOB_GROUPS[].service says which process runs them */
  jobs: Partial<Record<JobName, JobSpec>>
  /** MOCK_MODE startup hook (identity owns the users table, so only identity has one) */
  ensureMockUser?: (pool: Pool) => Promise<void>
}

const catalogs = new Map<string, ServiceCatalog>()

export function registerCatalog(c: ServiceCatalog): void {
  catalogs.set(c.service, c)
}

/** Test hook */
export function resetCatalogs(): void {
  catalogs.clear()
}

/** Names of the registered services, in serviceMap order. */
export function registeredServices(): string[] {
  return API_SERVICES.map(s => s.name).filter(n => catalogs.has(n))
}

export function catalogOf(service: string): ServiceCatalog {
  const c = catalogs.get(service)
  if (!c) {
    throw new Error(`Service "${service}" is not part of this process's code (registered: ${registeredServices().join(', ') || 'none'})`)
  }
  return c
}

/** Registers the routes of the given services (each must be registered). */
export async function registerServiceRoutes(app: FastifyInstance, services: string[]): Promise<void> {
  for (const name of services) {
    for (const m of catalogOf(name).routes) await m.register(app)
  }
}

/** Internal route registrars of a service (empty for one that is not registered here). */
export function internalRoutesOf(service: string): Register[] {
  return catalogs.get(service)?.internalRoutes ?? []
}

/** Event consumers of every registered service, keyed like platform/subscriptions expects. */
export function eventSubscriptions(): Partial<Record<EventService, SubscriptionLoader[]>> {
  const out: Partial<Record<EventService, SubscriptionLoader[]>> = {}
  for (const c of catalogs.values()) out[c.service] = c.subscriptions
  return out
}

/** The starter of a job, from whichever registered service owns it. */
export function jobSpec(id: JobName): JobSpec | undefined {
  for (const c of catalogs.values()) if (c.jobs[id]) return c.jobs[id]
  return undefined
}

/** MOCK_MODE: ensure the fixed mock user exists, when this process hosts identity. */
export async function ensureMockUser(pool: Pool): Promise<void> {
  await catalogs.get('identity')?.ensureMockUser?.(pool)
}

/**
 * Starts jobs one by one. A job whose module fails to load or start (or that this process has no
 * code for) is logged and skipped, so one broken job cannot stop the others in its group. Returns
 * the ids that started.
 */
export async function startJobs(
  jobs: readonly JobName[], pool: Pool, log: (msg: string, meta?: Record<string, unknown>) => void,
): Promise<JobName[]> {
  const started: JobName[] = []
  for (const id of jobs) {
    try {
      const spec = jobSpec(id)
      if (!spec) throw new Error('no code for this job in this process')
      await spec.start(pool)
      started.push(id)
    } catch (err) {
      log(`Job ${id} failed to start`, { error: (err as Error).message })
    }
  }
  return started
}
