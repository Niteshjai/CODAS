import { redis, withRedisDeadline } from '../db/redisSafe.js'
import type { TenantContext } from './context.js'

// Tenant-scoped Redis cache. Every key is namespaced by org and environment, so one tenant can
// never read another's entry, and a sandbox entry can never satisfy a production read. Keys are
// restricted to a safe alphabet so a caller-supplied part cannot escape its namespace.
// Failures degrade to a cache miss: Redis being down must not fail a request.

const KEY_PART = /^[A-Za-z0-9._-]{1,128}$/

export class CacheKeyError extends Error {
  constructor() { super('Invalid cache key'); this.name = 'CacheKeyError' }
}

export function tenantKey(ctx: TenantContext, key: string): string {
  if (!KEY_PART.test(key)) throw new CacheKeyError()
  return `b2b:t:${ctx.orgId}:${ctx.environment}:${key}`
}

export const tenantCache = {
  async get<T>(ctx: TenantContext, key: string): Promise<T | null> {
    const raw = await withRedisDeadline(() => redis.get(tenantKey(ctx, key)))
    if (!raw) return null
    try { return JSON.parse(raw) as T } catch { return null }
  },

  async set(ctx: TenantContext, key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await withRedisDeadline(() => redis.set(tenantKey(ctx, key), JSON.stringify(value), 'EX', Math.max(1, Math.floor(ttlSeconds))))
  },

  async del(ctx: TenantContext, key: string): Promise<void> {
    await withRedisDeadline(() => redis.del(tenantKey(ctx, key)))
  },
}

/** Drop every cached entry of an organisation, in both environments (suspension, erasure). */
export async function clearOrgCache(orgId: string): Promise<number> {
  let removed = 0
  let cursor = '0'
  do {
    const res = await withRedisDeadline(() => redis.scan(cursor, 'MATCH', `b2b:t:${orgId}:*`, 'COUNT', 500), 2000)
    if (!res) break
    cursor = res[0]
    if (res[1].length) removed += (await withRedisDeadline(() => redis.del(...res[1]), 2000)) ?? 0
  } while (cursor !== '0')
  return removed
}
