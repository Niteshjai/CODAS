import { DATA_SCOPES, PURPOSES, COLLECTED_BY, REVOCATION_REASONS, ALL_ASSET_TYPES } from '../consent/vocabulary.js'

// Shared JSON Schemas for /v1 responses. They do three jobs:
//   1. Fastify serialises responses with them, so a field that is not in the schema is never sent
//      (data minimisation is enforced by the contract, not only by handler code);
//   2. the OpenAPI document (openapi.ts) is generated from them;
//   3. contract tests validate real responses against that document.
// A schema passed through component() is emitted once under components/schemas and referenced.

const registry = new Map<object, string>()
export function component<T extends object>(name: string, schema: T): T {
  registry.set(schema, name)
  return schema
}
export const componentName = (schema: object): string | undefined => registry.get(schema)

const uuid = { type: 'string', format: 'uuid' } as const
const dateTime = { type: 'string', format: 'date-time' } as const
const date = { type: 'string', format: 'date' } as const
const nullable = <T extends { type: string }>(s: T) => ({ ...s, type: [s.type, 'null'] })
const rupees = { type: 'number', description: 'Indian rupees' } as const

export const ErrorEnvelope = component('ErrorEnvelope', {
  type: 'object', required: ['success', 'error'],
  properties: {
    success: { const: false },
    error: {
      type: 'object', required: ['code', 'message', 'requestId'],
      properties: {
        code: { type: 'string', description: 'Stable machine-readable code' },
        message: { type: 'string' },
        requestId: { type: 'string' },
        details: { type: 'object', additionalProperties: true },
      },
    },
  },
})

export const Pagination = component('Pagination', {
  type: 'object', required: ['nextCursor', 'limit'],
  properties: { nextCursor: { type: ['string', 'null'], description: 'Pass as ?cursor= for the next page; null on the last page' }, limit: { type: 'integer' } },
})

export const Customer = component('Customer', {
  type: 'object', required: ['id', 'status', 'hasExternalRef', 'createdAt'],
  properties: { id: uuid, status: { enum: ['active', 'erased'] }, hasExternalRef: { type: 'boolean' }, createdAt: dateTime },
})

export const Consent = component('Consent', {
  type: 'object',
  required: ['id', 'customerId', 'purpose', 'dataScopes', 'status', 'grantedAt', 'expiresAt', 'collectedBy', 'evidenceRef', 'artifactId', 'recordedAt', 'revokedAt', 'revocationReason', 'links'],
  properties: {
    id: uuid, customerId: uuid,
    purpose: { enum: [...PURPOSES] },
    dataScopes: { type: 'array', items: { enum: [...DATA_SCOPES] } },
    status: { enum: ['active', 'expired', 'revoked'] },
    grantedAt: dateTime, expiresAt: dateTime,
    collectedBy: { enum: [...COLLECTED_BY] },
    evidenceRef: { type: ['string', 'null'] }, artifactId: { type: ['string', 'null'] },
    recordedAt: dateTime, revokedAt: nullable(dateTime),
    revocationReason: { enum: [...REVOCATION_REASONS, null] },
    links: { type: 'object', required: ['receiptPdf', 'receiptJson'], properties: { receiptPdf: { type: 'string' }, receiptJson: { type: 'string' } } },
  },
})

/** Which consent a data response was served under, and what it did and did not cover. */
export const ConsentUsed = component('ConsentUsed', {
  type: 'object', required: ['id', 'purpose', 'expiresAt'],
  properties: { id: uuid, purpose: { enum: [...PURPOSES] }, expiresAt: dateTime },
})
export const ScopeCoverage = component('ScopeCoverage', {
  type: 'object', required: ['included', 'omitted'],
  description: 'Data scopes this response covers, and those it would cover but the consent does not (their data is left out)',
  properties: { included: { type: 'array', items: { enum: [...DATA_SCOPES] } }, omitted: { type: 'array', items: { enum: [...DATA_SCOPES] } } },
})
export const DataFreshness = component('DataFreshness', {
  type: 'object', required: ['lastUpdatedAt'],
  properties: {
    lastUpdatedAt: { ...nullable(dateTime), description: 'When the newest data behind this response was received' },
    oldestValuationDate: { ...nullable(date), description: 'The oldest valuation date among the values used' },
    staleValuations: { type: 'integer', description: 'Values older than 90 days' },
  },
})

export const Holding = component('Holding', {
  type: 'object',
  required: ['id', 'category', 'type', 'institution', 'maskedRef', 'holding', 'nominee', 'value', 'details', 'dataSource'],
  properties: {
    id: uuid,
    category: { enum: ['accounts', 'investments', 'insurance', 'liabilities', 'property'] },
    type: { enum: [...ALL_ASSET_TYPES] },
    institution: { type: ['string', 'null'] },
    maskedRef: { type: ['string', 'null'], description: '"XX" and the last 4 characters of the account reference' },
    holding: { enum: ['single', 'joint', 'unknown'] },
    nominee: { enum: ['registered', 'not_registered', 'unknown'] },
    value: {
      type: ['object', 'null'], required: ['amount', 'currency', 'source', 'asOf'],
      properties: { amount: rupees, currency: { const: 'INR' }, source: { enum: ['reported', 'self_declared'] }, asOf: nullable(date) },
    },
    details: { type: 'object', additionalProperties: true, description: 'Typed detail fields (see the ingest schema)' },
    dataSource: { enum: ['account_aggregator', 'institution_records', 'self_declared'] },
  },
})

export const Money = component('Money', { type: 'object', required: ['amount', 'currency'], properties: { amount: rupees, currency: { const: 'INR' } } })

export const successOf = (data: object, extra: Record<string, object> = {}) => ({
  type: 'object', required: ['success', 'data', ...Object.keys(extra)],
  properties: { success: { const: true }, data, ...extra },
})
export const listOf = (item: object) => successOf({ type: 'array', items: item }, { pagination: Pagination })

export const customerParams = { type: 'object', required: ['customerId'], properties: { customerId: { type: 'string', maxLength: 64, description: 'Customer id' } } } as const
export const consentParams = { type: 'object', required: ['consentId'], properties: { consentId: { type: 'string', maxLength: 64, description: 'Consent id' } } } as const
export const purposeQuery = {
  purpose: { enum: [...PURPOSES], description: 'Why the data is needed; a consent for this purpose must cover the data' },
  consentId: { type: 'string', maxLength: 64, description: 'Use this consent (default: the valid consent for the purpose that covers the most)' },
} as const
