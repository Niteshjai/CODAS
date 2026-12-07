// Event subscriptions of each service, started by the processes that host the service.
//
// A service declares its consumers in runtime/catalog.ts (EVENT_SUBSCRIPTIONS), lazily, like its
// routes and jobs. runApi starts them after the outbox relay: `all` starts every service's
// consumers, `api:<name>` only its own. Each spec becomes one `subscribe()` (consumer group
// `<service>.<consumer>`, inbox dedupe in `<service>.inbox_events`, see eventConsumer.ts).
import type { Pool } from 'pg'
import { subscribe, type SubscribeOptions, type EventService } from './events'
import { logger } from '../utils/logger'

/** One consumer of one service: what `subscribe()` takes, minus the connection details. */
export type SubscriptionSpec = Omit<SubscribeOptions, 'redis'>

/** Lazy loaders of a service's subscriptions (each imports only its own module). */
export type SubscriptionLoader = () => Promise<SubscriptionSpec | SubscriptionSpec[]>

/**
 * Starts the subscriptions of `services`. A loader or subscribe that fails is logged and skipped,
 * so one broken consumer cannot stop the others. Returns a stop function for all of them.
 */
export async function startSubscriptions(
  pool: Pool,
  services: readonly EventService[],
  catalog: Partial<Record<EventService, SubscriptionLoader[]>>,
): Promise<{ started: string[]; stop: () => Promise<void> }> {
  const stops: Array<() => Promise<void>> = []
  const started: string[] = []
  for (const service of services) {
    for (const load of catalog[service] ?? []) {
      let specs: SubscriptionSpec[] = []
      try {
        const loaded = await load()
        specs = Array.isArray(loaded) ? loaded : [loaded]
      } catch (err) {
        logger.error('Event subscription failed to load', { service, error: (err as Error).message })
        continue
      }
      for (const spec of specs) {
        if (spec.service !== service) {
          logger.error('Event subscription declared under the wrong service', { service, declared: spec.service, consumer: spec.consumer })
          continue
        }
        try {
          stops.push(await subscribe(pool, spec))
          started.push(`${spec.service}.${spec.consumer}`)
        } catch (err) {
          logger.error('Event subscription failed to start', { service, consumer: spec.consumer, error: (err as Error).message })
        }
      }
    }
  }
  if (started.length) logger.info('Event subscriptions started', { subscriptions: started })
  return {
    started,
    stop: async () => { await Promise.allSettled(stops.map(s => s())) },
  }
}
