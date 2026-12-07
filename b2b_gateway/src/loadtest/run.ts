// Load test for the gateway (`npm run loadtest`), using autocannon. Results feed docs/slo.md and
// docs/load-test-results.md. Local or CI databases only (the harness refuses anything else).
//
// It needs a RUNNING gateway with its workers: `npm start` (all-in-one), or `npm run start:api`
// plus a `npm run start:worker` (without a worker the async scenarios never finish), at GATEWAY_URL (default
// http://127.0.0.1:3001), connected to the same database as this script. It then:
//   1. creates a throwaway organisation with a seeded sandbox, lifts its rate limits and creates a
//      sandbox key with every scope;
//   2. drives each synchronous scenario for DURATION seconds with CONNECTIONS concurrent clients
//      and records latency percentiles, throughput and non-2xx responses;
//   3. requests ASYNC_COUNT assessments (at most ~99: the sandbox plan's monthly cap) and measures
//      the request latency and how long each takes to complete;
//   4. deletes the organisation (its usage, audit events and data go with it) and prints a
//      Markdown table plus a JSON file under loadtest-results/.
//
//   GATEWAY_URL=http://127.0.0.1:3001 DURATION=20 CONNECTIONS=10 ASYNC_COUNT=40 npm run loadtest
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import autocannon from 'autocannon'
import { closeSharedConnections } from '../testing/harness.js'
import { destroyTestOrgs } from '../testing/orgCleanup.js'
import { createOrganization } from '../tenancy/organizations.js'
import { setOrgStatus, setRateLimitPolicy } from '../tenancy/platformOps.js'
import { tenantContext } from '../tenancy/context.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { seedSandbox } from '../sandbox/seed.js'

const BASE = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3001').replace(/\/+$/, '')
const DURATION = Number(process.env.DURATION ?? 20)
const CONNECTIONS = Number(process.env.CONNECTIONS ?? 10)
const ASYNC_COUNT = Number(process.env.ASYNC_COUNT ?? 40)
// SCENARIOS="list,net" runs only the scenarios whose names contain one of the words (and skips the
// asynchronous section unless it includes "async")
const ONLY = (process.env.SCENARIOS ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean)
const selected = (name: string) => !ONLY.length || ONLY.some(w => name.toLowerCase().includes(w))
const ASSESSMENT_BODY = { loan: { amount: 500000, tenureMonths: 36, annualRatePct: 12 } }

interface ScenarioResult {
  name: string; method: string; path: string; requests: number; rps: number
  p50: number; p90: number; p95: number; p99: number; max: number; non2xx: number; errors: number; timeouts: number
}

async function scenario(name: string, method: 'GET' | 'POST', path: string | ((i: number) => string), headers: Record<string, string>, body?: () => string): Promise<ScenarioResult> {
  let i = 0
  const result = await autocannon({
    url: BASE, connections: CONNECTIONS, duration: DURATION, timeout: 10,
    requests: [{
      method,
      setupRequest: (req) => {
        const n = i++
        return {
          ...req,
          path: typeof path === 'function' ? path(n) : path,
          headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'idempotency-key': randomUUID() } : {}) },
          ...(body ? { body: body() } : {}),
        }
      },
    }],
  })
  const l = result.latency
  return {
    name, method, path: typeof path === 'function' ? path(0).replace(/[0-9a-f-]{36}/g, '{id}') : path,
    requests: result.requests.total, rps: Math.round(result.requests.average),
    p50: l.p50, p90: l.p90, p95: p95(l), p99: l.p99, max: l.max,
    non2xx: result.non2xx, errors: result.errors, timeouts: result.timeouts,
  }
}

// autocannon reports p50/p90/p97.5/p99; p95 is interpolated linearly between p90 and p97.5
function p95(l: autocannon.Histogram): number {
  return Math.round((l.p90 + (l.p97_5 - l.p90) * (5 / 7.5)) * 10) / 10
}

