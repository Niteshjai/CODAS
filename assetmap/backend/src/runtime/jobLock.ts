// Cross-process mutual exclusion on Redis (SET NX PX with a token-checked release), so that
// scheduled jobs run once per tick even when a job group runs as two replicas, and so that work
// serialised per key (spend analysis per user) stays serialised across processes.
//
// When Redis is unavailable (MOCK_MODE, development without Redis) or errors, the work runs locally
// without the lock and that is logged: a job that skips its tick is worse than a duplicate in the
// single-process setups where this happens.
import { randomBytes } from 'crypto'
import { redis, useMemoryStore } from '../db/connection'
import { logger } from '../utils/logger'

const KEY_PREFIX = 'lock:'

// Delete only if the value is still our token (the lock may have expired and been taken by another)
const RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`
// Re-arm the TTL only while we still own the lock
const EXTEND_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end`

const newToken = () => `${process.pid}:${randomBytes(12).toString('hex')}`

/** Takes the lock if free. Returns the owner token, or null when someone else holds it. Throws on Redis errors. */
export async function acquireLock(name: string, ttlMs: number): Promise<string | null> {
  const token = newToken()
  const ok = await redis.set(KEY_PREFIX + name, token, 'PX', ttlMs, 'NX')
  return ok === 'OK' ? token : null
}

/** Releases the lock only if `token` still owns it. Returns whether it was released. */
export async function releaseLock(name: string, token: string): Promise<boolean> {
  const n = await redis.eval(RELEASE_LUA, 1, KEY_PREFIX + name, token)
  return Number(n) === 1
}

/** Extends the lock's TTL if `token` still owns it. */
export async function extendLock(name: string, token: string, ttlMs: number): Promise<boolean> {
  const n = await redis.eval(EXTEND_LUA, 1, KEY_PREFIX + name, token, ttlMs)
  return Number(n) === 1
}

export type ExclusiveResult<T> = { ran: true; value: T } | { ran: false }

export interface ExclusiveOptions {
  /**
   * After fn finishes, keep the lock for this long instead of deleting it. Scheduled jobs use it so
   * a second replica whose tick fires a moment after the first finished does not run it again.
   */
  cooldownMs?: number
}

function usingLocalFallback(): boolean {
  return useMemoryStore() || redis.status !== 'ready'
}

/** Keeps the lock alive while fn runs (it may outlast ttlMs); a crash lets it expire. */
function startHeartbeat(name: string, token: string, ttlMs: number): () => void {
  const timer = setInterval(() => {
    extendLock(name, token, ttlMs).catch((err) =>
      logger.warn('[JobLock] Could not extend lock', { name, error: (err as Error).message }))
  }, Math.max(1000, Math.floor(ttlMs / 3)))
  timer.unref()
  return () => clearInterval(timer)
}

async function finish(name: string, token: string, cooldownMs: number): Promise<void> {
  try {
    if (cooldownMs > 0) {
      // Keep it, with the cooldown as TTL, but only if it is still ours
      await extendLock(name, token, cooldownMs)
    } else {
      await releaseLock(name, token)
    }
  } catch (err) {
    logger.warn('[JobLock] Could not release lock (it will expire on its own)', { name, error: (err as Error).message })
  }
}

/**
 * Runs fn only if no other process holds the lock `name`. Returns `{ ran: false }` when another
 * process does. `ttlMs` is how long a crashed holder blocks others; a live holder extends it.
 */
export async function runExclusive<T>(
  name: string, ttlMs: number, fn: () => Promise<T>, opts: ExclusiveOptions = {},
): Promise<ExclusiveResult<T>> {
  if (usingLocalFallback()) {
    logger.info('[JobLock] Redis unavailable, running without a distributed lock', { name })
    return { ran: true, value: await fn() }
  }
  let token: string | null
  try {
    token = await acquireLock(name, ttlMs)
  } catch (err) {
    logger.warn('[JobLock] Redis error acquiring lock, running without it', { name, error: (err as Error).message })
    return { ran: true, value: await fn() }
  }
  if (!token) {
    logger.info('[JobLock] Another process is running this job, skipping', { name })
    return { ran: false }
  }
  const stopHeartbeat = startHeartbeat(name, token, ttlMs)
  try {
    return { ran: true, value: await fn() }
  } finally {
    stopHeartbeat()
    await finish(name, token, opts.cooldownMs ?? 0)
  }
}

/**
 * Like runExclusive but waits for the holder instead of skipping: fn runs after the previous
 * holder finishes (or after maxWaitMs, when it runs anyway rather than failing the caller).
 */
export async function runSerialised<T>(
  name: string, ttlMs: number, fn: () => Promise<T>,
  opts: { maxWaitMs?: number; pollMs?: number } = {},
): Promise<T> {
  if (usingLocalFallback()) return fn()
  const maxWaitMs = opts.maxWaitMs ?? ttlMs
  const pollMs = opts.pollMs ?? 250
  const deadline = Date.now() + maxWaitMs
  let token: string | null = null
  try {
    while (!(token = await acquireLock(name, ttlMs))) {
      if (Date.now() >= deadline) {
        logger.warn('[JobLock] Gave up waiting for lock, running anyway', { name, waitedMs: maxWaitMs })
        return await fn()
      }
      await new Promise((r) => setTimeout(r, pollMs))
    }
  } catch (err) {
    logger.warn('[JobLock] Redis error acquiring lock, running without it', { name, error: (err as Error).message })
    return fn()
  }
  const stopHeartbeat = startHeartbeat(name, token, ttlMs)
  try {
    return await fn()
  } finally {
    stopHeartbeat()
    await finish(name, token, 0)
  }
}

/**
 * Wraps a cron handler so each tick runs once across replicas. A 2 minute cooldown covers clock
 * skew between replicas; ttl bounds how long a crashed holder blocks the next tick.
 */
export function cronExclusive(name: string, fn: () => Promise<void>, ttlMs = 60 * 60 * 1000): () => Promise<void> {
  return async () => {
    try {
      await runExclusive(`cron:${name}`, ttlMs, fn, { cooldownMs: 2 * 60 * 1000 })
    } catch (err) {
      // fn's own errors are logged by the handlers; this only guards against an unhandled rejection
      logger.error('[JobLock] Scheduled job threw', { name, error: (err as Error).message })
    }
  }
}
