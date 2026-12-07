// The composite code catalog: registers every service's catalog (runtime/services/<service>.ts) so
// one process can host any role. Used by index.ts (`SERVICE=all`, tsx and the all-in-one dist) and
// by the tests. A per-service bundle does NOT import this file: its entry (src/entry/<service>.ts)
// registers only its own catalog, which is what keeps other services' code out of the bundle.
// Every entry is lazy: importing this file loads no route, worker or database module.
import { API_SERVICES, JOBS, type JobName } from './serviceMap'
import { registerCatalog, registeredServices, startJobs, ensureMockUser, registerServiceRoutes, eventSubscriptions, type RouteModule, type JobStarter, type Register } from './registry'
import { catalog as identity } from './services/identity'
import { catalog as accounts } from './services/accounts'
import { catalog as spend } from './services/spend'
import { catalog as legacy } from './services/legacy'
import { catalog as family } from './services/family'
import { catalog as commerce } from './services/commerce'
import type { EventService } from '../platform/events'
import type { SubscriptionLoader } from '../platform/subscriptions'

export type { RouteModule }

export const SERVICE_CATALOGS = { identity, accounts, spend, legacy, family, commerce } as const
for (const c of Object.values(SERVICE_CATALOGS)) registerCatalog(c)

/** Route modules of each API service, in registration order (assets before land: same prefix). */
export const API_ROUTE_MODULES: Record<string, RouteModule[]> =
  Object.fromEntries(Object.values(SERVICE_CATALOGS).map(c => [c.service, c.routes]))

/** Internal (/internal/<service>/*) route registrars of each service, lazy like the public routes. */
export const INTERNAL_ROUTE_MODULES: Record<string, Register[]> =
  Object.fromEntries(Object.values(SERVICE_CATALOGS).map(c => [c.service, c.internalRoutes]))

/** Event consumers of each service (platform/subscriptions.ts). */
export const EVENT_SUBSCRIPTIONS = eventSubscriptions() as Record<EventService, SubscriptionLoader[]>

/** Lazy starters for background jobs: each imports only its own worker module. */
export const JOB_STARTERS = Object.fromEntries(
  Object.values(SERVICE_CATALOGS).flatMap(c => Object.entries(c.jobs).map(([id, spec]) => [id, spec!.start])),
) as Record<JobName, JobStarter>

/** All API service names, for `services: 'all'`. */
export const ALL_API_SERVICES: string[] = API_SERVICES.map(s => s.name)

export { startJobs, ensureMockUser, registerServiceRoutes, registeredServices }
export const ALL_JOBS: readonly JobName[] = JOBS
