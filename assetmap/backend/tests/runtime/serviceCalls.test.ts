// Service-to-service calls: tokens, the /internal guard, the service client (in-process and HTTP
// dispatch, retries, timeouts, circuit breaker), the CircuitBreaker re-export and the edge refusing
// /internal/*. Stub servers on ephemeral ports; the in-process tests build real API apps.
// Standalone: npx tsx --env-file=.env tests/runtime/serviceCalls.test.ts
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import { describe, it, expect, runner } from '../testFramework'
import { signServiceToken, verifyServiceToken, checkServiceToken } from '../../src/platform/serviceToken'
import { registerInternalRoutes } from '../../src/platform/internalRoutes'
import { createServiceClient, ServiceCallError, serviceClient, withoutLocalApps } from '../../src/platform/serviceClient'
import { CircuitBreaker as PlatformBreaker } from '../../src/platform/circuitBreaker'
import { CircuitBreaker as EdgeBreaker, buildEdgeApp } from '../../src/edge/edgeServer'
import { buildApiApp } from '../../src/runtime/httpApp'
import { API_SERVICES } from '../../src/runtime/serviceMap'
import { isAllInOneProcess } from '../../src/runtime/role'

process.env.INTERNAL_SERVICE_SECRET = process.env.INTERNAL_SERVICE_SECRET || 'test-internal-secret-0123456789abcdef-xyz'

/** A bare app serving /internal/<service>/* behind the real guard, listening on an ephemeral port. */
async function startInternal(service: string, routes: (scope: FastifyInstance) => void) {
  const app = Fastify({ logger: false })
  await registerInternalRoutes(app, service, routes)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  return { app, url }
}

async function rejects(p: Promise<unknown>): Promise<ServiceCallError> {
  try { await p } catch (e) { return e as ServiceCallError }
  throw new Error('expected the call to fail')
}

