process.env.TZ = 'Asia/Kolkata' // DATE columns: the reviver must match what pg itself returns in a non-UTC zone
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import test, { after } from 'node:test'
import pg from 'pg'
import { BackendClient, InternalCallError, reviveDates } from './backendClient.js'
import { signServiceToken } from './serviceToken.js'
import { internalApiConfigured, internalSecret, serviceUrl } from './config.js'

const SECRET = 'unit-test-secret-0123456789abcdefghijklmnop'
const b64json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))

/** The backend's verification (platform/serviceToken.ts checkServiceToken), computed independently here. */
function verifyLikeBackend(token: string, audience: string, secret = SECRET, now = Math.floor(Date.now() / 1000)) {
  const [h, p, sig] = token.split('.')
  assert.equal(token.split('.').length, 3)
  assert.equal(b64json(h).alg, 'HS256')
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')
  assert.equal(sig, expected, 'signature matches an independent HMAC-SHA256 over header.payload')
  const c = b64json(p)
  assert.equal(c.aud, audience)
  assert.equal(typeof c.iss, 'string')
  assert.ok(c.exp + 30 >= now, 'not expired')
  assert.ok(c.iat - 30 <= now, 'not issued in the future')
  return c
}

test('signServiceToken: HS256 JWT in the backend format (iss gateway, aud target, sub, iat/exp 60 s, jti)', () => {
  const t = signServiceToken({ secret: SECRET, to: 'accounts', onBehalfOf: 'user-1' })
  const c = verifyLikeBackend(t, 'accounts')
  assert.equal(c.iss, 'gateway')
  assert.equal(c.sub, 'user-1')
  assert.equal(c.exp - c.iat, 60)
  assert.equal(typeof c.jti, 'string')
  assert.equal(b64json(t.split('.')[0]).typ, 'JWT')
  // no subject when none is given; a different secret or audience does not verify
  assert.equal(verifyLikeBackend(signServiceToken({ secret: SECRET, to: 'identity' }), 'identity').sub, undefined)
  assert.throws(() => verifyLikeBackend(t, 'accounts', 'another-secret-0123456789abcdefghijklmnop'))
  assert.throws(() => verifyLikeBackend(t, 'identity'))
  assert.equal(b64json(signServiceToken({ secret: SECRET, to: 'x', now: 1_000 }).split('.')[1]).exp, 1_060)
})

let lastReq: { url?: string; method?: string; token?: string; body?: string } = {}
let respond: (res: ServerResponse) => void = res => res.end('{}')
const server: Server = createServer((req: IncomingMessage, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    lastReq = { url: req.url, method: req.method, token: String(req.headers['x-service-token']), body }
    res.setHeader('content-type', 'application/json')
    respond(res)
  })
})
await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
after(() => new Promise<void>(r => server.close(() => r())))
const base = `http://127.0.0.1:${(server.address() as any).port}`
const env = (extra: Record<string, string> = {}) => ({ INTERNAL_SERVICE_SECRET: SECRET, BACKEND_INTERNAL_URL: base, ...extra }) as NodeJS.ProcessEnv
const U = '11111111-1111-4111-8111-111111111111'

test('calls carry a verifying token for the target service and the right path, query, and body', async () => {
  respond = res => res.end(JSON.stringify({ success: true, data: { rows: [{ asset_class: 'LAND', maturity_date: '2030-01-15' }] } }))
  const c = new BackendClient({ env: env() })
  const rows = await c.assets(U, 'estate')
  assert.equal(lastReq.method, 'GET')
  assert.equal(lastReq.url, `/internal/accounts/users/${U}/partner/assets?view=estate`)
  const claims = verifyLikeBackend(lastReq.token!, 'accounts')
  assert.equal(claims.iss, 'gateway')
  assert.equal(claims.sub, U)
  assert.ok(rows[0].maturity_date instanceof Date)

  respond = res => res.end(JSON.stringify({ success: true, data: { existing: ['a'] } }))
  assert.deepEqual(await c.existingUsers(['a', 'b']), ['a'])
  assert.equal(lastReq.method, 'POST')
  assert.equal(lastReq.url, '/internal/identity/users/exists')
  assert.deepEqual(JSON.parse(lastReq.body!), { ids: ['a', 'b'] })
  verifyLikeBackend(lastReq.token!, 'identity')

  respond = res => res.end(JSON.stringify({ success: true, data: { row: null } }))
  const sc = '22222222-2222-4222-8222-222222222222'
  assert.equal(await c.loanScorecard(U, sc), undefined)
  assert.equal(lastReq.url, `/internal/commerce/users/${U}/loan-scorecards/${sc}`)
  verifyLikeBackend(lastReq.token!, 'commerce')
})

test('a user id cannot escape the route path', async () => {
  respond = res => res.end(JSON.stringify({ success: true, data: { rows: [] } }))
  await new BackendClient({ env: env() }).networthHistory('../../identity/users/x?y=')
  assert.ok(lastReq.url!.startsWith('/internal/accounts/users/..%2F..%2Fidentity%2Fusers%2Fx%3Fy%3D/partner/networth-history'))
})

test('SERVICE_URL_<NAME> wins over BACKEND_INTERNAL_URL', async () => {
  respond = res => res.end(JSON.stringify({ success: true, data: { existing: [] } }))
  const c = new BackendClient({ env: env({ BACKEND_INTERNAL_URL: 'http://127.0.0.1:1', SERVICE_URL_IDENTITY: base }) })
  assert.deepEqual(await c.existingUsers(['a']), [])
  assert.equal(serviceUrl('identity', { SERVICE_URL_IDENTITY: 'http://i', BACKEND_INTERNAL_URL: 'http://b' } as any), 'http://i')
  assert.equal(serviceUrl('accounts', { SERVICE_URL_IDENTITY: 'http://i', BACKEND_INTERNAL_URL: 'http://b' } as any), 'http://b')
})

