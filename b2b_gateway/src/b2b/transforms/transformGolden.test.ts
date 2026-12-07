// The legacy /b2b/v1 transforms used to query the backend's tables directly. They now read through
// PartnerDataSource (the backend's internal API). src/b2b/fixtures/transformGolden.json holds the
// partner-facing JSON captured from the ORIGINAL direct-SQL code over a fixture user, plus the rows
// that code read; the new code, fed those rows (directly and over real HTTP through BackendClient),
// must reproduce every byte. Captured with TZ=UTC (DATE columns serialise as local midnight).
process.env.TZ = 'UTC'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import fs from 'node:fs'
import test, { after } from 'node:test'
import { BackendClient, reviveDates, type AssetView, type PartnerDataSource, type Row } from '../../internal/backendClient.js'
import { transformForLawFirm } from './lawFirmTransform.js'
import { transformForWealthManager } from './wealthManagerTransform.js'
import { transformForNBFC } from './nbfcTransform.js'
import { transformForInsurance } from './insuranceTransform.js'
import { transformForHRPayroll } from './hrPayrollTransform.js'

const golden = JSON.parse(fs.readFileSync(new URL('../fixtures/transformGolden.json', import.meta.url), 'utf8'))
const TIME_KEYS = ['generatedAt', 'lastSnapshotDate', 'lastUpdated']

// dataAsOf is the newest last_synced_at, or the clock when the user has no assets (then it is scrubbed too)
function scrub(v: any, emptyCase = false): any {
  if (Array.isArray(v)) return v.map(x => scrub(x, emptyCase))
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => {
      if (TIME_KEYS.includes(k) || (emptyCase && k === 'dataAsOf')) { assert.ok(!Number.isNaN(Date.parse(x as string)), `${k} is a timestamp`); return [k, '<time>'] }
      return [k, scrub(x, emptyCase)]
    }))
  }
  return v
}
const roundTrip = (v: unknown, caseKey: string) => scrub(JSON.parse(JSON.stringify(v)), caseKey.endsWith(':empty'))

/** The rows the original code read for one case, as a PartnerDataSource (what the client would return after reviving dates). */
function stub(caseKey: string): PartnerDataSource {
  const inp = golden.inputs[caseKey]
  const rows = (k: string): Row[] => (inp[k]?.rows ?? []).map(reviveDates)
  return {
    assets: async (_u, view: AssetView) => rows(`assets:${view}`),
    networthHistory: async () => rows('networth'),
    insuranceGap: async () => rows('gap')[0],
    insurancePolicies: async () => rows('policies'),
    salaryCredits: async () => rows('salary')[0],
    loanScorecard: async () => rows('scorecard')[0],
    identifierPresence: async () => ({ hasAadhaar: !!inp.identity.rows[0].has_aadhaar, hasPan: !!inp.identity.rows[0].has_pan }),
  }
}

const run = (name: string, d: PartnerDataSource, userId: string) => {
  switch (name) {
    case 'lawFirm': return transformForLawFirm(d, userId, 'req-1')
    case 'wealthManager': return transformForWealthManager(d, userId, 'req-1')
    case 'nbfc': return transformForNBFC(d, userId, golden.scorecardId, 'req-1')
    case 'insurance': return transformForInsurance(d, userId, 'req-1')
    default: return transformForHRPayroll(d, userId, 'req-1')
  }
}
const userFor = (caseKey: string) => caseKey.endsWith(':rich') ? golden.userId : golden.emptyUserId

for (const caseKey of Object.keys(golden.outputs)) {
  test(`golden (rows in): ${caseKey}`, async () => {
    const out = await run(caseKey.split(':')[0], stub(caseKey), userFor(caseKey))
    assert.deepEqual(roundTrip(out, caseKey), golden.outputs[caseKey])
  })
}

// ---- the same, over HTTP through the real client against a stub of the backend's internal API ----

const SECRET = 'golden-test-secret-0123456789abcdefghij'
let current = 'lawFirm:rich'
const seen: Array<{ path: string; iss?: string; aud?: string; sub?: string }> = []

function claimsOf(req: IncomingMessage): any {
  const [h, p, s] = String(req.headers['x-service-token']).split('.')
  return { h, p, s }
}

const server: Server = createServer((req, res) => {
  const t = claimsOf(req)
  const claims = JSON.parse(Buffer.from(t.p, 'base64url').toString())
  seen.push({ path: req.url!, iss: claims.iss, aud: claims.aud, sub: claims.sub })
  const inp = golden.inputs[current]
  const url = new URL(req.url!, 'http://x')
  const send = (data: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ success: true, data })) }
  const rows = (k: string) => inp[k]?.rows ?? []
  if (url.pathname.endsWith('/partner/assets')) return send({ rows: rows(`assets:${url.searchParams.get('view')}`) })
  if (url.pathname.endsWith('/partner/networth-history')) return send({ rows: rows('networth') })
  if (url.pathname.endsWith('/partner/insurance-gap')) return send({ row: rows('gap')[0] ?? null })
  if (url.pathname.endsWith('/partner/insurance-policies')) return send({ rows: rows('policies') })
  if (url.pathname.endsWith('/partner/salary-credits')) return send({ row: rows('salary')[0] })
  if (url.pathname.includes('/loan-scorecards/')) return send({ row: rows('scorecard')[0] ?? null })
  if (url.pathname.endsWith('/identifier-presence')) return send({ hasAadhaar: !!inp.identity.rows[0].has_aadhaar, hasPan: !!inp.identity.rows[0].has_pan })
  res.statusCode = 404; res.end('{}')
})
await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
after(() => new Promise<void>(r => server.close(() => r())))
const base = `http://127.0.0.1:${(server.address() as any).port}`
const client = new BackendClient({ env: { INTERNAL_SERVICE_SECRET: SECRET, BACKEND_INTERNAL_URL: base } as any })

for (const caseKey of Object.keys(golden.outputs)) {
  test(`golden (over HTTP): ${caseKey}`, async () => {
    current = caseKey
    const out = await run(caseKey.split(':')[0], client, userFor(caseKey))
    assert.deepEqual(roundTrip(out, caseKey), golden.outputs[caseKey])
  })
}

test('the calls go to the owning services with a gateway token', () => {
  assert.ok(seen.length > 0)
  for (const s of seen) {
    assert.equal(s.iss, 'gateway')
    const owner = s.path.split('/')[2]
    assert.equal(s.aud, owner)
    assert.ok(['accounts', 'commerce', 'identity'].includes(owner))
  }
  assert.ok(seen.some(s => s.aud === 'commerce'))
  assert.ok(seen.some(s => s.aud === 'identity'))
})

test('a missing scorecard is still a 404 error', async () => {
  const none: PartnerDataSource = { ...stub('nbfc:rich'), loanScorecard: async () => undefined }
  await assert.rejects(transformForNBFC(none, golden.userId, golden.scorecardId, 'r'), (e: any) => e.statusCode === 404 && e.message === 'Scorecard not found')
})
