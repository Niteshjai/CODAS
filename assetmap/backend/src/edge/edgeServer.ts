// The public edge router of the split consumer backend.
//
// The frontend keeps calling one origin (/api/*). The edge looks up the owning API service with
// ownerOf() (src/runtime/serviceMap.ts) and streams the request to it with @fastify/reply-from.
// Its job is failure isolation: when one service is down or slow only its routes fail (fast, with a
// clean JSON 503/504 envelope) and every other service keeps working.
//
// What the edge deliberately does NOT do: CORS, helmet, rate limiting, auth, body parsing, cookie
// handling. Each service does those itself, and the edge passes requests/responses through
// untouched (bodies are streamed unparsed, so HMAC-verified webhooks see the exact raw bytes;
// multiple set-cookie headers and x-access-token / x-refresh-token headers are preserved).
//
// Forwarded headers: the edge appends the connecting socket address to x-forwarded-for and sets
// x-forwarded-proto / x-forwarded-host / x-request-id. API services therefore sit one proxy hop
// behind the edge and must set TRUST_PROXY_HOPS = (the edge's own TRUST_PROXY_HOPS) + 1 to see the
// real client IP.
//
// Circuit breakers are per upstream and per edge process (not shared between edge instances).
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import replyFrom from '@fastify/reply-from'
import { randomUUID } from 'node:crypto'
import { API_SERVICES, EDGE_PORT, serviceUrlVar, type ApiService } from '../runtime/serviceMap'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

export interface EdgeOptions {
  /** Upstream base URL per API service name, e.g. { identity: 'http://127.0.0.1:3101' } */
  upstreams: Record<string, string>
  /** Per-request upstream timeout in ms (default 15000) */
  timeoutMs?: number
  /** Per-service timeout overrides in ms, by service name (e.g. { legacy: 60000 }) */
  serviceTimeoutMs?: Record<string, number>
  /** Consecutive failures that open a circuit (default 5) */
  breakerFailures?: number
  /** How long an open circuit fails fast before one probe is let through (default 10000 ms) */
  breakerCooldownMs?: number
  /** Timeout of the /api/health probe to each upstream (default 1500 ms) */
  healthTimeoutMs?: number
  /** How long a /api/health result is cached (default 2000 ms) */
  healthCacheMs?: number
  /** Number of proxy hops in front of the edge whose x-forwarded-* headers are trusted (default 0) */
  trustProxyHops?: number
  logger?: boolean
}

export const DEFAULT_TIMEOUT_MS = 15_000
/** Documents / estate uploads and PDF generation are slower; other services use the default. */
export const DEFAULT_SERVICE_TIMEOUT_MS: Record<string, number> = { legacy: 60_000 }

/** Plain-language area names for the 503/504 messages. */
const AREA: Record<string, string> = {
  identity: 'Sign-in and account settings are',
  accounts: 'Your accounts and assets are',
  spend: 'Spend analytics is',
  legacy: 'Estate, documents and nominee tools are',
  family: 'Family vault is',
  commerce: 'Plans, billing and support are',
}
const areaOf = (service: string) => AREA[service] ?? `The ${service} area is`

// ─────────────────────────────────────────────
// Circuit breaker
// ─────────────────────────────────────────────

export type CircuitState = 'closed' | 'open' | 'half_open'

export class CircuitBreaker {
  private failures = 0
  private openedAt = 0
  private probing = false
  state: CircuitState = 'closed'

  constructor(private readonly threshold: number, private readonly cooldownMs: number, private readonly onTransition?: (to: CircuitState) => void) {}

  /** May a request go to the upstream now? Otherwise fail fast; retryAfterSec says when to retry. */
  allow(now = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
    if (this.state === 'closed') return { ok: true }
    if (this.state === 'open') {
      const left = this.cooldownMs - (now - this.openedAt)
      if (left > 0) return { ok: false, retryAfterSec: Math.max(1, Math.ceil(left / 1000)) }
      this.set('half_open')
      this.probing = true
      return { ok: true } // the single probe
    }
    // half_open: one probe is already in flight
    if (this.probing) return { ok: false, retryAfterSec: 1 }
    this.probing = true
    return { ok: true }
  }

