import { redis } from './redis.js'

// The shared ioredis client is configured for BullMQ (maxRetriesPerRequest: null), so a command
// waits forever while Redis is down. Request-path cache lookups must not: give them a short
// deadline and let callers fall back to Postgres.
export const REDIS_DEADLINE_MS = 300

export async function withRedisDeadline<T>(op: () => Promise<T>, ms = REDIS_DEADLINE_MS): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      op(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms) }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export { redis }
