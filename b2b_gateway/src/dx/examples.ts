import { deref, example, type Json, type Op, type Spec } from './spec.js'

// Request-body examples shared by the Postman collection and the docs. Hand-written where a
// schema-derived value would not be meaningful; everything else is derived from the schema
// (required properties only).

const GRANTED = '2026-11-29T10:00:00+05:30'
const EXPIRES = '2027-11-29T10:00:00+05:30'

export const BODY_EXAMPLES: Record<string, Json> = {
  createCustomer: { externalRef: 'crm-1042' },
  recordConsent: {
    purpose: 'credit_assessment', dataScopes: ['accounts', 'investments', 'liabilities', 'transactions'], grantedAt: GRANTED, expiresAt: EXPIRES,
    collectedBy: 'institution_digital', evidenceRef: 'consent-evidence-2026-11-29-0001',
  },
  revokeConsent: { reason: 'customer_request' },
  pushCustomerData: {
    format: 'assetmap.ingest.v1', consentId: '1fbdf851-192a-4765-ad85-27de70e804c1', source: 'account_aggregator', asOf: '2026-11-30',
    accounts: [{
      type: 'savings', institution: 'Example Bank', accountRef: '001234567890', holding: 'single', nominee: 'registered', currentValue: '45,000.00', valuedAt: '30/11/2026',
      details: { interestRate: 3.5 },
      transactions: { items: [
        { txnId: 'S81234', date: '01-Nov-2026', amount: '60,000.00', type: 'Cr', narration: 'SAL CR NOV 2026' },
        { date: '2026-11-03', amount: -15000, mode: 'NACH', narration: 'NACH DR EXAMPLE FIN EMI' },
      ] },
    }],
  },
  requestAssessment: { loan: { amount: 500000, tenureMonths: 36, annualRatePct: 11 } },
  requestEstateReport: {},
  submitAssessmentFeedback: { kind: 'feedback', reasonCode: 'helpful' },
  submitEstateReportFeedback: { kind: 'feedback', reasonCode: 'helpful' },
  createWebhook: { url: 'https://hooks.example.com/assetmap', eventTypes: ['assessment.completed', 'consent.revoked'], description: 'Production receiver' },
  updateWebhook: { status: 'active' },
  rotateWebhookSecret: { overlapHours: 24 },
  eraseCustomer: { reason: 'data_principal_request' },
}

export function bodyExample(spec: Spec, op: Op): Json | undefined {
  if (!op.body) return undefined
  return BODY_EXAMPLES[op.operationId] ?? example(spec, deref(spec, op.body))
}

/** Sample values for query parameters. */
export function paramExample(spec: Spec, p: { name: string; schema: unknown }): string {
  const s = deref(spec, p.schema as never)
  if (p.name === 'purpose') return 'credit_assessment'
  if (p.name === 'from') return '2026-11-01T00:00:00Z'
  if (p.name === 'to') return '2026-11-30T23:59:59Z'
  if (p.name === 'month') return '2026-11'
  if (s?.enum) return String(s.enum[0])
  if (s?.default !== undefined) return String(s.default)
  if (s?.type === 'integer' || s?.type === 'number') return String(s.minimum ?? 1)
  return 'value'
}
