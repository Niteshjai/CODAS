// Which role this process plays (SERVICE env var or --service=<x> argv). Pure and dependency-free
// (only the topology data) so the logger, the dispatcher in index.ts and the supervisor can all
// import it before anything opens a connection.
import { API_SERVICES, JOB_GROUPS, EDGE_PORT, type ApiService, type JobGroup } from './serviceMap'

export type Role =
  | { kind: 'all'; label: 'all'; port: number; pgPoolMax?: undefined }
  | { kind: 'edge'; label: 'edge'; port: number; pgPoolMax?: undefined }
  | { kind: 'api'; label: string; name: string; service: ApiService; port: number; pgPoolMax: number }
  | { kind: 'jobs'; label: string; name: string; group: JobGroup; port: number; pgPoolMax: number }

/** All values SERVICE accepts, for error messages and docs. */
export function validServiceValues(): string[] {
  return ['all', 'edge', ...API_SERVICES.map(s => `api:${s.name}`), ...JOB_GROUPS.map(g => `jobs:${g.name}`)]
}

/** Parses a SERVICE value. Throws on unknown values. Empty/undefined means `all`. */
export function parseRole(raw: string | undefined): Role {
  const value = (raw ?? '').trim() || 'all'
  const defaultPort = parseInt(process.env.PORT || '3000', 10)
  if (value === 'all') return { kind: 'all', label: 'all', port: defaultPort }
  if (value === 'edge') return { kind: 'edge', label: 'edge', port: parseInt(process.env.PORT || String(EDGE_PORT), 10) }
  const [kind, name] = value.split(':')
  if (kind === 'api') {
    const service = API_SERVICES.find(s => s.name === name)
    if (service) {
      return { kind: 'api', label: value, name: service.name, service, port: parseInt(process.env.PORT || String(service.port), 10), pgPoolMax: service.pgPoolMax }
    }
  }
  if (kind === 'jobs') {
    const group = JOB_GROUPS.find(g => g.name === name)
    if (group) {
      return { kind: 'jobs', label: value, name: group.name, group, port: parseInt(process.env.PORT || String(group.port), 10), pgPoolMax: group.pgPoolMax }
    }
  }
  throw new Error(`Invalid SERVICE "${value}". Valid values: ${validServiceValues().join(', ')}`)
}

/** The raw SERVICE value: --service=<x> / --service <x> argv wins over the env var. */
export function rawServiceValue(argv: string[] = process.argv, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--service=')) return a.slice('--service='.length)
    if (a === '--service' && argv[i + 1]) return argv[i + 1]
  }
  return env.SERVICE
}

/**
 * True when this process runs every service (SERVICE / --service unset, empty or `all`): every
 * internal call is then dispatched in-process, so no shared INTERNAL_SERVICE_SECRET is needed.
 */
export function isAllInOneProcess(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): boolean {
  const role = (rawServiceValue(argv, env) ?? '').trim()
  return role === '' || role === 'all'
}

let cached: Role | null = null

/**
 * This process's role. Never throws: an invalid value yields `all` here so the logger can always
 * be built; the dispatcher validates strictly with {@link resolveRoleOrExit}.
 */
export function getRole(): Role {
  if (cached) return cached
  try {
    cached = parseRole(rawServiceValue())
  } catch {
    cached = parseRole('all')
  }
  return cached
}

/**
 * Validates SERVICE strictly (exit 1 with the valid values on a typo), exports it to the env so
 * env.ts and child code see the same value, and applies the role's Postgres pool size unless
 * PG_POOL_MAX is already set. Call before anything imports db/connection.
 */
export function resolveRoleOrExit(): Role {
  let role: Role
  try {
    role = parseRole(rawServiceValue())
  } catch (err) {
    console.error(`❌ ${(err as Error).message}`)
    process.exit(1)
  }
  cached = role
  process.env.SERVICE = role.label
  if (role.pgPoolMax && !process.env.PG_POOL_MAX) process.env.PG_POOL_MAX = String(role.pgPoolMax)
  return role
}

/** Test hook */
export function resetRoleCache(): void {
  cached = null
}
