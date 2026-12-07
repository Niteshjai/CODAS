// Starts the whole split topology as child processes of one parent: every API service, every job
// group, then the edge router on EDGE_PORT. `npm run dev:split` (tsx) and `npm run start:split`
// (node dist/). A crashed child is restarted with capped exponential backoff; the other children
// are untouched, which is the whole point. Ctrl+C / SIGTERM stops everything gracefully.
//
// Options (env):
//   SPLIT_SERVICES   comma list of API services to run (default: all)          e.g. identity,accounts
//   SPLIT_JOBS       comma list of job groups to run (default: all, "none")    e.g. alerts,classifier
//   SPLIT_EDGE       "false" to not start the edge (default: start it)
//   SPLIT_USE_BUNDLES  "1" to run the per-service esbuild bundles (dist/services/<name>.js, after
//                    npm run build:services) instead of src/index.ts: the processes the images run
//   SPLIT_SERVICE_DB_LOGINS  "1": each API service and job group connects to Postgres as its own
//                    restricted login svc_<service>_login (npm run db:service-logins), password
//                    from SVC_<SERVICE>_DB_PASSWORD, host/port/database from DATABASE_URL; the edge
//                    gets no DATABASE_URL. Default: every child uses DATABASE_URL as it is.
// Every child gets SERVICE, PORT and PG_POOL_MAX from serviceMap.ts; the edge gets
// SERVICE_URL_<NAME> for each API service.
import { spawn, type ChildProcess } from 'child_process'
import path from 'path'
import fs from 'fs'
import { randomBytes } from 'crypto'
import { API_SERVICES, JOB_GROUPS, EDGE_PORT, serviceUrlVar } from './serviceMap'
import { passwordEnvVar, serviceDatabaseUrl } from '../platform/serviceLogins'

export interface ChildSpec {
  name: string
  kind: 'api' | 'jobs' | 'edge'
  service: string
  port: number
  /** Bundle that runs this child in SPLIT_USE_BUNDLES mode (dist/services/<bundle>.js) */
  bundle: string
  env: Record<string, string>
}

export interface SupervisorOptions {
  services?: string[]
  jobs?: string[]
  edge?: boolean
  /** Where child output goes; default process.stdout/stderr with a name prefix */
  onLine?: (name: string, line: string, stream: 'stdout' | 'stderr') => void
  /** Called when a child exits (before any restart) */
  onExit?: (name: string, code: number | null, signal: string | null, willRestart: boolean) => void
  /** Called when a child (re)starts */
  onStart?: (name: string, pid: number) => void
}

export interface Supervisor {
  specs: ChildSpec[]
  pid(name: string): number | undefined
  /** Kills a child hard (simulates a crash); the supervisor restarts it unless stopped */
  kill(name: string): void
  stop(): Promise<void>
}

const BASE_BACKOFF_MS = 1000
const MAX_BACKOFF_MS = 30_000
const STABLE_AFTER_MS = 30_000
const STOP_GRACE_MS = 30_000

function list(raw: string | undefined, all: string[], label: string): string[] {
  if (raw === undefined || raw.trim() === '') return all
  if (raw.trim().toLowerCase() === 'none') return []
  const wanted = raw.split(',').map(s => s.trim()).filter(Boolean)
  const unknown = wanted.filter(w => !all.includes(w))
  if (unknown.length) throw new Error(`${label}: unknown ${unknown.join(', ')} (valid: ${all.join(', ')})`)
  return wanted
}

