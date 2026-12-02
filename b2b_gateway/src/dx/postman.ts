import { bodyExample, paramExample } from './examples.js'
import { byTag, operations, type Spec } from './spec.js'

// Postman Collection v2.1 and a sandbox environment, generated from the OpenAPI document.
// No ids or timestamps: the output is deterministic.

export function generatePostman(spec: Spec): { collection: string; environment: string } {
  const ops = operations(spec)
  const pathVars = [...new Set(ops.flatMap(o => o.params.filter(p => p.in === 'path').map(p => p.name)))]

  const item = (o: (typeof ops)[number]) => {
    const body = bodyExample(spec, o)
    const header = [{ key: 'Accept', value: 'application/json' }]
    if (body !== undefined) header.push({ key: 'Content-Type', value: 'application/json' })
    if (o.idempotent) header.push({ key: 'Idempotency-Key', value: '{{$guid}}' })
    const query = o.params.filter(p => p.in === 'query').map(p => ({
      key: p.name, value: paramExample(spec, p), ...(p.required ? {} : { disabled: true }), ...(p.description ? { description: p.description } : {}),
    }))
    const path = o.path.replace(/^\//, '').split('/').map(seg => seg.replace(/^\{(\w+)\}$/, '{{$1}}'))
    const qs = query.filter(q => !('disabled' in q)).map(q => `${q.key}=${q.value}`).join('&')
    return {
      name: o.summary || o.operationId,
      request: {
        method: o.method,
        header,
        ...(body !== undefined ? { body: { mode: 'raw', raw: JSON.stringify(body, null, 2), options: { raw: { language: 'json' } } } } : {}),
        url: { raw: `{{baseUrl}}/${path.join('/')}${qs ? `?${qs}` : ''}`, host: ['{{baseUrl}}'], path, ...(query.length ? { query } : {}) },
        description: [`operationId: ${o.operationId}`, o.scopes.length ? `Required scopes: ${o.scopes.join(', ')}` : 'Any scope', o.description].filter(Boolean).join('\n\n'),
      },
      response: [],
    }
  }

  const collection = {
    info: {
      name: 'AssetMap Institution API',
      description: [
        `Generated from GET /v1/openapi.json (API version ${spec.info.version}). Set {{baseUrl}} and {{apiKey}} (use a sandbox am_test_ key first), and fill the id variables as you go.`,
        'Keys that require HMAC request signing need the signing headers described in the docs; use the TypeScript or Python SDK, which sign for you.',
      ].join('\n\n'),
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{apiKey}}', type: 'string' }] },
    variable: [{ key: 'baseUrl', value: 'http://localhost:3001' }, { key: 'apiKey', value: '' }, ...pathVars.map(key => ({ key, value: '' }))],
    item: byTag(spec, ops).map(g => ({ name: g.tag, item: g.ops.map(item) })),
  }

  const environment = {
    name: 'AssetMap sandbox',
    values: [
      { key: 'baseUrl', value: 'http://localhost:3001', type: 'default', enabled: true },
      { key: 'apiKey', value: 'REPLACE_WITH_YOUR_SANDBOX_API_KEY', type: 'secret', enabled: true },
      ...pathVars.map(key => ({ key, value: '', type: 'default', enabled: true })),
    ],
    _postman_variable_scope: 'environment',
  }
  return { collection: JSON.stringify(collection, null, 2) + '\n', environment: JSON.stringify(environment, null, 2) + '\n' }
}