export function registerServiceCallTests() {
  describe('platform: service tokens', () => {
    it('signs and verifies, carrying iss, aud, sub, iat, exp and jti', () => {
      const t = signServiceToken({ from: 'accounts', to: 'identity', onBehalfOf: 'u1' })
      const c = verifyServiceToken(t, 'identity')
      expect(c.iss).toBe('accounts')
      expect(c.aud).toBe('identity')
      expect(c.sub).toBe('u1')
      expect(c.exp - c.iat).toBe(60)
      expect(typeof c.jti).toBe('string')
      expect(verifyServiceToken(signServiceToken({ from: 'a', to: 'b' }), 'b').sub).toBe(undefined)
    })
    it('rejects the wrong audience', () => {
      const t = signServiceToken({ from: 'accounts', to: 'identity' })
      expect(checkServiceToken(t, 'spend')).toEqual({ ok: false, reason: 'wrong_audience' })
    })
    it('rejects an expired token but allows 30s of clock skew', () => {
      expect(checkServiceToken(signServiceToken({ from: 'a', to: 'b', ttlSec: -120 }), 'b')).toEqual({ ok: false, reason: 'expired' })
      expect(checkServiceToken(signServiceToken({ from: 'a', to: 'b', ttlSec: -10 }), 'b').ok).toBe(true)
    })
    it('rejects a tampered payload or signature', () => {
      const t = signServiceToken({ from: 'a', to: 'b' })
      const [h, p, s] = t.split('.')
      const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), iss: 'evil' })).toString('base64url')
      expect(checkServiceToken(`${h}.${forged}.${s}`, 'b')).toEqual({ ok: false, reason: 'bad_signature' })
      expect(checkServiceToken(`${h}.${p}.${s.slice(0, -2)}AA`, 'b').ok).toBe(false)
    })
    it('rejects missing, malformed and alg=none tokens, and a missing issuer', () => {
      expect(checkServiceToken(undefined, 'b')).toEqual({ ok: false, reason: 'missing' })
      expect(checkServiceToken('abc', 'b')).toEqual({ ok: false, reason: 'malformed' })
      const none = Buffer.from('{"alg":"none"}').toString('base64url')
      expect(checkServiceToken(`${none}.e30.`, 'b').ok).toBe(false)
      expect(signServiceToken({ from: '', to: 'b' }) && checkServiceToken(signServiceToken({ from: '', to: 'b' }), 'b')).toEqual({ ok: false, reason: 'missing_issuer' })
      let threw = false
      try { verifyServiceToken('x.y.z', 'b') } catch { threw = true }
      expect(threw).toBe(true)
    })
  })

  describe('platform: service secret in production', () => {
    it('isAllInOneProcess: unset, empty or all is one process; api/jobs/edge roles are not', () => {
      expect(isAllInOneProcess({}, [])).toBe(true)
      expect(isAllInOneProcess({ SERVICE: '' }, [])).toBe(true)
      expect(isAllInOneProcess({ SERVICE: 'all' }, [])).toBe(true)
      expect(isAllInOneProcess({ SERVICE: 'api:spend' }, [])).toBe(false)
      expect(isAllInOneProcess({ SERVICE: 'jobs:alerts' }, [])).toBe(false)
      expect(isAllInOneProcess({ SERVICE: 'edge' }, [])).toBe(false)
      expect(isAllInOneProcess({ SERVICE: 'all' }, ['node', 'x', '--service=api:identity'])).toBe(false)
      expect(isAllInOneProcess({ SERVICE: 'api:identity' }, ['node', 'x', '--service=all'])).toBe(true)
    })

    it('production without a secret: SERVICE=all works in-process, a split role refuses to sign', () => {
      const saved = { NODE_ENV: process.env.NODE_ENV, SERVICE: process.env.SERVICE, SECRET: process.env.INTERNAL_SERVICE_SECRET }
      const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      try {
        process.env.NODE_ENV = 'production'
        delete process.env.INTERNAL_SERVICE_SECRET
        process.env.SERVICE = 'all'
        const t = signServiceToken({ from: 'accounts', to: 'identity' })
        expect(verifyServiceToken(t, 'identity').iss).toBe('accounts')
        process.env.SERVICE = 'api:accounts'
        let err: Error | null = null
        try { signServiceToken({ from: 'accounts', to: 'identity' }) } catch (e) { err = e as Error }
        expect(err?.message ?? '').toContain('INTERNAL_SERVICE_SECRET is required')
      } finally {
        restore('NODE_ENV', saved.NODE_ENV)
        restore('SERVICE', saved.SERVICE)
        restore('INTERNAL_SERVICE_SECRET', saved.SECRET)
      }
    })
  })

  describe('platform: /internal guard', () => {
    it('401 envelope without a token, with a bad one or for another audience; 200 with a good one; caller reaches the handler', async () => {
      const { app } = await startInternal('spend', (s) => {
        s.get('/who', async (req) => ({ success: true, data: req.serviceCaller }))
      })
      try {
        const none = await app.inject({ method: 'GET', url: '/internal/spend/who' })
        expect(none.statusCode).toBe(401)
        const body = JSON.parse(none.body)
        expect(body.success).toBe(false)
        expect(body.error.code).toBe('GENERAL_005')
        const bad = await app.inject({ method: 'GET', url: '/internal/spend/who', headers: { 'x-service-token': 'nope' } })
        expect(bad.statusCode).toBe(401)
        const other = await app.inject({ method: 'GET', url: '/internal/spend/who', headers: { 'x-service-token': signServiceToken({ from: 'a', to: 'legacy' }) } })
        expect(other.statusCode).toBe(401)
        const ok = await app.inject({ method: 'GET', url: '/internal/spend/who', headers: { 'x-service-token': signServiceToken({ from: 'accounts', to: 'spend', onBehalfOf: 'u9' }) } })
        expect(ok.statusCode).toBe(200)
        expect(JSON.parse(ok.body).data).toEqual({ from: 'accounts', onBehalfOf: 'u9' })
      } finally { await app.close() }
    })
  })

  describe('platform: service client in-process dispatch', () => {
    it('calls the health route of a service hosted by this process, through the guard', async () => {
      const app = await buildApiApp({ services: ['identity', 'spend'], logger: false })
      try {
        const client = createServiceClient('accounts')
        const data = await client.call<any>('identity', 'GET', '/internal/identity/health', { onBehalfOf: 'u1' })
        expect(data).toEqual({ service: 'identity', caller: { from: 'accounts', onBehalfOf: 'u1' } })
        const spend = await client.call<any>('spend', 'GET', '/internal/spend/health')
        expect(spend.service).toBe('spend')
        // the guard really runs: no token over a plain inject is refused
        const raw = await app.inject({ method: 'GET', url: '/internal/identity/health' })
        expect(raw.statusCode).toBe(401)
        // a service this process does not host, with no SERVICE_URL, is unavailable
        const err = await withoutLocalApps(() => rejects(createServiceClient('accounts', { env: {} }).call('family', 'GET', '/internal/family/health')))
        expect(err.status).toBe(503)
        expect(err.code).toBe('GENERAL_004')
      } finally { await app.close() }
    })
    it("'all' registers /internal/<service>/health for every service", async () => {
      const app = await buildApiApp({ services: 'all', logger: false })
      try {
        const client = createServiceClient('test')
        for (const s of API_SERVICES) {
          const d = await client.call<any>(s.name, 'GET', `/internal/${s.name}/health`)
          expect(d.service).toBe(s.name)
        }
        // the module-level client follows the process identity
        expect(serviceClient.self).toBe('all')
      } finally { await app.close() }
    })
    it('the user rate limiter does not block internal calls', async () => {
      const app = await buildApiApp({ services: ['identity'], logger: false })
      try {
        const client = createServiceClient('accounts')
        for (let i = 0; i < 320; i++) await client.call('identity', 'GET', '/internal/identity/health')
      } finally { await app.close() }
    })
  })

  // The test runner hosts every service in-process, which wins over SERVICE_URL_*: these tests
  // talk to stub servers over HTTP, so they run as if this process hosted nothing.
  const itHttp = (name: string, fn: () => Promise<void> | void) => it(name, () => withoutLocalApps(async () => { await fn() }))

  describe('platform: service client over HTTP', () => {
    itHttp('calls SERVICE_URL_<NAME> with query, body and token; returns data', async () => {
      const { app, url } = await startInternal('spend', (s) => {
        s.get('/echo', async (req) => ({ success: true, data: { q: req.query, caller: req.serviceCaller } }))
        s.post('/make', async (req, reply) => reply.status(201).send({ success: true, data: { got: req.body } }))
        s.get('/missing', async (_r, reply) => reply.status(404).send({ success: false, error: { code: 'X_404', message: 'nope' } }))
      })
      try {
        const client = createServiceClient('accounts', { env: { SERVICE_URL_SPEND: url } })
        const echo = await client.call<any>('spend', 'GET', '/internal/spend/echo', { query: { a: 1, b: 'x', c: undefined }, onBehalfOf: 'u2' })
        expect(echo).toEqual({ q: { a: '1', b: 'x' }, caller: { from: 'accounts', onBehalfOf: 'u2' } })
        expect(await client.call('spend', 'POST', '/internal/spend/make', { body: { k: 1 } })).toEqual({ got: { k: 1 } })
        const err = await rejects(client.call('spend', 'GET', '/internal/spend/missing'))
        expect(err.status).toBe(404)
        expect(err.code).toBe('X_404')
        expect(err.message).toBe('nope')
        expect(err.target).toBe('spend')
      } finally { await app.close() }
    })
    itHttp('rejects paths outside /internal/<target>/', async () => {
      const client = createServiceClient('accounts', { env: { SERVICE_URL_SPEND: 'http://127.0.0.1:1' } })
      expect((await rejects(client.call('spend', 'GET', '/api/spend/summary'))).status).toBe(400)
      expect((await rejects(client.call('spend', 'GET', '/internal/legacy/health'))).status).toBe(400)
    })
    itHttp('unknown target or no URL is a 503 ServiceCallError', async () => {
      const client = createServiceClient('accounts', { env: {} })
      const e1 = await withoutLocalApps(() => rejects(client.call('family', 'GET', '/internal/family/health')))
      expect(e1 instanceof ServiceCallError).toBe(true)
      expect(e1.status).toBe(503)
      expect(e1.code).toBe('GENERAL_004')
      const e2 = await rejects(createServiceClient('a', { env: { SERVICE_URL_NOPE: 'http://x' } }).call('nope', 'GET', '/internal/nope/health'))
      expect(e2.status).toBe(503)
    })
    itHttp('retries an idempotent GET on 503 but never a POST', async () => {
      let gets = 0, posts = 0
      const { app, url } = await startInternal('spend', (s) => {
        s.get('/flaky', async (_r, reply) => { gets++; return gets < 3 ? reply.status(503).send('down') : { success: true, data: { n: gets } } })
        s.get('/dead', async (_r, reply) => { gets++; return reply.status(503).send('down') })
        s.post('/flaky', async (_r, reply) => { posts++; return reply.status(503).send('down') })
      })
      try {
        const client = createServiceClient('accounts', { env: { SERVICE_URL_SPEND: url }, retryBaseMs: 1 })
        expect(await client.call('spend', 'GET', '/internal/spend/flaky')).toEqual({ n: 3 })
        expect(gets).toBe(3)
        gets = 0
        const dead = await rejects(client.call('spend', 'GET', '/internal/spend/dead'))
        expect(dead.status).toBe(503)
        expect(gets).toBe(3) // 1 try + 2 retries
        const post = await rejects(client.call('spend', 'POST', '/internal/spend/flaky', { body: {} }))
        expect(post.status).toBe(503)
        expect(posts).toBe(1)
        // idempotent: true opts a POST in
        posts = 0
        await rejects(client.call('spend', 'POST', '/internal/spend/flaky', { body: {}, idempotent: true }))
        expect(posts).toBe(3)
      } finally { await app.close() }
    })
    itHttp('retries network errors for GET', async () => {
      const server = http.createServer((req) => req.socket.destroy())
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
      const hits: number[] = []
      server.on('connection', () => hits.push(1))
      try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        const client = createServiceClient('accounts', { env: { SERVICE_URL_SPEND: url }, retryBaseMs: 1 })
        const err = await rejects(client.call('spend', 'GET', '/internal/spend/x'))
        expect(err.status).toBe(503)
        expect(hits.length >= 3).toBe(true)
      } finally { server.closeAllConnections?.(); await new Promise(r => server.close(r)) }
    })
    itHttp('times out slow calls with a 504 and does not retry them', async () => {
      let hits = 0
      const { app, url } = await startInternal('spend', (s) => {
        s.get('/slow', async () => { hits++; await new Promise(r => setTimeout(r, 400)); return { success: true, data: 1 } })
      })
      try {
        const client = createServiceClient('accounts', { env: { SERVICE_URL_SPEND: url }, retryBaseMs: 1 })
        const t0 = Date.now()
        const err = await rejects(client.call('spend', 'GET', '/internal/spend/slow', { timeoutMs: 50 }))
        expect(err.status).toBe(504)
        expect(Date.now() - t0 < 350).toBe(true)
        expect(hits).toBe(1)
      } finally { await app.close() }
    })
    itHttp('opens the circuit after repeated failures and then fails fast', async () => {
      let hits = 0
      const { app, url } = await startInternal('spend', (s) => {
        s.get('/boom', async (_r, reply) => { hits++; return reply.status(500).send({ success: false, error: { code: 'E', message: 'boom' } }) })
      })
      try {
        const client = createServiceClient('accounts', { env: { SERVICE_URL_SPEND: url }, breakerFailures: 3, breakerCooldownMs: 60_000, retryBaseMs: 1 })
        for (let i = 0; i < 3; i++) expect((await rejects(client.call('spend', 'GET', '/internal/spend/boom'))).status).toBe(500)
        expect(client.breakerState('spend')).toBe('open')
        const before = hits
        const fast = await rejects(client.call('spend', 'GET', '/internal/spend/boom'))
        expect(fast.status).toBe(503)
        expect(fast.code).toBe('GENERAL_004')
        expect(hits).toBe(before)
        // other targets are unaffected
        expect(client.breakerState('legacy')).toBe('closed')
      } finally { await app.close() }
    })
  })

  describe('platform: circuit breaker move and edge isolation', () => {
    it('the edge still exports the same CircuitBreaker class', () => {
      expect(EdgeBreaker === PlatformBreaker).toBe(true)
      const b = new EdgeBreaker(2, 1000)
      b.failure(); b.failure()
      expect(b.state).toBe('open')
      expect(b.allow().ok).toBe(false)
    })
    it('the edge answers 404 for /internal/* without contacting any upstream', async () => {
      let hits = 0
      const servers: http.Server[] = []
      const upstreams: Record<string, string> = {}
      for (const s of API_SERVICES) {
        const srv = http.createServer((_req, res) => { hits++; res.writeHead(200).end('{}') })
        await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
        servers.push(srv)
        upstreams[s.name] = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
      }
      const edge = await buildEdgeApp({ upstreams, logger: false })
      try {
        for (const url of ['/internal/identity/health', '/internal/accounts/users/1/assets', '/INTERNAL/identity/health']) {
          const res = await edge.inject({ method: 'GET', url, headers: { 'x-service-token': signServiceToken({ from: 'x', to: 'identity' }) } })
          expect(res.statusCode).toBe(404)
        }
        const post = await edge.inject({ method: 'POST', url: '/internal/identity/health', payload: {} })
        expect(post.statusCode).toBe(404)
        expect(hits).toBe(0)
      } finally {
        await edge.close()
        for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)) }
      }
    })
  })
}

if (require.main === module) {
  registerServiceCallTests()
  runner.run().then(() => process.exit(0)).catch(() => process.exit(1))
}
