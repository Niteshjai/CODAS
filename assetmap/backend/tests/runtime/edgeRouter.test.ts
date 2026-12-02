// Edge router tests: stub upstream HTTP servers on ephemeral ports, a real edge listening on an
// ephemeral port, requests via fetch. No DB or Redis needed.
// Standalone: npx tsx tests/runtime/edgeRouter.test.ts
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { describe, it, expect, runner } from '../testFramework'
import { buildEdgeApp, CircuitBreaker, type EdgeOptions } from '../../src/edge/edgeServer'
import { API_SERVICES } from '../../src/runtime/serviceMap'

type Mode = 'ok' | 'hang' | 'destroy' | 'fail500' | 'fail503'

interface Stub {
  name: string
  url: string
  mode: Mode
  hits: number
  last: { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer } | null
  stop: () => Promise<void>
}

async function startStub(name: string, port = 0): Promise<Stub> {
  const stub: Stub = { name, url: '', mode: 'ok', hits: 0, last: null, stop: async () => {} }
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/api/health/live') {
        if (stub.mode === 'hang') return // health probe times out too
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"success":true}')
        return
      }
      stub.hits++
      const body = Buffer.concat(chunks)
      stub.last = { method: req.method!, url: req.url!, headers: req.headers, body }
      if (stub.mode === 'hang') return
      if (stub.mode === 'destroy') { req.socket.destroy(); return }
      if (stub.mode === 'fail500') { res.writeHead(500, { 'content-type': 'application/json' }).end('{"success":false,"error":{"code":"X","message":"boom"}}'); return }
      if (stub.mode === 'fail503') { res.writeHead(503).end('down'); return }
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': [`access_token=${name}; Path=/; HttpOnly`, 'refresh_token=r; Path=/api/auth/refresh; HttpOnly'],
        'x-access-token': 'tok-' + name,
        'x-refresh-token': 'ref-' + name,
      })
      res.end(JSON.stringify({ service: name, method: req.method, url: req.url, bodyB64: body.toString('base64') }))
    })
  })
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r))
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  stub.stop = () => new Promise<void>(r => { for (const s of sockets) s.destroy(); server.close(() => r()) })
  return stub
}

interface Rig { stubs: Record<string, Stub>; app: FastifyInstance; base: string; close: () => Promise<void> }

async function rig(opts: Partial<EdgeOptions> = {}): Promise<Rig> {
  const stubs: Record<string, Stub> = {}
  const upstreams: Record<string, string> = {}
  for (const s of API_SERVICES) { stubs[s.name] = await startStub(s.name); upstreams[s.name] = stubs[s.name].url }
  const app = await buildEdgeApp({ upstreams, ...opts })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  return {
    stubs, app, base,
    close: async () => { await app.close(); await Promise.all(Object.values(stubs).map(s => s.stop())) },
  }
}

const json = async (res: Response) => JSON.parse(await res.text())

