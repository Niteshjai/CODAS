// When did the retention sweep last finish successfully? Recorded in Redis, not Postgres: it is operational state, not
// tenant data, a restart of Redis only turns the health check into a warning until the next sweep (every 15 minutes), and no migration is needed.
// Redis is imported lazily: modules that only need the key name or the pure helpers must not open a connection.

export const RETENTION_SWEEP_KEY = 'b2b:statements:retention:last_sweep'

export async function recordRetentionSweep(now = new Date()): Promise<void> {
  try {
    const { redis } = await import('../db/redis.js')
    await redis.set(RETENTION_SWEEP_KEY, now.toISOString())
  } catch { /* observability only: never fail a sweep because the marker could not be written */ }
}

export async function lastRetentionSweep(redis: { get(key: string): Promise<string | null> }): Promise<Date | null> {
  const v = await redis.get(RETENTION_SWEEP_KEY)
  const d = v ? new Date(v) : null
  return d && !Number.isNaN(d.getTime()) ? d : null
}