test('unconfigured, unreachable and error answers become InternalCallError with no payload in the message', async () => {
  await assert.rejects(new BackendClient({ env: {} as any }).existingUsers(['a']), (e: any) => e instanceof InternalCallError && e.status === 503 && /not configured/.test(e.message))
  await assert.rejects(new BackendClient({ env: { BACKEND_INTERNAL_URL: base } as any }).existingUsers(['a']), (e: any) => e.status === 503)
  await assert.rejects(new BackendClient({ env: env({ BACKEND_INTERNAL_URL: 'http://127.0.0.1:1' }) }).existingUsers(['a']), (e: any) => e.status === 503 && e.statusCode === 503)

  respond = res => { res.statusCode = 403; res.end(JSON.stringify({ success: false, error: { code: 'FORBIDDEN', message: 'This service may not read partner data' } })) }
  await assert.rejects(new BackendClient({ env: env() }).networthHistory('u'), (e: any) => e.status === 403 && e.statusCode === 502 && e.message === 'This service may not read partner data')
  respond = res => { res.statusCode = 500; res.end('not json') }
  await assert.rejects(new BackendClient({ env: env() }).networthHistory('u'), (e: any) => e.status === 500 && e.message === 'accounts returned 500')
  respond = res => res.end(JSON.stringify({ success: true, data: { nope: 1 } }))
  await assert.rejects(new BackendClient({ env: env() }).existingUsers(['a']), (e: any) => e.status === 502)
})

test('classifyStatementRows: POST /internal/spend/classify with a token for spend, the SERVICE_URL_SPEND target, and a validated answer', async () => {
  const item = { key: 'k1', narration: 'ATM-CASH', amountPaise: 1000, type: 'debit' as const, date: '2026-05-01' }
  const out = { results: [{ key: 'k1', category: 'ATM', subcategory: 'Cash', categoryGroup: 'transfer', confidence: 90, layer: 'rules', classifiedBy: 'rule_engine', isRecurring: false, isEmi: false, needsReview: false, merchantName: 'ATM', mode: 'ATM' }], aiStatus: 'not_needed', aiUsage: null }
  respond = res => res.end(JSON.stringify({ success: true, data: out }))
  const c = new BackendClient({ env: env({ BACKEND_INTERNAL_URL: 'http://127.0.0.1:1', SERVICE_URL_SPEND: base }) })
  assert.deepEqual(await c.classifyStatementRows([item], { ai: false }), out)
  assert.equal(lastReq.method, 'POST')
  assert.equal(lastReq.url, '/internal/spend/classify')
  assert.deepEqual(JSON.parse(lastReq.body!), { items: [item], ai: false })
  const claims = verifyLikeBackend(lastReq.token!, 'spend')
  assert.equal(claims.iss, 'gateway')
  assert.equal(claims.sub, undefined, 'no user: statements are not tied to an AssetMap user')

  // falls back to BACKEND_INTERNAL_URL like the other targets
  await new BackendClient({ env: env() }).classifyStatementRows([item], { ai: true })
  assert.equal(JSON.parse(lastReq.body!).ai, true)

  // an answer that does not match the request is refused, as is an unreachable or refusing backend
  respond = res => res.end(JSON.stringify({ success: true, data: { ...out, results: [] } }))
  await assert.rejects(c.classifyStatementRows([item], { ai: false }), (e: any) => e instanceof InternalCallError && e.status === 502)
  respond = res => { res.statusCode = 403; res.end(JSON.stringify({ success: false, error: { code: 'FORBIDDEN', message: 'nope' } })) }
  await assert.rejects(c.classifyStatementRows([item], { ai: false }), (e: any) => e.status === 403)
  await assert.rejects(new BackendClient({ env: env({ BACKEND_INTERNAL_URL: 'http://127.0.0.1:1' }) }).classifyStatementRows([item], { ai: false }), (e: any) => e.status === 503)
  assert.equal(serviceUrl('spend', { SERVICE_URL_SPEND: 'http://s', BACKEND_INTERNAL_URL: 'http://b' } as any), 'http://s')
  assert.equal(internalApiConfigured({ INTERNAL_SERVICE_SECRET: SECRET, SERVICE_URL_SPEND: 'http://s' } as any), true)
})

test('config helpers', () => {
  assert.equal(internalSecret({ INTERNAL_SERVICE_SECRET: '  s  ' } as any), 's')
  assert.equal(internalApiConfigured({} as any), false)
  assert.equal(internalApiConfigured({ INTERNAL_SERVICE_SECRET: SECRET } as any), false)
  assert.equal(internalApiConfigured({ INTERNAL_SERVICE_SECRET: SECRET, SERVICE_URL_IDENTITY: 'http://i' } as any), true)
})

test('reviveDates gives the same Date pg would for a DATE column (non-UTC zone)', () => {
  const parseDate = pg.types.getTypeParser(1082) as (s: string) => Date
  for (const s of ['2030-01-15', '2020-02-29', '2026-12-31', '2024-03-31']) {
    const mine = reviveDates({ maturity_date: s }).maturity_date as Date
    const theirs = parseDate(s)
    assert.equal(mine.getTime(), theirs.getTime())
    assert.equal(JSON.stringify(mine), JSON.stringify(theirs))
  }
  const row = reviveDates({ month: '2026-12-01', opened_date: null, other: '2030-01-15', total_paise: '5' })
  assert.ok(row.month instanceof Date)
  assert.equal(row.opened_date, null)
  assert.equal(row.other, '2030-01-15') // only known DATE columns are revived
})
