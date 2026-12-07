// End-to-end check of the split topology (`npm run verify:split`).
//
// Starts the supervisor topology (or attaches to a running one with VERIFY_ATTACH=1, in which case
// the kill/recovery phases are skipped because the processes are not ours to kill), then checks:
//   1. every API service answers /api/health directly, every job group /health, the edge /api/health
//   2. through the edge, a representative unauthenticated route of each service returns that
//      service's own JSON response (not 404 / 502 / 503)
//   3. kill the family service: the edge answers its routes with a fast 503 JSON envelope while
//      identity / accounts / spend routes keep working
//   4. the family service comes back (the supervisor restarts it) and its routes work again
//   5. kill the spend job group (spend-alerts + classifier): every API service is unaffected, and the group comes back
// Prints a PASS/FAIL table; exits 1 if anything failed.
import { startSupervisor, type Supervisor } from './supervisor'
import { randomBytes } from 'crypto'
import { API_SERVICES, JOB_GROUPS, EDGE_PORT } from './serviceMap'
import { signServiceToken } from '../platform/serviceToken'

// --bundles: run the per-service esbuild bundles (dist/services/*.js) instead of tsx on src/
if (process.argv.includes('--bundles')) process.env.SPLIT_USE_BUNDLES = '1'

const EDGE = process.env.VERIFY_EDGE_URL || `http://127.0.0.1:${EDGE_PORT}`
const ATTACH = process.env.VERIFY_ATTACH === '1'
const STARTUP_TIMEOUT_MS = parseInt(process.env.VERIFY_STARTUP_TIMEOUT_MS || '240000', 10)
const RECOVERY_TIMEOUT_MS = parseInt(process.env.VERIFY_RECOVERY_TIMEOUT_MS || '120000', 10)
const FAST_503_MS = 3000

// One unauthenticated, read-only route per service. They are auth-gated, so the expected answer
// is a 401 with the standard JSON envelope; anything the service itself answers in 2xx/4xx counts.
const PROBES: Array<{ service: string; path: string }> = [
  { service: 'identity', path: '/api/auth/me' },
  { service: 'accounts', path: '/api/assets/summary' },
  { service: 'spend', path: '/api/spend/status' },
  { service: 'legacy', path: '/api/estate' },
  { service: 'family', path: '/api/family/vault' },
  { service: 'commerce', path: '/api/plans/status' },
]

interface Row { check: string; pass: boolean | 'skip'; detail: string }
const rows: Row[] = []
const record = (check: string, pass: boolean | 'skip', detail = '') => { rows.push({ check, pass, detail }) }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function get(url: string, timeoutMs = 8000): Promise<{ status: number; body: any; ms: number } | { error: string; ms: number }> {
  return getWith(url, {}, timeoutMs)
}

async function getWith(url: string, headers: Record<string, string>, timeoutMs = 8000): Promise<{ status: number; body: any; ms: number } | { error: string; ms: number }> {
  const t0 = Date.now()
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    const text = await res.text()
    let body: any = null
    try { body = JSON.parse(text) } catch { /* not JSON */ }
    return { status: res.status, body, ms: Date.now() - t0 }
  } catch (err) {
    return { error: (err as Error).message, ms: Date.now() - t0 }
  }
}

const isEnvelope = (b: any) => b && typeof b === 'object' && typeof b.success === 'boolean'

async function waitFor(label: string, fn: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await sleep(1000)
  }
  return false
}

const apiUrl = (name: string) => `http://127.0.0.1:${API_SERVICES.find(s => s.name === name)!.port}`
const jobUrl = (name: string) => `http://127.0.0.1:${JOB_GROUPS.find(g => g.name === name)!.port}`

async function healthy(url: string): Promise<boolean> {
  const r = await get(url, 3000)
  return !('error' in r) && r.status === 200
}

/** The edge's answer for a probe, judged as "the owning service answered itself". */
async function probeThroughEdge(p: { service: string; path: string }): Promise<{ ok: boolean; detail: string }> {
  const r = await get(EDGE + p.path)
  if ('error' in r) return { ok: false, detail: r.error }
  const ok = r.status !== 404 && r.status !== 502 && r.status !== 503 && r.status !== 504 && isEnvelope(r.body)
  return { ok, detail: `${r.status} ${r.body?.error?.code ?? (r.body?.success ? 'ok' : '')} (${r.ms}ms)` }
}

