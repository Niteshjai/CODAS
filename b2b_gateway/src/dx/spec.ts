// Shared helpers for the developer-experience generators: load the OpenAPI document from the real
// app, flatten it into operations, and build deterministic examples from schemas.
// Pure apart from loadSpec(), which builds the app (so it needs the gateway's .env).

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Schema = any
export interface Spec { openapi: string; info: { title: string; version: string; description: string }; tags: { name: string }[]; paths: Record<string, Record<string, any>>; webhooks: Record<string, Record<string, any>>; components: { schemas: Record<string, Schema> } }

export interface Param { name: string; in: 'path' | 'query' | 'header'; required: boolean; description?: string; schema: Schema }
export interface Op {
  method: string
  path: string
  operationId: string
  summary: string
  description: string
  tags: string[]
  scopes: string[]
  params: Param[]               // path + query (the Idempotency-Key header is reported separately)
  idempotent: boolean
  body: Schema | null
  successStatus: string
  successJson: Schema | null    // schema of the JSON success body, null when the success body is not JSON
  nonJson: string[]             // other content types the success response can have
  responses: Record<string, any>
  deprecated: boolean
  paginated: boolean
  /** Where the page's items are in the response: ['data'] or ['data', 'holdings'] */
  itemsPath: string[] | null
}

/** Builds the real app and fetches GET /v1/openapi.json from it. Closes everything afterwards. */
export async function loadSpec(): Promise<Spec> {
  const { buildApp } = await import('../app.js')
  const { closeSharedConnections } = await import('../testing/harness.js')
  const app = await buildApp({ jwtSecret: 'dx-generator-throwaway-jwt-secret', logger: false })
  try {
    await app.ready()
    return await specFromApp(app)
  } finally {
    await app.close()
    await closeSharedConnections()
  }
}

export async function specFromApp(app: { inject: (o: { method: 'GET'; url: string }) => Promise<{ statusCode: number; body: string }> }): Promise<Spec> {
  const r = await app.inject({ method: 'GET', url: '/v1/openapi.json' })
  if (r.statusCode !== 200) throw new Error(`GET /v1/openapi.json answered ${r.statusCode}: ${r.body.slice(0, 300)}`)
  return JSON.parse(r.body) as Spec
}

export const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

export function operations(spec: Spec): Op[] {
  const ops: Op[] = []
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const o = item[method]
      if (!o) continue
      const all = (o.parameters ?? []) as Param[]
      const success = Object.keys(o.responses).filter(s => s.startsWith('2')).sort()[0] ?? '200'
      const content = (o.responses[success]?.content ?? {}) as Record<string, { schema: Schema }>
      const json = content['application/json']?.schema ?? null
      const resolved = json ? deref(spec, json) : null
      ops.push({
        method: method.toUpperCase(), path, operationId: o.operationId, summary: o.summary ?? '', description: o.description ?? '',
        tags: o.tags ?? ['Other'], scopes: o['x-required-scopes'] ?? [],
        params: all.filter(p => p.in !== 'header'),
        idempotent: all.some(p => p.in === 'header' && p.name === 'Idempotency-Key'),
        body: o.requestBody?.content?.['application/json']?.schema ?? null,
        successStatus: success, successJson: json, nonJson: Object.keys(content).filter(c => c !== 'application/json'),
        responses: o.responses, deprecated: !!o.deprecated,
        ...pageInfo(spec, resolved),
      })
    }
  }
  return ops
}

export function webhookEvents(spec: Spec): { type: string; operationId: string; summary: string; schema: Schema }[] {
  return Object.entries(spec.webhooks ?? {}).map(([type, item]) => ({
    type, operationId: item.post.operationId, summary: item.post.summary,
    schema: item.post.requestBody.content['application/json'].schema,
  }))
}

/** Operations grouped by tag, in the document's tag order. */
export function byTag(spec: Spec, ops: Op[]): { tag: string; ops: Op[] }[] {
  const order = spec.tags.map(t => t.name)
  for (const o of ops) if (!order.includes(o.tags[0])) order.push(o.tags[0])
  return order.map(tag => ({ tag, ops: ops.filter(o => o.tags[0] === tag) })).filter(g => g.ops.length)
}

export const refName = (ref: string) => ref.replace('#/components/schemas/', '')

export function deref(spec: Spec, s: Schema): Schema {
  let cur = s
  while (cur && typeof cur === 'object' && typeof cur.$ref === 'string') cur = spec.components.schemas[refName(cur.$ref)]
  return cur
}

const UUID = '3f2b8c1e-5d0b-4f62-9d55-2f1f7f0ad6b1'

/** A deterministic example value for a schema. Optional properties are included only when `full`. */
export function example(spec: Spec, s: Schema, opts: { full?: boolean } = {}, depth = 0, name = ''): Json {
  if (!s || depth > 6) return null
  if (s.$ref) return example(spec, deref(spec, s), opts, depth + 1, name)
  if ('const' in s) return s.const
  if (s.example !== undefined) return s.example
  if (s.enum) return s.enum[0]
  if (s.anyOf) {
    const pick = s.anyOf.find((x: Schema) => x.type !== 'null') ?? s.anyOf[0]
    return example(spec, pick, opts, depth + 1, name)
  }
  const types = (Array.isArray(s.type) ? s.type : [s.type]).filter((t: string) => t !== 'null')
  const t = types[0]
  switch (t) {
    case 'object': {
      const out: Record<string, Json> = {}
      const props = s.properties ?? {}
      const required: string[] = s.required ?? []
      for (const [k, v] of Object.entries(props)) {
        if (opts.full || required.includes(k)) out[k] = example(spec, v, opts, depth + 1, k)
      }
      return out
    }
    case 'array': return s.minItems === 0 || depth > 3 ? [] : [example(spec, s.items, opts, depth + 1, name)]
    case 'integer': return s.minimum ?? 1
    case 'number': return s.minimum ?? 1
    case 'boolean': return false
    case 'string':
      if (s.format === 'uuid') return UUID
      if (s.format === 'date-time') return '2026-11-30T10:00:00.000Z'
      if (s.format === 'date') return '2026-11-30'
      if (s.pattern === '^\\d{4}-\\d{2}$') return '2026-11'
      if (name.endsWith('Id') || name === 'id') return UUID
      return 'string'
    default: return null
  }
}

function pageInfo(spec: Spec, resolved: Schema): { paginated: boolean; itemsPath: string[] | null } {
  const data = resolved?.properties?.data && deref(spec, resolved.properties.data)
  if (!resolved?.properties?.pagination || !data) return { paginated: false, itemsPath: null }
  if (data.type === 'array') return { paginated: true, itemsPath: ['data'] }
  if (data.properties?.holdings?.type === 'array') return { paginated: true, itemsPath: ['data', 'holdings'] }
  return { paginated: false, itemsPath: null }
}