  success() {
    this.failures = 0
    this.probing = false
    if (this.state !== 'closed') this.set('closed')
  }

  failure(now = Date.now()) {
    this.probing = false
    if (this.state === 'half_open') return this.trip(now)
    if (this.state === 'closed' && ++this.failures >= this.threshold) this.trip(now)
  }

  /** A probe that ended without a verdict (e.g. client aborted) must not wedge half-open. */
  release() { this.probing = false }

  private trip(now: number) {
    this.openedAt = now
    this.failures = 0
    this.set('open')
  }

  private set(to: CircuitState) {
    if (this.state === to) return
    this.state = to
    this.onTransition?.(to)
  }
}

// ─────────────────────────────────────────────
// App
// ─────────────────────────────────────────────

interface EdgeState {
  draining: boolean
  breakers: Map<string, CircuitBreaker>
}

declare module 'fastify' {
  interface FastifyInstance {
    edge: EdgeState
  }
}

const sendUnavailable = (reply: FastifyReply, status: 503 | 504, service: string, retryAfterSec?: number) => {
  if (retryAfterSec) reply.header('retry-after', String(retryAfterSec))
  reply.header('cache-control', 'no-store')
  return reply.status(status).send(errorResponse(
    ERROR_CODES.SERVICE_UNAVAILABLE,
    status === 504
      ? `${areaOf(service)} taking too long to respond. Other features still work.`
      : `${areaOf(service)} temporarily unavailable. Other features still work.`,
  ))
}

/** Is an error from reply-from a timeout (-> 504) rather than a refused/reset connection (-> 503)? */
function isTimeout(err: any): boolean {
  const code = err?.cause?.code ?? err?.code
  return err?.statusCode === 504 || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT'
    || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'FST_REPLY_FROM_TIMEOUT' || code === 'FST_REPLY_FROM_GATEWAY_TIMEOUT'
}

