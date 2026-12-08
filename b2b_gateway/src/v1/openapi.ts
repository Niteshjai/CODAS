import type { FastifyInstance, RouteOptions } from 'fastify'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { ErrorEnvelope, componentName } from './schemas.js'
import { openApiWebhooks } from '../webhooks/payloadSchemas.js'

// The OpenAPI 3.1 document for /v1, generated from the route definitions themselves (schemas,
// scopes, deprecation), so it cannot drift from what the gateway does. Served without
// authentication at GET /v1/openapi.json.
//
// Versioning policy (CHANGELOG.md): within /v1 changes are additive only. A field or endpoint
// that will go away is marked deprecated here and answers with Deprecation / Sunset headers for
// at least 6 months before removal in a new major version.

export const API_VERSION = '1.0.0'

interface CapturedRoute {
  method: string
  url: string
  schema: Record<string, unknown>
  config: Record<string, unknown>
}

/** Call at the start of the /v1 plugin: records every route registered after it. */
export function captureRoutes(app: FastifyInstance): CapturedRoute[] {
  const routes: CapturedRoute[] = []
  app.addHook('onRoute', (r: RouteOptions) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method]
    for (const method of methods) {
      if (method === 'HEAD' || r.url.includes('/__')) continue        // auto HEAD routes and test-only routes
      routes.push({ method, url: r.url, schema: (r.schema ?? {}) as Record<string, unknown>, config: (r.config ?? {}) as Record<string, unknown> })
    }
  })
  return routes
}

// Copy a JSON Schema into the document, replacing shared schemas with $refs to components
function convert(schema: unknown, components: Record<string, unknown>): unknown {
  if (Array.isArray(schema)) return schema.map(s => convert(s, components))
  if (!schema || typeof schema !== 'object') return schema
  const name = componentName(schema)
  if (name) {
    if (!(name in components)) {
      components[name] = {}                                   // reserve first: schemas may nest
      components[name] = convertBody(schema as Record<string, unknown>, components)
    }
    return { $ref: `#/components/schemas/${name}` }
  }
  return convertBody(schema as Record<string, unknown>, components)
}
function convertBody(schema: Record<string, unknown>, components: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema)) out[k] = convert(v, components)
  return out
}

const toPath = (url: string) => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}')

const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } })
const rateHeaders = {
  'X-Request-Id': { description: 'Request id, also in every error body', schema: { type: 'string' } },
  'X-RateLimit-Limit': { schema: { type: 'integer' } }, 'X-RateLimit-Remaining': { schema: { type: 'integer' } }, 'X-RateLimit-Reset': { schema: { type: 'integer' } },
  'X-Quota-Limit': { schema: { type: 'integer' } }, 'X-Quota-Remaining': { schema: { type: 'integer' } }, 'X-Quota-Reset': { schema: { type: 'integer' } },
}

