// Shared startup of the per-service entry points (src/entry/<service>.ts and edge.ts), which esbuild
// bundles into dist/services/<name>.js (npm run build:services). An entry registers ONE service's
// code catalog and runs only that service's roles, so its bundle holds that service's code plus the
// shared kit and nothing of any other service (tests/runtime/serviceBundles.test.ts checks this).
//
//   node dist/services/accounts.js                          api:accounts (the default role)
//   SERVICE=jobs:land-sync node dist/services/accounts.js   one of accounts' job groups
//   node dist/services/accounts.js --healthcheck            container HEALTHCHECK: exit 0 when the role's health URL answers 200
//
// Kit code: statically imports only pure modules (role, registry). Everything that opens a
// connection (telemetry, db, logger, processes) is imported after the role has set the pool size.
import type { FastifyInstance } from 'fastify'
import { parseRole, rawServiceValue, resolveRoleOrExit, validServiceValues, type Role } from '../runtime/role'
import { registerCatalog, type ServiceCatalog } from '../runtime/registry'

export interface EntryOptions {
  /** Service name (identity, accounts, ...) or `edge` */
  name: string
  /** Role used when SERVICE is unset */
  defaultRole: string
  /** Whether this bundle may run the role (a bundle never runs another service's roles) */
  accepts: (role: Role) => boolean
  /** The service's code, registered before anything starts (absent for the edge) */
  catalog?: ServiceCatalog
  start: (role: Role) => Promise<FastifyInstance | null | void>
}

/** Health path of a role, for the container HEALTHCHECK. */
export function healthPath(role: Role): string {
  return role.kind === 'jobs' ? '/health/live' : '/api/health/live'
}

async function healthcheck(opts: EntryOptions): Promise<never> {
  try {
    const role = parseRole(rawServiceValue() || opts.defaultRole)
    if (!opts.accepts(role)) throw new Error(`role ${role.label} does not belong to ${opts.name}`)
    const res = await fetch(`http://127.0.0.1:${role.port}${healthPath(role)}`, { signal: AbortSignal.timeout(4000) })
    process.exit(res.status === 200 ? 0 : 1)
  } catch {
    process.exit(1)
  }
}

export function bootEntry(opts: EntryOptions): void {
  if (process.argv.includes('--healthcheck')) {
    void healthcheck(opts)
    return
  }
  if (!process.env.SERVICE && !process.argv.some(a => a.startsWith('--service'))) process.env.SERVICE = opts.defaultRole
  if (opts.catalog) registerCatalog(opts.catalog)

  void (async () => {
    // Same order as index.ts: telemetry first (it instruments modules as they load), then .env,
    // then the role (which applies the pool size) before anything imports db/connection
    await import('../telemetry')
    await import('dotenv/config')
    const role = resolveRoleOrExit()
    if (!opts.accepts(role)) {
      console.error(`❌ The ${opts.name} bundle cannot run SERVICE=${role.label}. Valid here: ${validServiceValues().filter(v => opts.accepts(parseRole(v))).join(', ')}`)
      process.exit(1)
    }
    // Started by the supervisor with an IPC channel: on Windows signals cannot be caught, so a
    // 'shutdown' message asks for the graceful stop (see index.ts)
    process.on('message', (msg) => {
      if (msg === 'shutdown') (process as any).emit('SIGTERM', 'SIGTERM')
    })
    await opts.start(role)
  })().catch((err) => {
    console.error('Failed to start', err)
    process.exit(1)
  })
}
