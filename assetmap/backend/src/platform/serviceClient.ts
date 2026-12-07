// Synchronous service-to-service calls.
//
//   await serviceClient.call<Assets>('accounts', 'GET', '/internal/accounts/users/123/assets', { onBehalfOf: '123' })
//
// Discovery: a target hosted by this process (buildApiApp registers its app and services via
// setLocalApp) is called in-process with app.inject, still with a signed token so the guard runs.
// Otherwise SERVICE_URL_<NAME> is used over HTTP. Neither -> ServiceCallError 503.
// Timeouts, retries (idempotent calls only: 2 retries with jittered backoff on network errors and
// 502/503/504) and a per-target circuit breaker. Debug logs never contain bodies.
import type { FastifyInstance } from 'fastify'
import { CircuitBreaker } from './circuitBreaker'
import { signServiceToken } from './serviceToken'
import { API_SERVICES, serviceUrlVar } from '../runtime/serviceMap'
import { ERROR_CODES } from '../utils/constants'
import { logger } from '../utils/logger'

export class ServiceCallError extends Error {
  constructor(
    public readonly target: string,
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ServiceCallError'
  }
}

export interface ServiceCallOptions {
  body?: unknown
  query?: Record<string, string | number | boolean | undefined>
  /** User id the call is made for (becomes the token's sub, request.serviceCaller.onBehalfOf) */
  onBehalfOf?: string
  /** Default 5000 */
  timeoutMs?: number
  /** Allow retries. Default: true for GET/HEAD, false otherwise */
  idempotent?: boolean
  /**
   * The calling service (the token's iss). Default: the client's self, which is `all` in the
   * all-in-one process, so service code should pass its own name for routes that check the caller.
   */
  as?: string
}

export interface ServiceClientOptions {
  timeoutMs?: number
  retries?: number
  retryBaseMs?: number
  breakerFailures?: number
  breakerCooldownMs?: number
  /** Env to read SERVICE_URL_* from (default process.env) */
  env?: NodeJS.ProcessEnv
}

export interface ServiceClient {
  self: string
  call<T = unknown>(target: string, method: string, path: string, opts?: ServiceCallOptions): Promise<T>
  /** Test helper: forget breaker state */
  resetBreakers(): void
  breakerState(target: string): string
}

// Apps hosted by this process, by service name. Shared by every client in the process. Each service
// keeps a stack: an app that closes restores the one registered before it (tests build several apps).
const localApps = new Map<string, FastifyInstance>()
const localAppStacks = new Map<string, FastifyInstance[]>()
let defaultSelf = 'all'

/** Called by buildApiApp: this process serves `services` through `app`. Removed when the app closes. */
export function setLocalApp(app: FastifyInstance, services: string[]): void {
  for (const s of services) {
    const stack = localAppStacks.get(s) ?? []
    stack.push(app)
    localAppStacks.set(s, stack)
    localApps.set(s, app)
  }
  defaultSelf = services.length === 1 ? services[0] : 'all'
  app.addHook('onClose', async () => {
    for (const s of services) {
      const stack = (localAppStacks.get(s) ?? []).filter(a => a !== app)
      localAppStacks.set(s, stack)
      const top = stack[stack.length - 1]
      if (top) localApps.set(s, top); else localApps.delete(s)
    }
  })
}

/** Names of services currently served in-process. */
export const localServices = () => [...localApps.keys()]

/**
 * Test helper: runs `fn` as if this process hosted no service at all (the test runner hosts
 * every service in-process, so "unreachable" has to be simulated), then restores the apps.
 */