export function buildSpecs(opts: SupervisorOptions = {}, env: NodeJS.ProcessEnv = process.env): ChildSpec[] {
  // One secret for every child so services can call each other (signed service tokens)
  const internalSecret = env.INTERNAL_SERVICE_SECRET || randomBytes(32).toString('hex')
  const services = opts.services ?? list(env.SPLIT_SERVICES, API_SERVICES.map(s => s.name), 'SPLIT_SERVICES')
  const jobs = opts.jobs ?? list(env.SPLIT_JOBS, JOB_GROUPS.map(g => g.name), 'SPLIT_JOBS')
  const withEdge = opts.edge ?? (env.SPLIT_EDGE ?? 'true').toLowerCase() !== 'false'

  // API services sit behind the edge: one more proxy hop than the edge itself trusts
  const edgeHops = parseInt(env.TRUST_PROXY_HOPS || (env.NODE_ENV === 'production' ? '1' : '0'), 10) || 0

  // Restricted per-service logins, for verifying migration 059 locally (production gives each
  // container its own DATABASE_URL instead)
  const dbLogins = env.SPLIT_SERVICE_DB_LOGINS === '1'
  const dbEnv = (service: string): Record<string, string> => {
    if (!dbLogins) return {}
    const password = env[passwordEnvVar(service)]
    if (!env.DATABASE_URL) throw new Error('SPLIT_SERVICE_DB_LOGINS=1 needs DATABASE_URL (host, port and database for the service logins)')
    if (!password) throw new Error(`SPLIT_SERVICE_DB_LOGINS=1 needs ${passwordEnvVar(service)}`)
    return { DATABASE_URL: serviceDatabaseUrl(env.DATABASE_URL, service, password) }
  }

  const upstreams: Record<string, string> = {}
  for (const s of API_SERVICES) upstreams[serviceUrlVar(s.name)] = `http://127.0.0.1:${s.port}`

  const specs: ChildSpec[] = []
  for (const name of services) {
    const s = API_SERVICES.find(x => x.name === name)!
    specs.push({
      name: `api:${name}`, kind: 'api', service: `api:${name}`, port: s.port, bundle: name,
      env: { SERVICE: `api:${name}`, PORT: String(s.port), PG_POOL_MAX: String(s.pgPoolMax), TRUST_PROXY_HOPS: String(edgeHops + 1), INTERNAL_SERVICE_SECRET: internalSecret, ...upstreams, ...dbEnv(name) },
    })
  }
  for (const name of jobs) {
    const g = JOB_GROUPS.find(x => x.name === name)!
    specs.push({
      name: `jobs:${name}`, kind: 'jobs', service: `jobs:${name}`, port: g.port, bundle: g.service,
      env: { SERVICE: `jobs:${name}`, PORT: String(g.port), PG_POOL_MAX: String(g.pgPoolMax), INTERNAL_SERVICE_SECRET: internalSecret, ...upstreams, ...dbEnv(g.service) },
    })
  }
  if (withEdge) {
    specs.push({
      name: 'edge', kind: 'edge', service: 'edge', port: EDGE_PORT, bundle: 'edge',
      env: { SERVICE: 'edge', PORT: String(EDGE_PORT), INTERNAL_SERVICE_SECRET: internalSecret, ...upstreams, ...(dbLogins ? { DATABASE_URL: '' } : {}) },
    })
  }
  return specs
}

/**
 * The same runtime as this process: tsx on src/index.ts in dev, node on dist/index.js in prod; with
 * SPLIT_USE_BUNDLES=1 plain node on the child's own bundle, dist/services/<bundle>.js.
 */
function childCommand(spec: ChildSpec, useBundles: boolean): { cmd: string; args: string[] } {
  if (useBundles) {
    const bundle = path.resolve(__dirname, '..', '..', 'dist', 'services', `${spec.bundle}.js`)
    if (!fs.existsSync(bundle)) throw new Error(`SPLIT_USE_BUNDLES=1: ${bundle} not found (run npm run build:services)`)
    return { cmd: process.execPath, args: [bundle] }
  }
  const isTs = __filename.endsWith('.ts')
  const entry = path.resolve(__dirname, '..', isTs ? 'index.ts' : 'index.js')
  return { cmd: process.execPath, args: [...process.execArgv, entry] }
}