async function main(): Promise<void> {
  let sup: Supervisor | null = null
  const exits: string[] = []
  const tail: string[] = []
  if (!ATTACH) {
    // Fix the shared secret here so this process can sign tokens the children accept
    if (!process.env.INTERNAL_SERVICE_SECRET) process.env.INTERNAL_SERVICE_SECRET = randomBytes(32).toString('hex')
    sup = startSupervisor({
      onLine: (name, line) => { tail.push(`[${name}] ${line}`); if (tail.length > 400) tail.shift() },
      onExit: (name, code, signal, restart) => exits.push(`${name} code=${code} signal=${signal} restart=${restart}`),
    })
    console.log(`Started ${sup.specs.length} processes; waiting for health (up to ${STARTUP_TIMEOUT_MS / 1000}s)...`)
  } else {
    console.log('Attaching to a running topology (kill/recovery phases skipped)')
  }

  try {
    // 1. Health, directly
    const targets: Array<{ name: string; url: string }> = [
      ...API_SERVICES.map(s => ({ name: `api:${s.name}`, url: `${apiUrl(s.name)}/api/health` })),
      ...JOB_GROUPS.map(g => ({ name: `jobs:${g.name}`, url: `${jobUrl(g.name)}/health` })),
      { name: 'edge', url: `${EDGE}/api/health` },
    ]
    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    for (const t of targets) {
      const ok = await waitFor(t.name, () => healthy(t.url), Math.max(1000, deadline - Date.now()))
      record(`health ${t.name}`, ok, ok ? t.url : `not healthy: ${t.url}`)
    }

    // 2. Each service's routes through the edge
    for (const p of PROBES) {
      const r = await probeThroughEdge(p)
      record(`edge routes ${p.service} (${p.path})`, r.ok, r.detail)
    }

    // 2b. Service-to-service calls: every service accepts a token signed with the shared secret
    // (proves the supervisor handed all processes the same INTERNAL_SERVICE_SECRET), refuses a call
    // without one, and the edge never forwards /internal/*.
    if (!ATTACH || process.env.INTERNAL_SERVICE_SECRET) {
      for (const s of API_SERVICES) {
        const path = `/internal/${s.name}/health`
        const signed = await getWith(apiUrl(s.name) + path, { 'x-service-token': signServiceToken({ from: 'verify-split', to: s.name }) })
        const unsigned = await get(apiUrl(s.name) + path)
        const ok = !('error' in signed) && signed.status === 200 && signed.body?.data?.caller?.from === 'verify-split'
          && !('error' in unsigned) && unsigned.status === 401
        record(`internal call api:${s.name}`, ok,
          ok ? 'signed 200, unsigned 401' : `signed ${'error' in signed ? signed.error : signed.status}, unsigned ${'error' in unsigned ? unsigned.error : unsigned.status}`)
      }
    } else {
      record('internal calls', 'skip', 'attached without INTERNAL_SERVICE_SECRET')
    }
    {
      const r = await get(`${EDGE}/internal/identity/health`)
      const ok = !('error' in r) && r.status === 404
      record('edge does not forward /internal/*', ok, 'error' in r ? r.error : `${r.status}`)
    }

    // 3 + 4. Kill the family API service
    if (!sup) {
      record('kill api:family -> fast 503 at edge', 'skip', 'attached')
      record('other services keep working while api:family is down', 'skip', 'attached')
      record('api:family recovers', 'skip', 'attached')
    } else {
      sup.kill('api:family')
      await sleep(300)
      const down = await get(`${EDGE}/api/family/vault`)
      const fast503 = !('error' in down) && down.status === 503 && isEnvelope(down.body) && down.body.success === false && down.ms < FAST_503_MS
      record('kill api:family -> fast 503 JSON at edge', fast503,
        'error' in down ? down.error : `${down.status} ${down.body?.error?.code ?? ''} in ${down.ms}ms`)

      const others = await Promise.all(PROBES.filter(p => p.service !== 'family').map(async p => ({ p, r: await probeThroughEdge(p) })))
      const bad = others.filter(o => !o.r.ok)
      record('other services keep working while api:family is down', bad.length === 0,
        bad.length ? bad.map(b => `${b.p.service}: ${b.r.detail}`).join('; ') : `${others.length} services answered`)

      const back = await waitFor('family', async () => (await probeThroughEdge(PROBES.find(p => p.service === 'family')!)).ok, RECOVERY_TIMEOUT_MS)
      record('api:family recovers (supervisor restart)', back, back ? 'routes answer again through the edge' : `still down after ${RECOVERY_TIMEOUT_MS / 1000}s`)
    }

    // 5. Kill a job group
    if (!sup) {
      record('kill jobs:spend-jobs -> API services unaffected', 'skip', 'attached')
      record('jobs:spend-jobs recovers', 'skip', 'attached')
    } else {
      sup.kill('jobs:spend-jobs')
      await sleep(300)
      const results = await Promise.all(API_SERVICES.map(async s => ({ s, ok: await healthy(`${apiUrl(s.name)}/api/health`) })))
      const probes = await Promise.all(PROBES.map(async p => ({ p, r: await probeThroughEdge(p) })))
      const bad = [...results.filter(r => !r.ok).map(r => `${r.s.name} health`), ...probes.filter(x => !x.r.ok).map(x => `${x.p.service} via edge: ${x.r.detail}`)]
      record('kill jobs:spend-jobs -> API services unaffected', bad.length === 0, bad.length ? bad.join('; ') : 'all services healthy, all routes answer')
      const back = await waitFor('spend-jobs', () => healthy(`${jobUrl('spend-jobs')}/health`), RECOVERY_TIMEOUT_MS)
      record('jobs:spend-jobs recovers (supervisor restart)', back, back ? 'health endpoint up again' : `still down after ${RECOVERY_TIMEOUT_MS / 1000}s`)
    }
  } finally {
    if (sup) await sup.stop()
  }

  // Report
  const pad = Math.max(...rows.map(r => r.check.length))
  console.log('\n' + '='.repeat(pad + 40))
  for (const r of rows) {
    const tag = r.pass === 'skip' ? 'SKIP' : r.pass ? 'PASS' : 'FAIL'
    console.log(`${tag}  ${r.check.padEnd(pad)}  ${r.detail}`)
  }
  console.log('='.repeat(pad + 40))
  const failed = rows.filter(r => r.pass === false).length
  const passed = rows.filter(r => r.pass === true).length
  console.log(`${passed} passed, ${failed} failed, ${rows.length - passed - failed} skipped`)
  if (exits.length) console.log(`Process exits seen: ${exits.join(' | ')}`)
  if (failed) {
    console.log('\nLast child output:')
    console.log(tail.slice(-40).join('\n'))
  }
  process.exit(failed ? 1 : 0)
}

main().catch((err) => {
  console.error('verify:split crashed:', err)
  process.exit(1)
})
