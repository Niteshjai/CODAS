import { operations, refName, webhookEvents, type Op, type Schema, type Spec } from './spec.js'

// Generates sdk/typescript/src/index.ts: a zero-dependency fetch client with one typed method per
// operationId. Signing and webhook verification use WebCrypto (Node 18+, browsers, edge runtimes).

const ident = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const key = (k: string) => (ident.test(k) ? k : JSON.stringify(k))
export const pascal = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const doc = (s: string) => s.replace(/\*\//g, '*\\/').replace(/\s*\n\s*/g, ' ').trim()

export function tsType(s: Schema, pad = ''): string {
  if (!s || typeof s !== 'object') return 'unknown'
  if (s.$ref) return refName(s.$ref)
  if ('const' in s) return JSON.stringify(s.const)
  if (s.enum) return s.enum.map((v: unknown) => JSON.stringify(v)).join(' | ')
  if (s.anyOf) return [...new Set<string>(s.anyOf.map((x: Schema) => tsType(x, pad)))].join(' | ')
  const types: string[] = Array.isArray(s.type) ? s.type : s.type ? [s.type] : []
  if (!types.length) return s.properties ? tsType({ ...s, type: 'object' }, pad) : 'unknown'
  return [...new Set(types.map(t => one(t, s, pad)))].join(' | ')
}

function one(t: string, s: Schema, pad: string): string {
  switch (t) {
    case 'string': return 'string'
    case 'integer': case 'number': return 'number'
    case 'boolean': return 'boolean'
    case 'null': return 'null'
    case 'array': { const inner = tsType(s.items, pad); return /[|&]/.test(inner) ? `Array<${inner}>` : `${inner}[]` }
    case 'object': {
      const props = Object.entries(s.properties ?? {}) as [string, Schema][]
      if (!props.length) return 'Record<string, unknown>'
      const req: string[] = s.required ?? []
      const inner = pad + '  '
      const lines = props.map(([k, v]) => `${v.description ? `${inner}/** ${doc(v.description)} */\n` : ''}${inner}${key(k)}${req.includes(k) ? '' : '?'}: ${tsType(v, inner)}`)
      if (s.additionalProperties === true) lines.push(`${inner}[key: string]: unknown`)
      return `{\n${lines.join('\n')}\n${pad}}`
    }
    default: return 'unknown'
  }
}

const paramsName = (op: Op) => `${pascal(op.operationId)}Params`
const bodyName = (op: Op) => `${pascal(op.operationId)}Body`
const respName = (op: Op) => `${pascal(op.operationId)}Response`
const iterName = (op: Op) => `iterate${pascal(op.operationId.replace(/^list/, ''))}`

function nonJsonType(ct: string): string { return /^(text\/|application\/x-ndjson)/.test(ct) ? 'string' : 'Uint8Array' }

function returnType(op: Op): string {
  const parts = [...(op.successJson ? [respName(op)] : []), ...new Set(op.nonJson.map(nonJsonType))]
  return parts.length ? parts.join(' | ') : 'unknown'
}

function method(op: Op, spec: Spec): string {
  const required = op.params.some(p => p.required)
  const args: string[] = []
  if (op.params.length) args.push(`params: ${paramsName(op)}${required ? '' : ' = {}'}`)
  if (op.body) {
    const body = op.body.$ref ? spec.components.schemas[refName(op.body.$ref)] : op.body
    args.push(`body: ${bodyName(op)}${(body.required ?? []).length ? '' : ' = {}'}`)
  }
  args.push('options: RequestOptions = {}')
  const pathNames = op.params.filter(p => p.in === 'path').map(p => p.name)
  const queryNames = op.params.filter(p => p.in === 'query').map(p => p.name)
  const lines = [
    `  /** ${doc(op.summary)}${op.scopes.length ? ` Scopes: ${op.scopes.join(', ')}.` : ''} (${op.method} ${op.path}) */`,
    `  async ${op.operationId}(${args.join(', ')}): Promise<${returnType(op)}> {`,
    `    return this.request<${returnType(op)}>('${op.method}', '${op.path}', { ${[
      op.params.length ? 'params' : '', `pathNames: ${JSON.stringify(pathNames)}`, `queryNames: ${JSON.stringify(queryNames)}`,
      op.body ? 'body' : '', `idempotent: ${op.idempotent}`].filter(Boolean).join(', ')} }, options)`,
    '  }',
  ]
  if (op.paginated) {
    lines.push('',
      `  /** Every item of ${op.operationId}, following pagination.nextCursor until the last page. */`,
      `  async *${iterName(op)}(params: ${paramsName(op)}${op.params.some(p => p.required) ? '' : ' = {}'}, options: RequestOptions = {}): AsyncGenerator<${respName(op)}${op.itemsPath!.map(k => `['${k}']`).join('')}[number], void, undefined> {`,
      '    let cursor = params.cursor',
      '    for (;;) {',
      `      const page = await this.${op.operationId}({ ...params, cursor }, options) as ${respName(op)}`,
      `      yield* page.${op.itemsPath!.join('.')}`,
      '      if (!page.pagination.nextCursor) return',
      '      cursor = page.pagination.nextCursor',
      '    }',
      '  }')
  }
  return lines.join('\n')
}

const PREAMBLE = String.raw`
const enc = new TextEncoder()
const toHex = (b: ArrayBuffer): string => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('')
const sha256Hex = async (data: Uint8Array): Promise<string> => toHex(await crypto.subtle.digest('SHA-256', new Uint8Array(data)))
const hmacKey = (secret: string) => crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
const hmacHex = async (secret: string, data: Uint8Array): Promise<string> => toHex(await crypto.subtle.sign('HMAC', await hmacKey(secret), new Uint8Array(data)))

/** Thrown for every non-2xx answer and for network failures (status 0, code NETWORK_ERROR). */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId: string | undefined,
    public readonly details?: Record<string, unknown>,
    /** Seconds from the Retry-After header (429, 402, 503), when present. */
    public readonly retryAfterSeconds?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export interface RequestOptions {
  /** POST only. Default: a fresh random UUID per call. Reuse the same key to retry the same request safely. */
  idempotencyKey?: string
  signal?: AbortSignal
  headers?: Record<string, string>
}

export interface ClientOptions {
  /** Your API key (am_test_... for the sandbox). Sent as Authorization: Bearer. */
  apiKey: string
  /** Gateway base URL without a path, for example the sandbox URL from your onboarding. */
  baseUrl: string
  /** The key's request-signing secret, if the key requires signed requests. */
  signingSecret?: string
  /** Per-request timeout in milliseconds (default 30000). */
  timeoutMs?: number
  /** A fetch implementation (default: the global fetch). */
  fetch?: typeof fetch
}

/**
 * The string the gateway verifies for signed requests:
 * "v1\n" + timestamp + "\n" + nonce + "\n" + METHOD + "\n" + path?query + "\n" + hex(SHA-256(raw body))
 */
export async function signRequest(secret: string, p: { timestamp: string; nonce: string; method: string; pathWithQuery: string; body: Uint8Array }): Promise<string> {
  const stringToSign = ['v1', p.timestamp, p.nonce, p.method.toUpperCase(), p.pathWithQuery, await sha256Hex(p.body)].join('\n')
  return 'v1=' + await hmacHex(secret, enc.encode(stringToSign))
}

export const WEBHOOK_TOLERANCE_SECONDS = 300

/**
 * Verifies a webhook delivery: X-AssetMap-Signature is "v1=<hex>[,v1=<hex>]" where each value is
 * HMAC-SHA256(secret, "<X-AssetMap-Timestamp>.<raw body>"). Pass the raw bytes you received, before
 * parsing the JSON. Two values are sent during a secret rotation; any match is accepted.
 */
export async function verifyWebhookSignature(
  secret: string, rawBody: string | Uint8Array, headers: { timestamp: string; signature: string },
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): Promise<boolean> {
  const ts = Number(headers.timestamp)
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!Number.isInteger(ts) || Math.abs(now - ts) > (options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS)) return false
  const body = typeof rawBody === 'string' ? enc.encode(rawBody) : rawBody
  const payload = new Uint8Array([...enc.encode(String(ts) + '.'), ...body])
  const key = await hmacKey(secret)
  let ok = false
  for (const part of headers.signature.split(',')) {
    const [scheme, hex] = part.trim().split('=')
    if (scheme !== 'v1' || !/^[0-9a-f]{64}$/.test(hex ?? '')) continue
    const sig = new Uint8Array(32)
    for (let i = 0; i < 32; i++) sig[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    // subtle.verify compares in constant time
    if (await crypto.subtle.verify('HMAC', key, sig, payload)) ok = true
  }
  return ok
}

interface Call {
  params?: object
  pathNames: string[]
  queryNames: string[]
  body?: unknown
  idempotent: boolean
}

export class AssetMapClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly opts: ClientOptions) {
    if (!opts.apiKey) throw new Error('apiKey is required')
    if (!opts.baseUrl) throw new Error('baseUrl is required')
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init))
  }

  private async request<T>(method: string, template: string, call: Call, options: RequestOptions): Promise<T> {
    const params = (call.params ?? {}) as Record<string, unknown>
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(String(params[name])))
    const url = new URL(this.baseUrl + path)
    for (const name of call.queryNames) {
      const v = params[name]
      if (v !== undefined && v !== null) url.searchParams.set(name, String(v))
    }
    const bodyText = call.body === undefined ? undefined : JSON.stringify(call.body)
    const headers: Record<string, string> = { Authorization: 'Bearer ' + this.opts.apiKey, Accept: '*/*', ...options.headers }
    if (bodyText !== undefined) headers['Content-Type'] = 'application/json'
    if (call.idempotent) headers['Idempotency-Key'] = options.idempotencyKey ?? crypto.randomUUID()
    if (this.opts.signingSecret) {
      const timestamp = String(Math.floor(Date.now() / 1000))
      const nonce = toHex(crypto.getRandomValues(new Uint8Array(16)).buffer)
      headers['X-AssetMap-Timestamp'] = timestamp
      headers['X-AssetMap-Nonce'] = nonce
      headers['X-AssetMap-Signature'] = await signRequest(this.opts.signingSecret, { timestamp, nonce, method, pathWithQuery: url.pathname + url.search, body: enc.encode(bodyText ?? '') })
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 30_000)
    options.signal?.addEventListener('abort', () => controller.abort(), { once: true })
    let res: Response
    try {
      res = await this.fetchImpl(url.toString(), { method, headers, body: bodyText, signal: controller.signal })
    } catch (err) {
      throw new ApiError(0, 'NETWORK_ERROR', (err as Error).message || 'Network error', undefined)
    } finally {
      clearTimeout(timer)
    }

    const requestId = res.headers.get('x-request-id') ?? undefined
    const type = res.headers.get('content-type') ?? ''
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'))
      let envelope: { error?: { code?: string; message?: string; requestId?: string; details?: Record<string, unknown> } } = {}
      try { envelope = JSON.parse(await res.text()) } catch { /* not JSON */ }
      const e = envelope.error ?? {}
      throw new ApiError(res.status, e.code ?? 'HTTP_ERROR', e.message ?? res.statusText ?? 'Request failed', e.requestId ?? requestId, e.details, Number.isFinite(retry) && retry > 0 ? retry : undefined)
    }
    if (type.includes('json')) return await res.json() as T
    if (/^(text\/|application\/x-ndjson)/.test(type)) return await res.text() as T
    return new Uint8Array(await res.arrayBuffer()) as T
  }
`

export function generateTypeScriptSdk(spec: Spec): string {
  const ops = operations(spec)
  const out: string[] = [
    '// GENERATED by `npm run dx:generate` from GET /v1/openapi.json. Do not edit by hand.',
    `// ${spec.info.title}, API version ${spec.info.version}. Zero dependencies: fetch and WebCrypto only.`,
    '',
    `export const API_VERSION = ${JSON.stringify(spec.info.version)}`,
    '',
    '// ---- schemas ----------------------------------------------------------------------------',
  ]
  for (const [name, schema] of Object.entries(spec.components.schemas)) {
    const t = tsType(schema)
    out.push(`${schema.description ? `/** ${doc(schema.description)} */\n` : ''}export type ${name} = ${t}`, '')
  }
  out.push('// ---- operation parameters, bodies and responses -----------------------------------------')
  for (const op of ops) {
    if (op.params.length) {
      const lines = op.params.map(p => `${p.description ? `  /** ${doc(p.description)} */\n` : ''}  ${key(p.name)}${p.required ? '' : '?'}: ${tsType(p.schema, '  ')}`)
      out.push(`export interface ${paramsName(op)} {\n${lines.join('\n')}\n}`)
    }
    if (op.body) out.push(`export type ${bodyName(op)} = ${tsType(op.body)}`)
    if (op.successJson) out.push(`export type ${respName(op)} = ${tsType(op.successJson)}`)
    out.push('')
  }

  const events = webhookEvents(spec)
  out.push('// ---- webhook events ---------------------------------------------------------------------',
    `export type WebhookEventType = ${events.map(e => JSON.stringify(e.type)).join(' | ')}`)
  for (const e of events) out.push(`/** ${doc(e.summary)} */\nexport type ${pascal(e.operationId.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()))}Payload = ${tsType(e.schema)}`)
  out.push(`export type WebhookEvent = ${events.map(e => `${pascal(e.operationId.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()))}Payload`).join(' | ')}`, '',
    '// ---- runtime ----------------------------------------------------------------------------', PREAMBLE.trimStart().replace(/^/, ''))

  out.push('  // ---- operations ----------------------------------------------------------------------')
  ops.forEach((op, i) => { out.push(method(op, spec)); if (i < ops.length - 1) out.push('') })
  out.push('}', '')
  return out.join('\n')
}
