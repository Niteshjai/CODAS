// Client for the institution console API (/console/* on the B2B gateway, ADR 0011).
//
// The gateway is reached through VITE_GATEWAY_URL (default "/gateway", which the Vite dev server
// and the production proxy forward to the gateway with the prefix removed). The session lives in an
// httpOnly SameSite=Strict cookie, so console and gateway must share a site. Every state-changing
// request carries X-Console-Request and the CSRF token; environment-scoped routes get
// X-Console-Environment. STEP_UP_REQUIRED opens the step-up dialog and retries the request once.
import { useConsoleStore } from './store'

export const GATEWAY_BASE = ((import.meta.env.VITE_GATEWAY_URL as string | undefined) ?? '/gateway').replace(/\/$/, '')
const API = `${GATEWAY_BASE}/console`

export class ConsoleApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>
  readonly requestId?: string
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>, requestId?: string) {
    super(message)
    this.name = 'ConsoleApiError'
    this.status = status
    this.code = code
    this.details = details
    this.requestId = requestId
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface RequestOptions {
  body?: unknown
  /** Raw bytes (logo upload) sent with this content type instead of JSON. */
  raw?: Blob
  /** Multipart form (statement upload). The browser sets the boundary; nothing here is kept after the request. */
  form?: FormData
  /** Query parameters; undefined, null and '' are left out. */
  query?: Record<string, string | number | boolean | null | undefined>
  /** Return the Response (for file downloads) instead of the parsed envelope. */
  rawResponse?: boolean
  /** Internal: already retried after a step-up. */
  retried?: boolean
}

export function buildUrl(path: string, query?: RequestOptions['query']): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
  const s = qs.toString()
  return `${API}${path}${s ? `?${s}` : ''}`
}

async function send(method: Method, path: string, o: RequestOptions): Promise<Response> {
  const st = useConsoleStore.getState()
  const headers: Record<string, string> = { 'X-Console-Environment': st.environment }
  if (method !== 'GET') {
    headers['X-Console-Request'] = '1'
    if (st.csrfToken) headers['X-CSRF-Token'] = st.csrfToken
  }
  let body: BodyInit | undefined
  if (o.form) body = o.form
  else if (o.raw) { body = o.raw; headers['Content-Type'] = o.raw.type || 'application/octet-stream' }
  else if (o.body !== undefined) { body = JSON.stringify(o.body); headers['Content-Type'] = 'application/json' }
  try {
    return await fetch(buildUrl(path, o.query), { method, headers, body, credentials: 'include' })
  } catch {
    throw new ConsoleApiError(0, 'NETWORK_ERROR', 'Cannot reach the AssetMap gateway. Check your connection and try again.')
  }
}

async function errorFrom(res: Response): Promise<ConsoleApiError> {
  try {
    const j = await res.json()
    const e = j?.error ?? {}
    return new ConsoleApiError(res.status, e.code ?? 'UNKNOWN', e.message ?? `Request failed (${res.status})`, e.details, e.requestId)
  } catch {
    return new ConsoleApiError(res.status, 'UNKNOWN', `Request failed (${res.status})`)
  }
}

export interface Page<T> { items: T[]; nextCursor: string | null }

/** Calls the console API and returns `data` (or the Response with rawResponse). */
export async function consoleRequest<T = unknown>(method: Method, path: string, o: RequestOptions = {}): Promise<T> {
  const res = await send(method, path, o)
  if (res.ok) {
    if (o.rawResponse) return res as unknown as T
    const j = await res.json()
    return (j.pagination ? { items: j.data, nextCursor: j.pagination.nextCursor ?? null } : j.data) as T
  }
  const err = await errorFrom(res)
  const store = useConsoleStore.getState()
  if (err.status === 401 && err.code === 'SESSION_REQUIRED') {
    // Only say "ended" if there was a session in this tab; a first visit just needs to sign in
    store.signedOut(store.status === 'signed-in' ? 'Your session has ended. Sign in again.' : null)
  } else if (err.code === 'STEP_UP_REQUIRED' && !o.retried) {
    // Ask for a fresh authenticator code, then retry once
    if (await store.requestStepUp()) return consoleRequest<T>(method, path, { ...o, retried: true })
    throw new ConsoleApiError(403, 'STEP_UP_CANCELLED', 'Confirmation cancelled. Nothing was changed.')
  }
  throw err
}

export const api = {
  get: <T>(path: string, query?: RequestOptions['query']) => consoleRequest<T>('GET', path, { query }),
  page: <T>(path: string, query?: RequestOptions['query']) => consoleRequest<Page<T>>('GET', path, { query }),
  post: <T>(path: string, body?: unknown) => consoleRequest<T>('POST', path, { body: body ?? {} }),
  put: <T>(path: string, body?: unknown) => consoleRequest<T>('PUT', path, { body }),
  patch: <T>(path: string, body?: unknown) => consoleRequest<T>('PATCH', path, { body }),
  del: <T>(path: string) => consoleRequest<T>('DELETE', path),
  upload: <T>(path: string, file: Blob) => consoleRequest<T>('PUT', path, { raw: file }),
  postForm: <T>(path: string, form: FormData) => consoleRequest<T>('POST', path, { form }),
}

/** Downloads a file route (CSV, PDF, NDJSON) through the session and saves it. */
export async function downloadFile(path: string, query: RequestOptions['query'], fallbackName: string): Promise<void> {
  const res = await consoleRequest<Response>('GET', path, { query, rawResponse: true })
  const blob = await res.blob()
  const cd = res.headers.get('Content-Disposition') ?? ''
  const name = /filename="([^"]+)"/.exec(cd)?.[1] ?? fallbackName
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** A message that is safe and useful to show for any thrown value. */
export function errorMessage(err: unknown): string {
  if (err instanceof ConsoleApiError) return err.message
  if (err instanceof Error) return err.message
  return 'Something went wrong. Try again.'
}

// ── Shapes returned by the session routes ─────────────────────────────────────────────────────

export type Permission =
  | 'org:manage' | 'members:manage' | 'keys:manage' | 'webhooks:manage' | 'consents:read' | 'consents:manage'
  | 'customers:read' | 'assessments:read' | 'assessments:manage' | 'billing:read' | 'audit:read'
  | 'statements:view' | 'statements:upload' | 'statements:review'

export type Environment = 'sandbox' | 'production'

export interface Branding {
  primaryColor: string | null
  primaryForeground: string | null
  emailSenderName: string | null
  logo: { contentType: string; sha256: string; updatedAt: string } | null
  updatedAt: string | null
}

export interface SessionSummary {
  csrfToken: string
  member: { id: string; email: string; role: string; permissions: Permission[]; recoveryCodesLeft: number }
  organization: { id: string; name: string; legalName: string; status: string; environments: Record<Environment, boolean> }
  branding: Branding
  session: { expiresAt: string; idleExpiresAt: string; stepUpValidUntil: string | null }
}

export const logoUrl = (b: Branding | null | undefined) =>
  b?.logo ? `${API}/branding/logo?v=${encodeURIComponent(b.logo.sha256.slice(0, 16))}` : null
