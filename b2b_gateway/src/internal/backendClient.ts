import { SERVICE_NAME, signServiceToken } from './serviceToken.js'
import { internalSecret, serviceUrl, type InternalTarget } from './config.js'

// Typed client for the backend's internal API (/internal/<service>/*), the only way the gateway
// reads consumer-platform data (the legacy /b2b/v1 transforms and the erasure sweep). Each call
// signs a 60 s service token (iss = gateway, aud = the target service). Request and response
// bodies carry user data, so they are never logged and errors carry only the target and status.

export class InternalCallError extends Error {
  readonly statusCode: number
  constructor(public readonly target: string, public readonly status: number, message: string) {
    super(message)
    this.name = 'InternalCallError'
    // Read by the gateway's error handler: the backend being unreachable is a 503, anything else it
    // answers (a 4xx here is our bug) is a bad gateway
    this.statusCode = status >= 500 ? status : 502
  }
}

export type Row = Record<string, any>

/** Which of the partner asset column sets to read (each is the exact column list one transform needs). */
export type AssetView = 'estate' | 'portfolio' | 'insurance' | 'payroll'

/** What the legacy transforms read, wherever it comes from. Tests pass a stub. */
export interface PartnerDataSource {
  assets(userId: string, view: AssetView): Promise<Row[]>
  networthHistory(userId: string): Promise<Row[]>
  insuranceGap(userId: string): Promise<Row | undefined>
  insurancePolicies(userId: string): Promise<Row[]>
  salaryCredits(userId: string): Promise<Row>
  loanScorecard(userId: string, scorecardId: string): Promise<Row | undefined>
  identifierPresence(userId: string): Promise<{ hasAadhaar: boolean; hasPan: boolean }>
}

export interface BackendClientOptions {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

// DATE columns come over the wire as 'YYYY-MM-DD'. pg turns a DATE into a Date at LOCAL midnight,
// and that is what the transforms used to put in the partner JSON, so revive it the same way.
const DATE_COLUMNS = new Set(['maturity_date', 'opened_date', 'last_transaction_date', 'policy_end_date', 'month'])

export function reviveDates(row: Row): Row {
  const out: Row = { ...row }
  for (const k of DATE_COLUMNS) {
    const v = out[k]
    if (typeof v === 'string') {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
      if (m) out[k] = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    }
  }
  return out
}

const enc = encodeURIComponent

export class BackendClient implements PartnerDataSource {
  constructor(private readonly opts: BackendClientOptions = {}) {}

  async call<T>(target: InternalTarget, method: 'GET' | 'POST', path: string, opts: { query?: Record<string, string | number | undefined>; body?: unknown; onBehalfOf?: string } = {}): Promise<T> {
    const env = this.opts.env ?? process.env
    const base = serviceUrl(target, env)
    const secret = internalSecret(env)
    if (!base || !secret) {
      throw new InternalCallError(target, 503,
        `Internal API for ${target} is not configured (set SERVICE_URL_${target.toUpperCase()} or BACKEND_INTERNAL_URL, and INTERNAL_SERVICE_SECRET)`)
    }
    const qs = opts.query
      ? new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)] as [string, string])).toString()
      : ''
    const url = `${base.replace(/\/+$/, '')}/internal/${target}/${path.replace(/^\/+/, '')}${qs ? `?${qs}` : ''}`
    let res: Response
    try {
      res = await (this.opts.fetchImpl ?? fetch)(url, {
        method,
        headers: {
          'x-service-token': signServiceToken({ secret, to: target, onBehalfOf: opts.onBehalfOf, from: SERVICE_NAME }),
          accept: 'application/json',
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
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

  async assets(userId: string, view: AssetView): Promise<Row[]> {
    const d = await this.call<{ rows: Row[] }>('accounts', 'GET', `users/${enc(userId)}/partner/assets`, { query: { view }, onBehalfOf: userId })
    return d.rows.map(reviveDates)
  }

  async networthHistory(userId: string): Promise<Row[]> {
    const d = await this.call<{ rows: Row[] }>('accounts', 'GET', `users/${enc(userId)}/partner/networth-history`, { onBehalfOf: userId })
    return d.rows.map(reviveDates)
  }

  async insuranceGap(userId: string): Promise<Row | undefined> {
    const d = await this.call<{ row: Row | null }>('accounts', 'GET', `users/${enc(userId)}/partner/insurance-gap`, { onBehalfOf: userId })
    return d.row ?? undefined
  }

  async insurancePolicies(userId: string): Promise<Row[]> {
    const d = await this.call<{ rows: Row[] }>('accounts', 'GET', `users/${enc(userId)}/partner/insurance-policies`, { onBehalfOf: userId })
    return d.rows.map(reviveDates)
  }

  async salaryCredits(userId: string): Promise<Row> {
    const d = await this.call<{ row: Row }>('accounts', 'GET', `users/${enc(userId)}/partner/salary-credits`, { onBehalfOf: userId })
    return d.row
  }

  async loanScorecard(userId: string, scorecardId: string): Promise<Row | undefined> {
    const d = await this.call<{ row: Row | null }>('commerce', 'GET', `users/${enc(userId)}/loan-scorecards/${enc(scorecardId)}`, { onBehalfOf: userId })
    return d.row ?? undefined
  }

  async identifierPresence(userId: string): Promise<{ hasAadhaar: boolean; hasPan: boolean }> {
    return this.call('identity', 'GET', `users/${enc(userId)}/identifier-presence`, { onBehalfOf: userId })
  }

  /** Which of these user ids still exist in identity (batched by the caller, at most 500). */
  async existingUsers(ids: string[]): Promise<string[]> {
    const d = await this.call<{ existing: string[] }>('identity', 'POST', 'users/exists', { body: { ids } })
    if (!d || !Array.isArray(d.existing)) throw new InternalCallError('identity', 502, 'identity returned an unexpected answer')
    return d.existing
  }
}

let shared: BackendClient | undefined
/** The process-wide client (environment read at call time). */
export function backendClient(): BackendClient {
  return (shared ??= new BackendClient())
}