export async function withoutLocalApps<T>(fn: () => Promise<T>): Promise<T> {
  const saved = [...localApps.entries()]
  localApps.clear()
  try {
    return await fn()
  } finally {
    for (const [name, app] of saved) if (!localApps.has(name)) localApps.set(name, app)
  }
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const RETRY_STATUS = new Set([502, 503, 504])

function unavailable(target: string, message: string, status = 503) {
  return new ServiceCallError(target, status, ERROR_CODES.SERVICE_UNAVAILABLE, message)
}

interface RawResult { status: number; text: string }

export function createServiceClient(self?: string, options: ServiceClientOptions = {}): ServiceClient {
  const breakers = new Map<string, CircuitBreaker>()
  const breaker = (t: string) => {
    let b = breakers.get(t)
    if (!b) breakers.set(t, b = new CircuitBreaker(options.breakerFailures ?? 5, options.breakerCooldownMs ?? 10_000))
    return b
  }
  const client: ServiceClient = {
    get self() { return self ?? defaultSelf },
    resetBreakers: () => breakers.clear(),
    breakerState: (t) => breakers.get(t)?.state ?? 'closed',
    call: async <T>(target: string, method: string, path: string, opts: ServiceCallOptions = {}): Promise<T> => {
      const from = opts.as ?? client.self
      const m = method.toUpperCase()
      if (!path.startsWith(`/internal/${target}/`)) {
        throw new ServiceCallError(target, 400, ERROR_CODES.VALIDATION_ERROR, `Service call path must start with /internal/${target}/`)
      }
      const local = localApps.get(target)
      const baseUrl = local ? undefined : (options.env ?? process.env)[serviceUrlVar(target)]
      if (!local && (!baseUrl || !API_SERVICES.some(s => s.name === target))) {
        throw unavailable(target, `Service ${target} is not reachable from this process`)
      }

      const qs = opts.query
        ? new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)] as [string, string])).toString()
        : ''
      const url = qs ? `${path}?${qs}` : path
      const timeoutMs = opts.timeoutMs ?? options.timeoutMs ?? 5000
      const idempotent = opts.idempotent ?? (m === 'GET' || m === 'HEAD')
      const maxRetries = idempotent ? (options.retries ?? 2) : 0
      const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body)

      const cb = breaker(target)
      const gate = cb.allow()
      if (!gate.ok) {
        throw unavailable(target, `Service ${target} is temporarily unavailable (circuit open, retry in ${gate.retryAfterSec}s)`)
      }

      const started = Date.now()
      let last: ServiceCallError | undefined
      let result: RawResult | undefined
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
          const base = (options.retryBaseMs ?? 100) * 2 ** (attempt - 1)
          await sleep(base / 2 + Math.random() * base / 2)
        }
        const headers: Record<string, string> = {
          'x-service-token': signServiceToken({ from, to: target, onBehalfOf: opts.onBehalfOf }),
          accept: 'application/json',
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
        }
        try {
          result = local
            ? await injectOnce(local, m, url, headers, payload, timeoutMs)
            : await fetchOnce(baseUrl!, m, url, headers, payload, timeoutMs)
        } catch (err) {
          const timedOut = (err as Error).name === 'TimeoutError'
          last = unavailable(target, timedOut ? `Service ${target} timed out after ${timeoutMs}ms` : `Service ${target} is not reachable`, timedOut ? 504 : 503)
          if (timedOut) break // never retry a timeout: it would multiply the wait
          continue
        }
        if (RETRY_STATUS.has(result.status) && attempt < maxRetries) { last = undefined; continue }
        break
      }

      const status = result?.status ?? last?.status ?? 503
      logger.debug('service call', { target, method: m, path, status, durationMs: Date.now() - started })

      if (!result) {
        cb.failure()
        throw last!
      }
      if (result.status >= 500) cb.failure(); else cb.success()
      let body: any
      try { body = result.text ? JSON.parse(result.text) : undefined } catch { body = undefined }
      if (result.status >= 200 && result.status < 300) {
        return (body && typeof body === 'object' && 'data' in body ? body.data : body) as T
      }
      throw new ServiceCallError(
        target, result.status,
        typeof body?.error?.code === 'string' ? body.error.code : (result.status >= 500 ? ERROR_CODES.SERVICE_UNAVAILABLE : ERROR_CODES.INTERNAL_ERROR),
        typeof body?.error?.message === 'string' ? body.error.message : `Service ${target} returned ${result.status}`,
      )
    },
  }
  return client
}

async function fetchOnce(base: string, method: string, url: string, headers: Record<string, string>, payload: string | undefined, timeoutMs: number): Promise<RawResult> {
  const res = await fetch(base.replace(/\/+$/, '') + url, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) })
  return { status: res.status, text: await res.text() }
}

async function injectOnce(app: FastifyInstance, method: string, url: string, headers: Record<string, string>, payload: string | undefined, timeoutMs: number): Promise<RawResult> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs)
  })
  try {
    const res = await Promise.race([app.inject({ method: method as any, url, headers, payload }), timeout])
    return { status: res.statusCode, text: res.body }
  } finally {
    clearTimeout(timer)
  }
}

/** The process-wide client; its identity follows the services this process serves. */
export const serviceClient: ServiceClient = createServiceClient()
