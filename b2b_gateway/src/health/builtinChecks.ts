import type { Pool } from 'pg'
import type { Redis } from 'ioredis'
import { registerHealthCheck, type HealthCheck } from './checks.js'
import { jobQueueCheck, webhookQueueCheck } from './queueChecks.js'
import { registerStatementChecks } from './statementChecks.js'

// The newest backend migration this gateway build depends on. Bump it whenever a phase adds a
// migration the gateway code reads or writes, so a deploy against an un-migrated database
// reports unhealthy instead of failing request by request.
export const REQUIRED_MIGRATION = '066'

export function databaseCheck(pool: Pool): HealthCheck {
  return {
    name: 'database',
    critical: true,
    description: 'PostgreSQL answers a query',
    run: async () => {
      await pool.query('SELECT 1')
      return { status: 'pass' }
    },
  }
}

export function redisCheck(redis: Redis): HealthCheck {
  return {
    name: 'redis',
    critical: true,
    description: 'Redis answers PING (rate limits, key cache, webhook queue)',
    run: async () => {
      const pong = await redis.ping()
      return pong === 'PONG' ? { status: 'pass' } : { status: 'fail', detail: `unexpected reply ${pong}` }
    },
  }
}

export function schemaVersionCheck(pool: Pool, required = REQUIRED_MIGRATION): HealthCheck {
  return {
    name: 'schema_version',
    critical: true,
    description: `Migration ${required} (or later) has been applied`,
    run: async () => {
      const exists = await pool.query(`SELECT to_regclass('public._migrations_tracker') AS t`)
      if (!exists.rows[0].t) {
        return { status: 'fail', detail: '_migrations_tracker is missing: run the migration runner (assetmap/backend: npm run migrate)' }
      }
      const r = await pool.query(
        `SELECT max(filename) AS latest, bool_or(filename LIKE $1 || '\\_%') AS has_required FROM public._migrations_tracker`,
        [required]
      )
      const { latest, has_required } = r.rows[0]
      return has_required
        ? { status: 'pass', detail: `latest ${latest}` }
        : { status: 'fail', detail: `migration ${required} not applied (latest: ${latest ?? 'none'})` }
    },
  }
}

/**
 * Row-level security is only enforced for roles that are neither superuser nor BYPASSRLS, and
 * not the owner of the tables (unless FORCE ROW LEVEL SECURITY is set). Phase 0: a warning.
 * From Phase 1 the gateway connects as the dedicated b2b_app role and this becomes critical.
 */
export function rlsRoleCheck(pool: Pool): HealthCheck {
  return {
    name: 'db_role_rls',
    critical: false,
    description: 'The database role cannot bypass row-level security',
    run: async () => {
      const r = await pool.query(
        `SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      )
      const { role, rolsuper, rolbypassrls } = r.rows[0]
      if (rolsuper || rolbypassrls) {
        return { status: 'warn', detail: `role "${role}" ${rolsuper ? 'is a superuser' : 'has BYPASSRLS'}: row-level security is not enforced for this connection` }
      }
      return { status: 'pass', detail: `role "${role}"` }
    },
  }
}

export function registerBuiltinChecks(deps: { pool: Pool; redis: Redis; includePlatformChecks?: boolean }): void {
  registerHealthCheck(databaseCheck(deps.pool))
  registerHealthCheck(redisCheck(deps.redis))
  registerHealthCheck(schemaVersionCheck(deps.pool))
  registerHealthCheck(rlsRoleCheck(deps.pool))
  registerHealthCheck(jobQueueCheck(deps.pool))
  registerHealthCheck(webhookQueueCheck(deps.pool))
  registerStatementChecks({ pool: deps.pool, redis: deps.redis, includePlatformChecks: deps.includePlatformChecks ?? false })
}
