import { config } from '../config'
import { SERVICE_NAME, signServiceToken } from './serviceToken'

// Minimal client for the backend's internal API (/internal/<service>/*). The worker is part of the
// accounts service but cannot import backend code and no longer reads other services' tables:
// unclaimed-asset findings come from legacy, the PAN (only for the optional MCA21 lookup) from
// identity. Request/response bodies are never logged (they carry encrypted identifiers).

export class InternalCallError extends Error {
  constructor(public readonly target: string, public readonly status: number, message: string) {
    super(message)
    this.name = 'InternalCallError'
  }
}

export interface InternalCallOptions {
  query?: Record<string, string | number | undefined>
  onBehalfOf?: string
  timeoutMs?: number
  /** Test hooks */
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
}

/** GET /internal/<target>/<path> and return the envelope's data. */
export async function internalGet<T>(target: 'legacy' | 'identity', path: string, opts: InternalCallOptions = {}): Promise<T> {
  const env = opts.env ?? process.env
  const base = config.serviceUrl(target, env)
  const secret = config.internalSecret(env)
  if (!base || !secret) {
    throw new InternalCallError(target, 503,
      `Internal API for ${target} is not configured (set SERVICE_URL_${target.toUpperCase()} or BACKEND_INTERNAL_URL, and INTERNAL_SERVICE_SECRET)`)
  }
  const url = `/internal/${target}/${path.replace(/^\/+/, '')}`
  const qs = opts.query
    ? new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)] as [string, string])).toString()
    : ''
  let res: Response
  try {
    res = await (opts.fetchImpl ?? fetch)(base.replace(/\/+$/, '') + url + (qs ? `?${qs}` : ''), {
      method: 'GET',
      headers: {
        'x-service-token': signServiceToken({ secret, to: target, onBehalfOf: opts.onBehalfOf, from: SERVICE_NAME }),
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    })
  } catch (err: any) {
    throw new InternalCallError(target, 503, `${target} service is not reachable (${err?.name === 'TimeoutError' ? 'timeout' : 'network error'})`)
  }
  let body: any
  try { body = await res.json() } catch { body = undefined }
  if (!res.ok) {
    throw new InternalCallError(target, res.status, typeof body?.error?.message === 'string' ? body.error.message : `${target} returned ${res.status}`)
  }
  return (body && typeof body === 'object' && 'data' in body ? body.data : body) as T
}