export async function buildEdgeApp(opts: EdgeOptions): Promise<FastifyInstance> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const serviceTimeouts = { ...DEFAULT_SERVICE_TIMEOUT_MS, ...(opts.serviceTimeoutMs ?? {}) }
  const threshold = opts.breakerFailures ?? 5
  const cooldownMs = opts.breakerCooldownMs ?? 10_000
  const healthTimeoutMs = opts.healthTimeoutMs ?? 1500
  const healthCacheMs = opts.healthCacheMs ?? 2000
  const hops = opts.trustProxyHops ?? 0

  const app = Fastify({
    logger: opts.logger
      ? { level: process.env.LOG_LEVEL || 'info', serializers: { req: (req) => ({ method: req.method, url: String(req.url).split('?')[0] }) } }
      : false,
    disableRequestLogging: true,
    trustProxy: (_address: string, hop: number) => hop < hops,
    exposeHeadRoutes: false,
    forceCloseConnections: 'idle',
    // request ids come from the client or are generated; never log headers
    genReqId: (req) => String(req.headers['x-request-id'] || randomUUID()),
    requestIdHeader: false,
  })

  const state: EdgeState = { draining: false, breakers: new Map() }
  app.decorate('edge', state)

  const services = API_SERVICES.filter(s => opts.upstreams[s.name])
  const upstreamOf = (s: ApiService) => opts.upstreams[s.name].replace(/\/+$/, '')
  for (const s of services) {
    state.breakers.set(s.name, new CircuitBreaker(threshold, cooldownMs, (to) => {
      app.log.warn({ service: s.name, circuit: to }, 'circuit breaker transition')
    }))
  }

  // Bodies are streamed through untouched: no JSON/multipart/form parsing at the edge.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload))

  await app.register(replyFrom, { maxRetriesOn503: 0, disableRequestLogging: true, undici: { connections: 128 } })

  app.setErrorHandler((error: any, _request, reply) => {
    app.log.warn({ err: { message: error.message, code: (error as any).code } }, 'edge error')
    const status = (error as any).statusCode && (error as any).statusCode >= 400 ? (error as any).statusCode : 500
    reply.status(status).send(errorResponse(status >= 500 ? ERROR_CODES.INTERNAL_ERROR : ERROR_CODES.VALIDATION_ERROR, status >= 500 ? 'An unexpected error occurred' : error.message))
  })
  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Route not found'))
  })

  // ── Health (answered by the edge itself) ────────────────────
  app.get('/api/health/live', async (_request, reply) => {
    reply.status(state.draining ? 503 : 200).send(successResponse({ status: state.draining ? 'shutting_down' : 'alive' }))
  })

  type ServiceStatus = 'up' | 'down' | 'circuit_open'
  let healthCache: { at: number; value: Promise<Record<string, ServiceStatus>> } | null = null
  const probe = async (s: ApiService): Promise<ServiceStatus> => {
    if (state.breakers.get(s.name)?.state === 'open') return 'circuit_open'
    try {
      const res = await fetch(`${upstreamOf(s)}/api/health/live`, { signal: AbortSignal.timeout(healthTimeoutMs) })
      await res.arrayBuffer().catch(() => undefined)
      return res.ok ? 'up' : 'down'
    } catch {
      return 'down'
    }
  }
  const serviceHealth = () => {
    const now = Date.now()
    if (!healthCache || now - healthCache.at > healthCacheMs) {
      healthCache = {
        at: now,
        value: Promise.all(services.map(async s => [s.name, await probe(s)] as const)).then(Object.fromEntries),
      }
    }
    return healthCache.value
  }

  // Compatible with the frontend connectivity probe (networkStore): any HTTP answer means the
  // network path works, so one down service answers 200 'degraded'; 503 only when all are down.
  app.get('/api/health', async (_request, reply) => {
    if (state.draining) {
      return reply.status(503).send(successResponse({ status: 'shutting_down', timestamp: new Date().toISOString() }))
    }
    const svc = await serviceHealth()
    const values = Object.values(svc)
    const upCount = values.filter(v => v === 'up').length
    const status = upCount === values.length ? 'healthy' : upCount === 0 ? 'down' : 'degraded'
    reply.header('cache-control', 'no-store')
    reply.status(status === 'down' ? 503 : 200).send(successResponse({ status, timestamp: new Date().toISOString(), services: svc }))
  })

  // ── Proxy ───────────────────────────────────────────────────
  const proxy = (s: ApiService) => async function (request: FastifyRequest, reply: FastifyReply) {
    const started = Date.now()
    const path = request.raw.url!.split('?')[0]
    const breaker = state.breakers.get(s.name)!
    const gate = breaker.allow()
    if (!gate.ok) {
      app.log.debug({ method: request.method, path, service: s.name, status: 503, circuit: 'open' }, 'proxy fast-fail')
      return sendUnavailable(reply, 503, s.name, gate.retryAfterSec)
    }
    const timeout = serviceTimeouts[s.name] ?? timeoutMs
    let settled = false
    reply.header('x-request-id', request.id)
    reply.from(upstreamOf(s) + request.raw.url!, {
      timeout,
      rewriteRequestHeaders: (req, headers) => {
        const h: Record<string, any> = { ...headers }
        delete h.host
        const prior = req.headers['x-forwarded-for']
        const peer = req.raw.socket.remoteAddress
        h['x-forwarded-for'] = [Array.isArray(prior) ? prior.join(', ') : prior, peer].filter(Boolean).join(', ')
        h['x-forwarded-proto'] = req.protocol
        h['x-forwarded-host'] = req.host
        h['x-request-id'] = req.id
        return h
      },
      onResponse: (req, rep, res) => {
        settled = true
        const code = res.statusCode
        if (code === 502 || code === 503 || code === 504) breaker.failure(); else breaker.success()
        app.log.debug({ method: req.method, path, service: s.name, status: code, ms: Date.now() - started }, 'proxied')
        rep.send(res.stream)
      },
      onError: (rep, { error }) => {
        settled = true
        const status = isTimeout(error) ? 504 : 503
        breaker.failure()
        app.log.warn({ method: request.method, path, service: s.name, status, ms: Date.now() - started, code: (error as any)?.cause?.code ?? (error as any)?.code }, 'upstream failure')
        if (!rep.sent) sendUnavailable(rep as FastifyReply, status, s.name)
      },
    })
    // reply-from owns the reply; make sure a half-open probe is released if the client goes away
    reply.raw.once('close', () => { if (!settled) breaker.release() })
    return reply
  }

  for (const s of services) {
    const handler = proxy(s)
    for (const p of s.prefixes) {
      app.all(p, handler)
      app.all(`${p}/*`, handler)
    }
  }
  // Routes are registered per owned prefix, so the most specific prefix wins (same result as
  // ownerOf's longest match). Anything else under /api (including services without an upstream) is unknown
  app.all('/api/*', async (_request, reply) => reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Route not found')))

  await app.ready()
  return app
}

