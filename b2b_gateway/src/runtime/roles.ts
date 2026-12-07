// Process roles (ADR 0013). One codebase, several separately runnable processes, so a crash or
// overload in the console or the workers cannot take down the partner API.
import type { RouteGroup } from '../app.js'

export const ROLES = ['all', 'api', 'console', 'worker'] as const
export type GatewayRole = typeof ROLES[number]

export interface RoleSpec {
  /** Route groups the HTTP server registers; empty for the worker (health only) */
  routes: readonly RouteGroup[]
  /** Serve the public /status page from this role */
  statusPage: boolean
  /** Start the BullMQ deletion worker, the Postgres pack/webhook worker, the account-erasure consumer and the orphan-consent sweep */
  workers: boolean
  /** Whether this role needs JWT_SECRET (only the legacy routes sign tokens) */
  needsJwtSecret: boolean
  portEnv: string
  defaultPort: number
}

export const ROLE_TABLE: Record<GatewayRole, RoleSpec> = {
  all:     { routes: ['v1', 'legacy', 'console', 'docs'], statusPage: true,  workers: true,  needsJwtSecret: true,  portEnv: 'GATEWAY_PORT',       defaultPort: 3001 },
  api:     { routes: ['v1', 'legacy', 'docs'],            statusPage: true,  workers: false, needsJwtSecret: true,  portEnv: 'GATEWAY_PORT',       defaultPort: 3001 },
  console: { routes: ['console'],                         statusPage: false, workers: false, needsJwtSecret: false, portEnv: 'CONSOLE_PORT',       defaultPort: 3002 },
  worker:  { routes: [],                                  statusPage: false, workers: true,  needsJwtSecret: false, portEnv: 'WORKER_HEALTH_PORT', defaultPort: 3003 },
}

/** Validates a role name; an unknown value throws so a typo never silently runs the wrong role. */
export function parseRole(value: string | undefined | null): GatewayRole {
  const v = (value ?? '').trim()
  if (v === '') return 'all'
  if ((ROLES as readonly string[]).includes(v)) return v as GatewayRole
  throw new Error(`Unknown GATEWAY_ROLE "${v}" (expected one of: ${ROLES.join(', ')})`)
}

/** Role from `--role=<name>` (cross-platform alternative to an env var) or GATEWAY_ROLE. */
export function resolveRole(argv: readonly string[], env: NodeJS.ProcessEnv): GatewayRole {
  const arg = argv.find(a => a.startsWith('--role='))
  return parseRole(arg ? arg.slice('--role='.length) : env.GATEWAY_ROLE)
}

export function rolePort(role: GatewayRole, env: NodeJS.ProcessEnv): number {
  const spec = ROLE_TABLE[role]
  const port = Number(env[spec.portEnv] ?? spec.defaultPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${spec.portEnv} must be a port number`)
  return port
}

export interface ShutdownSteps {
  /** Each step is optional: it runs only if this process created the piece */
  app?: { close: () => Promise<unknown> }
  packWorker?: { close: () => Promise<void> }
  deletionWorker?: { close: () => Promise<void> }
  userErasure?: { close: () => Promise<void> }
  orphanSweep?: { close: () => Promise<void> }
  closeDeletionQueue?: () => Promise<void>
  closeB2BPools?: () => Promise<void>
  endPool?: () => Promise<void>
  quitRedis?: () => Promise<unknown>
}

/**
 * Closes everything in a fixed order: stop taking requests, let in-flight jobs finish, close the
 * queue, then the pools (closeB2BPools flushes the batched API-call meter first), then Redis.
 * Returns the names of the steps that ran, in order. A failing step never stops the next.
 */
export async function runShutdown(s: ShutdownSteps): Promise<string[]> {
  const ran: string[] = []
  const step = async (name: string, fn?: () => Promise<unknown>) => {
    if (!fn) return
    ran.push(name)
    await fn().catch(() => {})
  }
  await step('app', s.app && (() => s.app!.close()))
  await step('packWorker', s.packWorker && (() => s.packWorker!.close()))
  await step('deletionWorker', s.deletionWorker && (() => s.deletionWorker!.close()))
  await step('orphanSweep', s.orphanSweep && (() => s.orphanSweep!.close()))
  await step('userErasure', s.userErasure && (() => s.userErasure!.close()))
  await step('deletionQueue', s.closeDeletionQueue)
  await step('b2bPools', s.closeB2BPools)
  await step('pool', s.endPool)
  await step('redis', s.quitRedis)
  return ran
}
