import { test } from 'node:test'
import assert from 'node:assert/strict'
import { testApp } from '../testing/harness.js'
import { ApiError } from './errors.js'

const app = await testApp()

// Test-only routes exercising each error path through the real handler stack
app.get('/__test/boom', async () => { throw new Error('SELECT * FROM secret_table WHERE pan = ABCDE1234F') })
app.get('/__test/api-error', async () => { throw new ApiError(409, 'CONSENT_EXPIRED', 'Consent has expired', { consentId: 'c_1' }) })
app.get('/__test/manual', async (_req, reply) => reply.status(403).send({ success: false, error: { code: 'LEGACY', message: 'legacy shape' } }))
app.post('/__test/validated', {
  schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 2 } }, additionalProperties: false } },
}, async () => ({ success: true }))

const REQ_ID = /^req_[0-9a-f]{32}$/

test('every response carries a generated X-Request-Id', async () => {
  const res = await app.inject({ method: 'GET', url: '/health/live' })
  assert.match(String(res.headers['x-request-id']), REQ_ID)
})

test('a well-formed caller X-Request-Id is kept; a malformed one is replaced', async () => {
  const kept = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'partner-trace-0001' } })
  assert.equal(kept.headers['x-request-id'], 'partner-trace-0001')

  const injected = await app.inject({ method: 'GET', url: '/health/live', headers: { 'x-request-id': 'bad id\nwith newline and PAN ABCDE1234F' } })
  assert.match(String(injected.headers['x-request-id']), REQ_ID)
})

test('unknown route: 404 envelope with the request ID', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/does-not-exist' })
  assert.equal(res.statusCode, 404)
  const body = res.json()
  assert.deepEqual(body, { success: false, error: { code: 'NOT_FOUND', message: 'Resource not found', requestId: res.headers['x-request-id'] } })
})

test('unexpected errors are 500 INTERNAL_ERROR and never leak the internal message', async () => {
  const res = await app.inject({ method: 'GET', url: '/__test/boom' })
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().error.code, 'INTERNAL_ERROR')
  assert.ok(!res.body.includes('secret_table'))
  assert.ok(!res.body.includes('ABCDE1234F'))
  assert.equal(res.json().error.requestId, res.headers['x-request-id'])
})

test('ApiError keeps its status, code, message and details', async () => {
  const res = await app.inject({ method: 'GET', url: '/__test/api-error' })
  assert.equal(res.statusCode, 409)
  assert.deepEqual(res.json().error, {
    code: 'CONSENT_EXPIRED', message: 'Consent has expired', requestId: res.headers['x-request-id'], details: { consentId: 'c_1' },
  })
})

test('validation errors name the field and rule but never echo the submitted value', async () => {
  const res = await app.inject({ method: 'POST', url: '/__test/validated', payload: { name: 'x', extra: 'ABCDE1234F' } })
  assert.equal(res.statusCode, 400)
  const err = res.json().error
  assert.equal(err.code, 'VALIDATION_ERROR')
  assert.equal(err.details.location, 'body')
  assert.ok(Array.isArray(err.details.fields) && err.details.fields.length > 0)
  assert.ok(!res.body.includes('ABCDE1234F'))
})

test('hand-built error bodies get the request ID added', async () => {
  const res = await app.inject({ method: 'GET', url: '/__test/manual' })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().error.requestId, res.headers['x-request-id'])
})

test('malformed JSON is a 400 envelope, not a crash', async () => {
  const res = await app.inject({ method: 'POST', url: '/__test/validated', headers: { 'content-type': 'application/json' }, payload: '{"name":' })
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().success, false)
  assert.ok(res.json().error.requestId)
})