export function registerEdgeRouterTests() {
  describe('Edge router: routing and passthrough', () => {
    let r: Rig
    const setup = async () => { r = await rig() }
    const teardown = async () => { await r.close() }

    it('setup', setup)

    it('routes by longest prefix to the owning service', async () => {
      const cases: Array<[string, string]> = [
        ['/api/auth/login', 'identity'],
        ['/api/2fa/setup', 'identity'],
        ['/api/assets/land/search', 'accounts'],
        ['/api/assets', 'accounts'],
        ['/api/spend/summary', 'spend'],
        ['/api/estate/cases', 'legacy'],
        ['/api/family/vault', 'family'],
        ['/api/admin/billing/stats', 'commerce'],
        ['/api/plans/webhook/razorpay', 'commerce'],
      ]
      for (const [path, svc] of cases) {
        const res = await fetch(r.base + path)
        expect(res.status).toBe(200)
        expect((await json(res)).service).toBe(svc)
      }
    })

    it('answers 404 with the error envelope for unknown /api paths and lookalike prefixes', async () => {
      for (const path of ['/api/nope', '/api/authx/login', '/api']) {
        const res = await fetch(r.base + path)
        expect(res.status).toBe(404)
        const body = await json(res)
        expect(body.success).toBe(false)
        expect(body.error.code).toBe('GENERAL_003')
      }
    })

    it('forwards method, query string and JSON body unchanged', async () => {
      const payload = '{"a":1,  "b":"x y"}'
      const res = await fetch(r.base + '/api/spend/analyze?month=2026-11&x=a%20b', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: payload,
      })
      const body = await json(res)
      expect(body.method).toBe('PUT')
      expect(body.url).toBe('/api/spend/analyze?month=2026-11&x=a%20b')
      expect(Buffer.from(body.bodyB64, 'base64').toString()).toBe(payload)
    })

    it('streams binary and multipart bodies byte-identical', async () => {
      const bin = Buffer.alloc(300_000)
      for (let i = 0; i < bin.length; i++) bin[i] = (i * 31 + 7) & 0xff
      const boundary = '----edgeTest'
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`)
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
      const multipart = Buffer.concat([head, bin, tail])
      const res = await fetch(r.base + '/api/documents/upload', {
        method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: multipart,
      })
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.service).toBe('legacy')
      expect(Buffer.from(body.bodyB64, 'base64').equals(multipart)).toBe(true)
      expect(r.stubs.legacy.last!.headers['content-type']).toBe(`multipart/form-data; boundary=${boundary}`)
    })

    it('passes raw webhook bodies (any content type, odd whitespace) exactly', async () => {
      const raw = '{ "event" :"payment.captured",\n "id":  "evt_1" }\n'
      const res = await fetch(r.base + '/api/plans/webhook/razorpay', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': 'abc' }, body: raw,
      })
      const body = await json(res)
      expect(Buffer.from(body.bodyB64, 'base64').toString()).toBe(raw)
      expect(r.stubs.commerce.last!.headers['x-razorpay-signature']).toBe('abc')
      const res2 = await fetch(r.base + '/api/consent/callback', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'raw-bytes' })
      expect(Buffer.from((await json(res2)).bodyB64, 'base64').toString()).toBe('raw-bytes')
    })

    it('passes multiple set-cookie headers and x-access-token / x-refresh-token back', async () => {
      const res = await fetch(r.base + '/api/auth/refresh', { method: 'POST' })
      const cookies = res.headers.getSetCookie()
      expect(cookies).toHaveLength(2)
      expect(cookies[0]).toBe('access_token=identity; Path=/; HttpOnly')
      expect(cookies[1]).toBe('refresh_token=r; Path=/api/auth/refresh; HttpOnly')
      expect(res.headers.get('x-access-token')).toBe('tok-identity')
      expect(res.headers.get('x-refresh-token')).toBe('ref-identity')
    })

    it('forwards cookies and authorization to the service; sets forwarding headers and request id', async () => {
      await fetch(r.base + '/api/assets', { headers: { cookie: 'access_token=abc', 'x-forwarded-for': '203.0.113.9' } })
      const h = r.stubs.accounts.last!.headers
      expect(h.cookie).toBe('access_token=abc')
      expect(h['x-forwarded-for']).toBe('203.0.113.9, 127.0.0.1')
      expect(h['x-forwarded-proto']).toBe('http')
      expect(h['x-forwarded-host']).toBe(r.base.replace('http://', ''))
      expect(Boolean(h['x-request-id'])).toBe(true)
      expect(h['connection'] === undefined || h['connection'] === 'keep-alive').toBe(true)

      const res = await fetch(r.base + '/api/assets', { headers: { 'x-request-id': 'req-123' } })
      expect(r.stubs.accounts.last!.headers['x-request-id']).toBe('req-123')
      expect(res.headers.get('x-request-id')).toBe('req-123')
    })

    it('passes 5xx answers from a service through unchanged', async () => {
      r.stubs.spend.mode = 'fail500'
      const res = await fetch(r.base + '/api/spend/x')
      expect(res.status).toBe(500)
      expect((await json(res)).error.message).toBe('boom')
      r.stubs.spend.mode = 'ok'
    })

    it('teardown', teardown)
  })

  describe('Edge router: failure isolation', () => {
    it('a stopped upstream gives a fast 503 envelope while other services keep working', async () => {
      const r = await rig()
      await r.stubs.spend.stop()
      const t = Date.now()
      const res = await fetch(r.base + '/api/spend/summary')
      expect(Date.now() - t).toBeLessThan(2000)
      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toContain('application/json')
      const body = await json(res)
      expect(body.success).toBe(false)
      expect(body.error.code).toBe('GENERAL_004')
      expect(body.error.message).toBe('Spend analytics is temporarily unavailable. Other features still work.')
      const ok = await fetch(r.base + '/api/assets')
      expect(ok.status).toBe(200)
      await r.close()
    })

    it('a hanging upstream gives 504 within the timeout', async () => {
      const r = await rig({ timeoutMs: 400 })
      r.stubs.family.mode = 'hang'
      const t = Date.now()
      const res = await fetch(r.base + '/api/family/vault')
      const took = Date.now() - t
      expect(res.status).toBe(504)
      expect(took).toBeGreaterThanOrEqual(300)
      expect(took).toBeLessThan(2500) // undici's timers have ~1 s granularity
      expect((await json(res)).error.message).toContain('Family vault')
      expect((await fetch(r.base + '/api/assets')).status).toBe(200)
      await r.close()
    })

    it('per-service timeout override applies', async () => {
      const r = await rig({ timeoutMs: 300, serviceTimeoutMs: { legacy: 3000 } })
      r.stubs.accounts.mode = 'hang'
      r.stubs.legacy.mode = 'hang'
      const t1 = Date.now()
      expect((await fetch(r.base + '/api/assets')).status).toBe(504)
      expect(Date.now() - t1).toBeLessThan(2000)
      const t2 = Date.now()
      expect((await fetch(r.base + '/api/estate/x')).status).toBe(504)
      expect(Date.now() - t2).toBeGreaterThanOrEqual(2500)
      await r.close()
    })

    it('a connection reset by the upstream gives 503', async () => {
      const r = await rig()
      r.stubs.commerce.mode = 'destroy'
      expect((await fetch(r.base + '/api/support/tickets')).status).toBe(503)
      await r.close()
    })

    it('breaker opens after N failures, fails fast without contacting the upstream, then closes after a half-open probe', async () => {
      const r = await rig({ breakerFailures: 3, breakerCooldownMs: 400 })
      r.stubs.spend.mode = 'destroy'
      for (let i = 0; i < 3; i++) expect((await fetch(r.base + '/api/spend/a')).status).toBe(503)
      const hitsAtOpen = r.stubs.spend.hits
      expect(hitsAtOpen).toBe(3)

      // open: fail fast, no upstream contact, retry-after set
      r.stubs.spend.mode = 'ok'
      const fast = await fetch(r.base + '/api/spend/a')
      expect(fast.status).toBe(503)
      expect(Boolean(fast.headers.get('retry-after'))).toBe(true)
      expect(r.stubs.spend.hits).toBe(hitsAtOpen)

      // other service unaffected
      expect((await fetch(r.base + '/api/assets')).status).toBe(200)

      // after cool-down one probe goes through, succeeds, circuit closes
      await new Promise(res => setTimeout(res, 500))
      expect((await fetch(r.base + '/api/spend/a')).status).toBe(200)
      expect(r.stubs.spend.hits).toBe(hitsAtOpen + 1)
      expect((await fetch(r.base + '/api/spend/a')).status).toBe(200)
      expect(r.app.edge.breakers.get('spend')!.state).toBe('closed')
      await r.close()
    })

    it('a failed half-open probe re-opens the circuit', async () => {
      const r = await rig({ breakerFailures: 2, breakerCooldownMs: 300 })
      r.stubs.spend.mode = 'destroy'
      for (let i = 0; i < 2; i++) await fetch(r.base + '/api/spend/a')
      await new Promise(res => setTimeout(res, 400))
      expect((await fetch(r.base + '/api/spend/a')).status).toBe(503) // probe, fails
      const hits = r.stubs.spend.hits
      expect((await fetch(r.base + '/api/spend/a')).status).toBe(503) // open again: no contact
      expect(r.stubs.spend.hits).toBe(hits)
      await r.close()
    })

    it('service 5xx (not 502/503/504) does not trip the breaker', async () => {
      const r = await rig({ breakerFailures: 2 })
      r.stubs.spend.mode = 'fail500'
      for (let i = 0; i < 4; i++) expect((await fetch(r.base + '/api/spend/a')).status).toBe(500)
      expect(r.stubs.spend.hits).toBe(4)
      expect(r.app.edge.breakers.get('spend')!.state).toBe('closed')
      await r.close()
    })

    it('CircuitBreaker unit: allows exactly one probe in half-open', () => {
      const b = new CircuitBreaker(2, 1000)
      b.failure(0); b.failure(0)
      expect(b.state).toBe('open')
      expect(b.allow(500).ok).toBe(false)
      expect(b.allow(1500).ok).toBe(true)
      expect(b.state).toBe('half_open')
      expect(b.allow(1501).ok).toBe(false)
      b.success()
      expect(b.state).toBe('closed')
    })
  })

  describe('Edge router: health and shutdown', () => {
    it('/api/health/live is always 200 and answered by the edge', async () => {
      const r = await rig()
      for (const s of Object.values(r.stubs)) await s.stop()
      const res = await fetch(r.base + '/api/health/live')
      expect(res.status).toBe(200)
      expect((await json(res)).data.status).toBe('alive')
      await r.close()
    })

    it('/api/health is healthy, degraded (still 200) with one service down, down (503) with all down', async () => {
      const r = await rig({ healthCacheMs: 0, healthTimeoutMs: 500 })
      let res = await fetch(r.base + '/api/health')
      expect(res.status).toBe(200)
      let body = await json(res)
      expect(body.data.status).toBe('healthy')
      expect(body.data.services.identity).toBe('up')

      await r.stubs.spend.stop()
      res = await fetch(r.base + '/api/health')
      expect(res.status).toBe(200)
      body = await json(res)
      expect(body.success).toBe(true)
      expect(body.data.status).toBe('degraded')
      expect(body.data.services.spend).toBe('down')
      expect(body.data.services.accounts).toBe('up')

      for (const s of Object.values(r.stubs)) await s.stop()
      res = await fetch(r.base + '/api/health')
      expect(res.status).toBe(503)
      expect((await json(res)).data.status).toBe('down')
      await r.close()
    })

    it('/api/health reports circuit_open and hanging services as down without hanging', async () => {
      const r = await rig({ healthCacheMs: 0, healthTimeoutMs: 300, breakerFailures: 1, breakerCooldownMs: 5000 })
      r.stubs.commerce.mode = 'destroy'
      await fetch(r.base + '/api/support/x')
      r.stubs.family.mode = 'hang'
      const t = Date.now()
      const body = await json(await fetch(r.base + '/api/health'))
      expect(Date.now() - t).toBeLessThan(1500)
      expect(body.data.services.commerce).toBe('circuit_open')
      expect(body.data.services.family).toBe('down')
      expect(body.data.status).toBe('degraded')
      await r.close()
    })

    it('/api/health caches results briefly', async () => {
      const r = await rig({ healthCacheMs: 5000 })
      await fetch(r.base + '/api/health')
      await r.stubs.identity.stop()
      const body = await json(await fetch(r.base + '/api/health'))
      expect(body.data.services.identity).toBe('up') // cached
      await r.close()
    })

    it('close() finishes and draining makes health report shutting_down', async () => {
      const r = await rig()
      r.app.edge.draining = true
      expect((await fetch(r.base + '/api/health/live')).status).toBe(503)
      expect((await fetch(r.base + '/api/health')).status).toBe(503)
      await r.close()
    })
  })
}

if (require.main === module) {
  registerEdgeRouterTests()
  runner.run().then(({ totalFailed }) => process.exit(totalFailed ? 1 : 0))
}
