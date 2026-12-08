import { EVENT_DESCRIPTIONS, EVENT_TYPES, TEST_EVENT_TYPE } from './events.js'

// JSON Schemas of the webhook request bodies AssetMap sends, published in the OpenAPI document's
// top-level `webhooks` section and used by the contract tests.

const uuid = { type: 'string', format: 'uuid' }
const terminal = { enum: ['completed', 'failed', 'cancelled'] }

export const EVENT_DATA_SCHEMAS: Record<string, object> = {
  'assessment.completed': {
    type: 'object', required: ['assessmentId', 'customerId', 'status'],
    properties: { assessmentId: uuid, customerId: uuid, status: terminal, scoreBand: { type: 'string' }, humanReviewRequired: { type: 'boolean' }, failureCode: { type: 'string' } },
  },
  'estate_report.completed': {
    type: 'object', required: ['estateReportId', 'customerId', 'status'],
    properties: { estateReportId: uuid, customerId: uuid, status: terminal, leads: { type: 'integer' }, failureCode: { type: 'string' } },
  },
  'consent.revoked': {
    type: 'object', required: ['consentId', 'customerId', 'reason', 'revokedAt'],
    properties: { consentId: uuid, customerId: uuid, reason: { type: 'string' }, revokedAt: { type: 'string', format: 'date-time' } },
  },
  'data.refreshed': {
    type: 'object', required: ['customerId', 'batchId', 'consentId', 'storedScopes', 'accountsStored', 'transactionsStored'],
    properties: { customerId: uuid, batchId: uuid, consentId: uuid, storedScopes: { type: 'array', items: { type: 'string' } }, accountsStored: { type: 'integer' }, transactionsStored: { type: 'integer' } },
  },
  'key.expiring': {
    type: 'object', required: ['keyId', 'keyPrefix', 'expiresAt', 'daysLeft'],
    properties: { keyId: uuid, keyPrefix: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' }, daysLeft: { type: 'integer' } },
  },
  'statement.analysis_completed': {
    type: 'object', required: ['statementId', 'customerId', 'status', 'integrityLevel'],
    properties: {
      statementId: uuid, customerId: uuid, status: { enum: ['analysed', 'failed'] },
      integrityLevel: { enum: ['clear', 'review_suggested', 'review_strongly_suggested', 'not_computed'], description: 'Overall integrity level: risk signals for human review, never a decision' }, failureCode: { type: 'string' },
    },
  },
  'statement_set.analysis_completed': {
    type: 'object', required: ['statementSetId', 'customerId', 'status', 'integrityLevel'],
    properties: {
      statementSetId: uuid, customerId: uuid, status: { enum: ['completed', 'failed'] },
      integrityLevel: { enum: ['clear', 'review_suggested', 'review_strongly_suggested', 'not_computed'] }, failureCode: { type: 'string' },
    },
  },
  [TEST_EVENT_TYPE]: { type: 'object', required: ['message', 'endpointId'], properties: { message: { type: 'string' }, endpointId: uuid } },
}

export function eventEnvelope(type: string): object {
  return {
    type: 'object', required: ['id', 'type', 'apiVersion', 'environment', 'createdAt', 'data'],
    properties: {
      id: { ...uuid, description: 'Event id (same in X-AssetMap-Event-Id); use it to ignore duplicates' },
      type: { const: type }, apiVersion: { type: 'string' }, environment: { enum: ['sandbox', 'production'] },
      createdAt: { type: 'string', format: 'date-time' }, data: EVENT_DATA_SCHEMAS[type],
    },
  }
}

const SIGNING = 'Signed: X-AssetMap-Signature: v1=<hex HMAC-SHA256(secret, "<X-AssetMap-Timestamp>.<raw body>")> (two v1 values during a secret rotation). Reject timestamps older than 5 minutes. Respond with any 2xx within 10 seconds; otherwise AssetMap retries with exponential backoff (8 attempts over about an hour), then dead-letters the delivery.'

export function openApiWebhooks(): Record<string, unknown> {
  const headers = ['X-AssetMap-Event', 'X-AssetMap-Event-Id', 'X-AssetMap-Delivery', 'X-AssetMap-Timestamp', 'X-AssetMap-Signature']
    .map(name => ({ name, in: 'header', required: true, schema: { type: 'string' } }))
  return Object.fromEntries([...EVENT_TYPES, TEST_EVENT_TYPE].map(type => [type, {
    post: {
      operationId: `webhook_${type.replace('.', '_')}`,
      summary: type === TEST_EVENT_TYPE ? 'Test event (POST /v1/webhooks/{id}/test)' : EVENT_DESCRIPTIONS[type as typeof EVENT_TYPES[number]],
      description: SIGNING,
      parameters: headers,
      requestBody: { required: true, content: { 'application/json': { schema: eventEnvelope(type) } } },
      responses: { '2XX': { description: 'Received' } },
    },
  }]))
}