async function api<T>(key: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json', 'idempotency-key': randomUUID() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json() as { data: T }
  return { status: res.status, data: json.data }
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

async function asyncAssessments(key: string, customerIds: string[]) {
  // The sandbox plan allows 100 assessments a month (a hard cap that cannot be lifted in sandbox),
  // so the request latency is measured on these sequential requests, not in a timed scenario
  const started = new Map<string, number>()
  const requestMs: number[] = []
  for (let n = 0; n < ASYNC_COUNT; n++) {
    const customerId = customerIds[n % customerIds.length]
    const t0 = performance.now()
    const r = await api<{ id: string }>(key, 'POST', `/v1/customers/${customerId}/assessments`, ASSESSMENT_BODY)
    requestMs.push(performance.now() - t0)
    if (r.status === 202) started.set(r.data.id, Date.now())
  }
  requestMs.sort((a, b) => a - b)
  const done = new Map<string, number>()
  const terminal = new Map<string, string>()
  const deadline = Date.now() + 5 * 60_000
  while (done.size < started.size && Date.now() < deadline) {
    for (const id of started.keys()) {
      if (done.has(id)) continue
      const r = await api<{ status: string }>(key, 'GET', `/v1/assessments/${id}`)
      if (['completed', 'failed', 'cancelled', 'withdrawn'].includes(r.data?.status)) {
        done.set(id, Date.now() - started.get(id)!)
        terminal.set(id, r.data.status)
      }
    }
    await new Promise(r => setTimeout(r, 250))
  }
  const times = [...done.values()].sort((a, b) => a - b)
  const statuses: Record<string, number> = {}
  for (const s of terminal.values()) statuses[s] = (statuses[s] ?? 0) + 1
  return {
    requested: ASYNC_COUNT, accepted: started.size, finished: done.size, statuses,
    requestP50Ms: Math.round(pct(requestMs, 50) * 10) / 10, requestP95Ms: Math.round(pct(requestMs, 95) * 10) / 10,
    p50Ms: pct(times, 50), p95Ms: pct(times, 95), maxMs: times.at(-1) ?? 0,
    // completion time includes up to one 250 ms polling interval
    pollIntervalMs: 250,
  }
}

async function main() {
  const live = await fetch(`${BASE}/health/live`).catch(() => null)
  if (!live?.ok) throw new Error(`No gateway at ${BASE}: start it with \`npm start\` first`)

  console.log('Setting up a throwaway organisation with a seeded sandbox…')
  const { orgId } = await createOrganization(
    { legalName: `Load Test ${randomUUID().slice(0, 6)} Ltd`, orgType: 'nbfc', ownerEmail: `loadtest-${randomUUID().slice(0, 8)}@example.test` },
    { type: 'system', id: 'loadtest' }, { seedSandbox: false })
  try {
    await setOrgStatus(orgId, 'active', { operator: 'loadtest' })
    await setRateLimitPolicy(orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 1_000_000, dailyQuota: 5_000_000 }, { operator: 'loadtest' })
    const seeded = await seedSandbox(orgId)
    // Personas carry an active consent for every purpose; reads name one (consent enforcement)
    const customerIds = seeded.customers.filter(c => c.consents.length >= 4).map(c => c.customerId)
    const key = await createApiKey(tenantContext(orgId, 'sandbox'), { name: 'load test', scopes: [...SCOPES] }, { type: 'platform_operator', id: 'loadtest' })
    const auth = { authorization: `Bearer ${key.apiKey}` }
    const byCustomer = (suffix: string) => (n: number) => `/v1/customers/${customerIds[n % customerIds.length]}${suffix}`

    // Preflight: each scenario must succeed once, or the numbers would measure error paths
    const preflight: [string, string, string, unknown?][] = [
      ['GET', '/status', ''], ['GET', '/v1/auth/check', key.apiKey], ['GET', '/v1/customers?limit=50', key.apiKey],
      ...['/assets', '/networth', '/cashflow', '/insurance-gaps'].map(s => ['GET', byCustomer(`${s}?purpose=wealth_advisory`)(0), key.apiKey] as [string, string, string]),
      ['POST', byCustomer('/assessments')(0), key.apiKey, ASSESSMENT_BODY],
    ]
    for (const [method, path, k, body] of preflight) {
      const res = await fetch(`${BASE}${path}`, {
        method, headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), ...(body ? { 'content-type': 'application/json', 'idempotency-key': randomUUID() } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!res.ok) throw new Error(`Preflight ${method} ${path.replace(/[0-9a-f-]{36}/g, '{id}')} answered ${res.status}: ${await res.text()}`)
    }

    // Asynchronous first, on an empty queue, so the throughput scenarios' backlog cannot skew it
    console.log(`Asynchronous: ${ASYNC_COUNT} assessments, request to completion…`)
    const asyncResult = selected('async') ? await asyncAssessments(key.apiKey, customerIds) : null

    const scenarios: ScenarioResult[] = []
    const run = async (...args: Parameters<typeof scenario>) => {
      if (!selected(args[0])) return
      console.log(`  ${args[0]}…`)
      if (process.env.PROBE) {
        const t0 = performance.now()
        const r = await fetch(`${BASE}${typeof args[2] === 'function' ? args[2](0) : args[2]}`, { headers: args[3] })
        console.log(`    probe before: ${r.status} in ${Math.round(performance.now() - t0)} ms`)
      }
      scenarios.push(await scenario(...args))
    }
    console.log(`Synchronous scenarios: ${DURATION}s each, ${CONNECTIONS} connections, ${customerIds.length} sandbox customers`)
    await run('Public status (cached)', 'GET', '/status', {})
    await run('Auth check (pipeline only)', 'GET', '/v1/auth/check', auth)
    await run('List customers', 'GET', '/v1/customers?limit=50', auth)
    await run('Customer holdings', 'GET', byCustomer('/assets?purpose=wealth_advisory'), auth)
    await run('Net worth', 'GET', byCustomer('/networth?purpose=wealth_advisory'), auth)
    await run('Cashflow (aggregates)', 'GET', byCustomer('/cashflow?purpose=wealth_advisory'), auth)
    await run('Insurance gaps', 'GET', byCustomer('/insurance-gaps?purpose=wealth_advisory'), auth)

    const report = {
      when: new Date().toISOString(),
      environment: { host: `${os.type()} ${os.release()}`, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memoryGb: Math.round(os.totalmem() / 2 ** 30), node: process.version, gateway: BASE },
      settings: { durationSeconds: DURATION, connections: CONNECTIONS, asyncCount: ASYNC_COUNT, sandboxCustomers: customerIds.length },
      scenarios, async: asyncResult,
    }
    mkdirSync('loadtest-results', { recursive: true })
    const file = `loadtest-results/${report.when.replace(/[:.]/g, '-')}.json`
    writeFileSync(file, JSON.stringify(report, null, 2))

    console.log('\n| Scenario | Requests | Req/s | p50 ms | p95 ms | p99 ms | Max ms | Non-2xx | Errors |')
    console.log('|---|--:|--:|--:|--:|--:|--:|--:|--:|')
    for (const s of scenarios) console.log(`| ${s.name} | ${s.requests} | ${s.rps} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} | ${s.non2xx} | ${s.errors + s.timeouts} |`)
    if (asyncResult) {
      console.log(`\nAssessments: ${asyncResult.finished}/${asyncResult.accepted} finished ${JSON.stringify(asyncResult.statuses)}; ` +
        `request (202) p50 ${asyncResult.requestP50Ms} ms, p95 ${asyncResult.requestP95Ms} ms; ` +
        `completion p50 ${asyncResult.p50Ms} ms, p95 ${asyncResult.p95Ms} ms, max ${asyncResult.maxMs} ms`)
    }
    console.log(`\nSaved ${file}`)
  } finally {
    await destroyTestOrgs([orgId])
  }
}

main()
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1 })
  .finally(() => closeSharedConnections())