export function buildOpenApi(routes: CapturedRoute[]): Record<string, unknown> {
  const components: Record<string, unknown> = {}
  convert(ErrorEnvelope, components)
  const paths: Record<string, Record<string, unknown>> = {}

  for (const r of routes) {
    if (r.config.public) continue
    const s = r.schema
    const parameters: unknown[] = []
    for (const [where, key] of [['path', 'params'], ['query', 'querystring']] as const) {
      const block = s[key] as { properties?: Record<string, unknown>; required?: string[] } | undefined
      for (const [name, prop] of Object.entries(block?.properties ?? {})) {
        const { description, ...rest } = prop as Record<string, unknown>
        parameters.push({ name, in: where, required: where === 'path' || (block?.required ?? []).includes(name), ...(description ? { description } : {}), schema: convert(rest, components) })
      }
    }
    if (r.method === 'POST') {
      parameters.push({ name: 'Idempotency-Key', in: 'header', required: false, description: 'Repeat a POST safely: the same key and body within 24 h replays the first response', schema: { type: 'string', minLength: 8, maxLength: 255 } })
    }

    const responses: Record<string, unknown> = {}
    const declared = (r.config.openapiResponses ?? {}) as Record<string, unknown>
    for (const [status, body] of Object.entries((s.response ?? {}) as Record<string, unknown>)) {
      responses[status] = { description: Number(status) === 201 ? 'Created' : Number(status) === 202 ? 'Accepted' : 'OK', headers: rateHeaders, content: { 'application/json': { schema: convert(body, components) } } }
    }
    for (const [status, resp] of Object.entries(declared)) {
      const content = (resp as { content?: Record<string, { schema: unknown }> }).content ?? {}
      responses[status] = {
        ...(resp as object), headers: rateHeaders,
        content: Object.fromEntries(Object.entries(content).map(([type, c]) => [type, { schema: convert(c.schema, components) }])),
      }
    }
    Object.assign(responses, {
      400: errorResponse('Invalid request (VALIDATION_ERROR, INVALID_CURSOR, ...)'),
      401: errorResponse('Missing or invalid credentials (MISSING_CREDENTIALS, INVALID_API_KEY, API_KEY_REVOKED, API_KEY_EXPIRED, SIGNATURE_*)'),
      402: errorResponse('Plan limit reached (PLAN_LIMIT_REACHED): the plan\'s monthly allowance is used up'),
      403: errorResponse('Not allowed (INSUFFICIENT_SCOPE, IP_NOT_ALLOWED, ORG_SUSPENDED, CONSENT_REQUIRED, CONSENT_EXPIRED, ...)'),
      ...(r.url.includes(':') ? { 404: errorResponse('Not found (CUSTOMER_NOT_FOUND, CONSENT_NOT_FOUND)') } : {}),
      ...(r.method === 'POST' ? { 409: errorResponse('Conflict (IDEMPOTENCY_IN_PROGRESS, ...)'), 422: errorResponse('Unprocessable (IDEMPOTENCY_KEY_REUSED, FORMAT_NOT_SUPPORTED)') } : {}),
      429: errorResponse('Rate limit or daily quota exceeded (Retry-After header)'),
      500: errorResponse('Internal error'),
    })

    const scopes = (r.config.scopes ?? []) as string[]
    const deprecated = r.config.deprecated as { since: string; sunset: string; link: string } | undefined
    const op: Record<string, unknown> = {
      operationId: s.operationId ?? `${r.method.toLowerCase()}${toPath(r.url).replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
      summary: s.summary, ...(s.description ? { description: s.description } : {}), tags: s.tags ?? ['Other'],
      parameters,
      ...(s.body ? { requestBody: { required: true, content: { 'application/json': { schema: convert(s.body, components) } } } }
        : r.config.openapiRequestBody ? { requestBody: convert(r.config.openapiRequestBody, components) } : {}),
      responses,
      security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
      'x-required-scopes': scopes,
      ...(deprecated ? { deprecated: true, 'x-sunset': deprecated.sunset } : {}),
    }
    paths[toPath(r.url)] ??= {}
    paths[toPath(r.url)][r.method.toLowerCase()] = op
  }

  return {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'AssetMap Institution API',
      version: API_VERSION,
      description: [
        'Consent-based access to a customer\'s financial picture for regulated institutions. Your organisation is the data fiduciary; AssetMap processes data on your instructions.',
        '',
        'Authentication: `Authorization: Bearer am_live_...` (production) or `am_test_...` (sandbox), or the `X-API-Key` header. Keys may also require HMAC request signing (X-AssetMap-Timestamp, X-AssetMap-Nonce, X-AssetMap-Signature).',
        'Every data endpoint needs a `purpose` and a valid customer consent covering it; responses contain only consented data.',
        'Errors share one envelope: `{ success: false, error: { code, message, requestId, details? } }`.',
        'Lists use cursor pagination: pass `pagination.nextCursor` back as `?cursor=`.',
      ].join('\n'),
    },
    tags: [
      { name: 'Customers' }, { name: 'Consents' }, { name: 'Data in' }, { name: 'Customer data' }, { name: 'Statements' }, { name: 'Lending' }, { name: 'Estate' }, { name: 'Wealth' }, { name: 'Webhooks' }, { name: 'Privacy' }, { name: 'Audit' }, { name: 'Billing' }, { name: 'Sandbox' }, { name: 'Account' },
    ],
    paths,
    webhooks: openApiWebhooks(),
    components: {
      schemas: components,
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: `API key. Scopes: ${SCOPES.join(', ')}` },
        apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
    },
  }
}

export function registerOpenApiRoute(app: FastifyInstance, routes: CapturedRoute[]): void {
  let doc: Record<string, unknown> | null = null
  app.get('/openapi.json', { config: { public: true } }, async (_req, reply) => {
    doc ??= buildOpenApi(routes)
    return reply.header('Cache-Control', 'public, max-age=300').send(doc)
  })
}