function pipeLines(stream: NodeJS.ReadableStream, emit: (line: string) => void): void {
  let buf = ''
  stream.setEncoding?.('utf8' as BufferEncoding)
  stream.on('data', (chunk: string) => {
    buf += chunk
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      emit(buf.slice(0, i).replace(/\r$/, ''))
      buf = buf.slice(i + 1)
    }
  })
  stream.on('end', () => { if (buf) emit(buf) })
}

export function startSupervisor(opts: SupervisorOptions = {}): Supervisor {
  const specs = buildSpecs(opts)
  const useBundles = ['1', 'true'].includes((process.env.SPLIT_USE_BUNDLES ?? '').toLowerCase())
  const commands = new Map(specs.map(s => [s.name, childCommand(s, useBundles)]))
  const width = Math.max(...specs.map(s => s.name.length), 4)
  const emitLine = opts.onLine ?? ((name, line, stream) => {
    (stream === 'stderr' ? process.stderr : process.stdout).write(`[${name.padEnd(width)}] ${line}\n`)
  })

  const children = new Map<string, ChildProcess>()
  const restartTimers = new Map<string, NodeJS.Timeout>()
  const failures = new Map<string, number>()
  let stopping = false

  const launch = (spec: ChildSpec): void => {
    const startedAt = Date.now()
    const { cmd, args } = commands.get(spec.name)!
    const child = spawn(cmd, args, {
      env: { ...process.env, ...spec.env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    })
    children.set(spec.name, child)
    if (child.pid) opts.onStart?.(spec.name, child.pid)
    pipeLines(child.stdout!, (l) => emitLine(spec.name, l, 'stdout'))
    pipeLines(child.stderr!, (l) => emitLine(spec.name, l, 'stderr'))
    child.on('error', (err) => emitLine(spec.name, `spawn error: ${err.message}`, 'stderr'))
    child.on('exit', (code, signal) => {
      if (children.get(spec.name) === child) children.delete(spec.name)
      if (stopping) { opts.onExit?.(spec.name, code, signal, false); return }
      // A child that ran a while before dying starts its backoff over
      const n = Date.now() - startedAt > STABLE_AFTER_MS ? 0 : (failures.get(spec.name) ?? 0)
      failures.set(spec.name, n + 1)
      const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** n)
      emitLine('supervisor', `${spec.name} exited (code ${code}, signal ${signal}); restarting in ${delay}ms`, 'stderr')
      opts.onExit?.(spec.name, code, signal, true)
      restartTimers.set(spec.name, setTimeout(() => { restartTimers.delete(spec.name); if (!stopping) launch(spec) }, delay))
    })
  }

  for (const spec of specs) launch(spec)

  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    for (const t of restartTimers.values()) clearTimeout(t)
    restartTimers.clear()
    await Promise.all([...children.values()].map((child) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      const force = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, STOP_GRACE_MS)
      child.once('exit', () => { clearTimeout(force); resolve() })
      // A message works on Windows, where signals cannot be caught; index.ts turns it into SIGTERM
      try { if (child.connected) child.send('shutdown') } catch { /* channel closed */ }
      if (process.platform !== 'win32') child.kill('SIGTERM')
    })))
  }

  return {
    specs,
    pid: (name) => children.get(name)?.pid,
    kill: (name) => { try { children.get(name)?.kill('SIGKILL') } catch { /* already gone */ } },
    stop,
  }
}

if (require.main === module) {
  let sup: Supervisor
  try {
    sup = startSupervisor()
  } catch (err) {
    console.error((err as Error).message)
    process.exit(1)
  }
  console.log(`[supervisor] starting ${sup.specs.length} processes: ${sup.specs.map(s => `${s.name}:${s.port}`).join(', ')}`)
  const shutdown = (signal: string) => {
    console.log(`[supervisor] ${signal}: stopping all processes`)
    void sup.stop().then(() => process.exit(0))
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}