// ─────────────────────────────────────────────
// Process entry
// ─────────────────────────────────────────────

export async function startEdge(): Promise<void> {
  const num = (v: string | undefined, d: number) => { const n = parseInt(v ?? '', 10); return Number.isFinite(n) && n > 0 ? n : d }
  const upstreams: Record<string, string> = {}
  const serviceTimeoutMs: Record<string, number> = {}
  for (const s of API_SERVICES) {
    upstreams[s.name] = process.env[serviceUrlVar(s.name)] || `http://127.0.0.1:${s.port}`
    const t = num(process.env[`EDGE_UPSTREAM_TIMEOUT_MS_${s.name.toUpperCase()}`], 0)
    if (t) serviceTimeoutMs[s.name] = t
  }
  const port = num(process.env.PORT, EDGE_PORT)
  const trustProxyHops = parseInt(process.env.TRUST_PROXY_HOPS || (process.env.NODE_ENV === 'production' ? '1' : '0'), 10) || 0

  const app = await buildEdgeApp({
    upstreams,
    timeoutMs: num(process.env.EDGE_UPSTREAM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    serviceTimeoutMs,
    breakerFailures: num(process.env.EDGE_BREAKER_FAILURES, 5),
    breakerCooldownMs: num(process.env.EDGE_BREAKER_COOLDOWN_MS, 10_000),
    trustProxyHops,
    logger: true,
  })

  await app.listen({ port, host: '0.0.0.0' })
  app.log.info({
    port,
    trustProxyHops,
    routes: API_SERVICES.map(s => ({ service: s.name, prefixes: s.prefixes, upstream: upstreams[s.name], timeoutMs: serviceTimeoutMs[s.name] ?? DEFAULT_SERVICE_TIMEOUT_MS[s.name] ?? num(process.env.EDGE_UPSTREAM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS) })),
  }, 'edge router started (services must set TRUST_PROXY_HOPS = edge hops + 1)')

  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    app.edge.draining = true
    app.log.info({ signal }, 'edge shutting down: draining in-flight requests')
    const limit = num(process.env.EDGE_SHUTDOWN_TIMEOUT_MS, 20_000)
    const timer = setTimeout(() => { app.log.warn('edge shutdown timed out; exiting'); process.exit(0) }, limit)
    timer.unref()
    try { await app.close() } catch (err) { app.log.error(err) }
    process.exit(0)
  }
  process.once('SIGTERM', () => { void shutdown('SIGTERM') })
  process.once('SIGINT', () => { void shutdown('SIGINT') })
}
