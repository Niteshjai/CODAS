import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent, canonicalJson } from '../audit/auditLog.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import { auditActor, isUuid, type ApiActor } from '../customers/customers.js'
import { textPdf, type PdfLine } from '../consent/pdf.js'
import { deleteStatements } from '../statements/store.js'

// Verified erasure (right to erasure, on the institution's instruction).
//
// One transaction: revoke the customer's consents, delete every piece of their data, withdraw
// derived results, delete webhook events about them, unlink the institution's reference, then
// VERIFY that nothing remains (any residue aborts the whole erasure). The certificate lists what
// was done, what was checked, and what is retained and why; its SHA-256 is written into the
// org's hash-chained audit log, so the certificate can be checked against an audit export.
//
// TODO(verify with counsel): the retained records and the certificate wording against the DPDP
// Act, 2023 and the institution's own retention obligations.

export const ERASURE_REASONS = ['data_principal_request', 'institution_request', 'legal_obligation'] as const

const RETAINED = [
  { record: 'consent_records', reason: 'Record of what the customer consented to and when it ended (purpose, data categories, dates, the institution\'s references). Contains no personal data; kept as evidence of the lawful basis for past processing.' },
  { record: 'audit_events', reason: 'Append-only, hash-chained audit trail. Holds identifiers only (no personal data); cannot be altered without breaking the chain.' },
  { record: 'end_customers (status erased)', reason: 'The pseudonymous id, kept so the audit trail and this certificate stay resolvable. The institution\'s reference to the customer is removed.' },
  { record: 'statement_deletions', reason: 'One record per deleted bank statement (ids, counts, reason and time; no file content, narration or account number): evidence that uploaded statements were deleted.' },
  { record: 'usage and metering records', reason: 'LLM token usage, vendor calls and deletion requests: counts and identifiers only, needed for billing and accountability.' },
]

export async function eraseCustomer(client: pg.PoolClient, ctx: TenantContext, customerId: string, reason: string, actor: ApiActor) {
  if (!(ERASURE_REASONS as readonly string[]).includes(reason)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `reason must be one of ${ERASURE_REASONS.join(', ')}`, { fields: [{ field: 'reason', rule: 'enum' }] })
  }
  if (!isUuid(customerId)) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found')
  const customer = (await tenantRows(client, ctx, `SELECT * FROM b2b.end_customers WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`, [customerId, ctx.orgId, ctx.environment]))[0]
  if (!customer || customer.status === 'anonymised_pool') throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found')
  if (customer.status === 'erased') {
    const cert = (await client.query(`SELECT id FROM b2b.erasure_certificates WHERE customer_id = $1`, [customerId])).rows[0]
    throw new ApiError(409, 'CUSTOMER_ALREADY_ERASED', 'This customer was already erased', { certificateId: cert?.id ?? null })
  }
  const requestedAt = new Date().toISOString()
  const n = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rowCount ?? 0
  const resourceIds = `(SELECT id FROM b2b.assessments WHERE customer_id = $1 UNION ALL SELECT id FROM b2b.estate_reports WHERE customer_id = $1)`

  const actions = {
    consentsRevoked: await n(`UPDATE b2b.consent_records SET revoked_at = NOW(), revocation_reason = 'customer_request', revoked_by_key = $2 WHERE customer_id = $1 AND revoked_at IS NULL`, [customerId, actor.apiKeyId]),
    feedbackCommentsDeleted: await n(`UPDATE b2b.result_feedback SET comment_enc = NULL WHERE comment_enc IS NOT NULL AND resource_id IN ${resourceIds}`, [customerId]),
    transactionsDeleted: await n(`DELETE FROM b2b.customer_transactions WHERE customer_id = $1`, [customerId]),
    holdingsDeleted: await n(`DELETE FROM b2b.customer_accounts WHERE customer_id = $1`, [customerId]),
    dataPushRecordsDeleted: await n(`DELETE FROM b2b.ingest_batches WHERE customer_id = $1`, [customerId]),
    assessmentResultsDeleted: await n(`UPDATE b2b.assessments SET result_enc = NULL, request = '{}'::jsonb, status = CASE WHEN status IN ('queued', 'running', 'completed') THEN 'withdrawn' ELSE status END WHERE customer_id = $1 AND (result_enc IS NOT NULL OR request <> '{}'::jsonb OR status IN ('queued', 'running', 'completed'))`, [customerId]),
    estateReportsDeleted: await n(`UPDATE b2b.estate_reports SET result_enc = NULL, status = CASE WHEN status IN ('queued', 'running', 'completed') THEN 'withdrawn' ELSE status END WHERE customer_id = $1 AND (result_enc IS NOT NULL OR status IN ('queued', 'running', 'completed'))`, [customerId]),
    webhookEventsDeleted: await n(`DELETE FROM b2b.webhook_events WHERE payload->>'customerId' = $1`, [customerId]),
    ...await (async () => { const d = await deleteStatements(client, ctx, { customerId }, 'customer_erasure'); return { statementsDeleted: d.statements, statementSetsDeleted: d.sets } })(),
  }
  await client.query(`UPDATE b2b.end_customers SET status = 'erased', erased_at = NOW(), external_ref_hash = NULL WHERE id = $1`, [customerId])

  // Verify: every check must find nothing left
  const remaining = async (sql: string) => Number((await client.query(sql, [customerId])).rows[0].n)
  const checks = [
    { check: 'holdings', remaining: await remaining(`SELECT count(*) AS n FROM b2b.customer_accounts WHERE customer_id = $1`) },
    { check: 'transactions', remaining: await remaining(`SELECT count(*) AS n FROM b2b.customer_transactions WHERE customer_id = $1`) },
    { check: 'data_push_records', remaining: await remaining(`SELECT count(*) AS n FROM b2b.ingest_batches WHERE customer_id = $1`) },
    { check: 'assessment_results', remaining: await remaining(`SELECT count(*) AS n FROM b2b.assessments WHERE customer_id = $1 AND (result_enc IS NOT NULL OR request <> '{}'::jsonb)`) },
    { check: 'estate_report_results', remaining: await remaining(`SELECT count(*) AS n FROM b2b.estate_reports WHERE customer_id = $1 AND result_enc IS NOT NULL`) },
    { check: 'feedback_comments', remaining: await remaining(`SELECT count(*) AS n FROM b2b.result_feedback WHERE comment_enc IS NOT NULL AND resource_id IN ${resourceIds}`) },
    { check: 'webhook_events', remaining: await remaining(`SELECT count(*) AS n FROM b2b.webhook_events WHERE payload->>'customerId' = $1`) },
    { check: 'statements', remaining: await remaining(`SELECT count(*) AS n FROM b2b.statements WHERE customer_id = $1`) },
    { check: 'statement_sets', remaining: await remaining(`SELECT count(*) AS n FROM b2b.statement_sets WHERE customer_id = $1`) },
    { check: 'active_consents', remaining: await remaining(`SELECT count(*) AS n FROM b2b.consent_records WHERE customer_id = $1 AND revoked_at IS NULL`) },
    { check: 'institution_reference', remaining: await remaining(`SELECT count(*) AS n FROM b2b.end_customers WHERE id = $1 AND external_ref_hash IS NOT NULL`) },
  ]
  if (checks.some(c => c.remaining > 0)) {
    // Throwing rolls the whole erasure back: a partial erasure is never certified
    throw new ApiError(500, 'ERASURE_VERIFICATION_FAILED', 'Erasure could not be verified and was not applied; nothing was changed. Contact AssetMap support.')
  }

  const certificateId = randomUUID()
  const certificate = {
    certificateVersion: 1, certificateId, organisationId: ctx.orgId, environment: ctx.environment, customerId, reason,
    processor: 'AssetMap (technology service provider, acting on the organisation\'s instruction)',
    requestedAt, completedAt: new Date().toISOString(),
    actions, verification: { passed: true, checks }, retained: RETAINED,
  }
  const sha256 = createHash('sha256').update(canonicalJson(certificate)).digest('hex')
  const audit = await appendAuditEvent(client, ctx.orgId, {
    action: 'customer.erased', ...auditActor(actor), environment: ctx.environment, resourceType: 'end_customer', resourceId: customerId,
    requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null, metadata: { certificateId, certificateSha256: sha256, reason, ...actions },
  })
  await client.query(`
    INSERT INTO b2b.erasure_certificates (id, org_id, environment, customer_id, reason, requested_by_key, requested_at, certificate, sha256, audit_seq)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [certificateId, ctx.orgId, ctx.environment, customerId, reason, actor.apiKeyId, requestedAt, JSON.stringify(certificate), sha256, audit.seq])
  return { ...certificate, sha256, auditEvent: { seq: audit.seq, hash: audit.hash } }
}

export async function getErasureCertificate(client: pg.PoolClient, ctx: TenantContext, id: string): Promise<Record<string, any> & { sha256: string; auditEvent: { seq: number; hash: string } }> {
  if (!isUuid(id)) throw new ApiError(404, 'CERTIFICATE_NOT_FOUND', 'Erasure certificate not found')
  const r = (await tenantRows(client, ctx, `
    SELECT c.*, a.hash AS audit_hash FROM b2b.erasure_certificates c
      LEFT JOIN b2b.audit_events a ON a.org_id = c.org_id AND a.seq = c.audit_seq
     WHERE c.id = $1 AND c.org_id = $2 AND c.environment = $3`, [id, ctx.orgId, ctx.environment]))[0]
  if (!r) throw new ApiError(404, 'CERTIFICATE_NOT_FOUND', 'Erasure certificate not found')
  return { ...(r.certificate as Record<string, any>), sha256: r.sha256 as string, auditEvent: { seq: Number(r.audit_seq), hash: r.audit_hash as string } }
}

export function erasureCertificatePdf(c: Awaited<ReturnType<typeof getErasureCertificate>>, organisation: string): Buffer {
  const label = (k: string) => k.replace(/([A-Z])/g, ' $1').toLowerCase()
  const lines: PdfLine[] = [
    { text: 'Certificate of erasure', size: 18, bold: true, gap: 6 },
    { text: `Organisation (data fiduciary): ${organisation}`, bold: true },
    { text: `Processor: ${c.processor}`, gap: 8 },
    { text: `Certificate ${c.certificateId}`, size: 9 },
    { text: `Customer reference (pseudonymous): ${c.customerId}; environment ${c.environment}`, size: 9 },
    { text: `Reason: ${c.reason.replace(/_/g, ' ')}. Requested ${c.requestedAt}; completed ${c.completedAt}.`, size: 9, gap: 10 },
    { text: 'What was done', size: 12, bold: true },
    ...Object.entries(c.actions as Record<string, number>).map(([k, v]) => ({ text: `- ${label(k)}: ${v}` })),
    { text: '', gap: 4 },
    { text: `Verification: ${c.verification.passed ? 'passed' : 'FAILED'}. Remaining after erasure:`, size: 12, bold: true },
    ...(c.verification.checks as { check: string; remaining: number }[]).map(x => ({ text: `- ${x.check.replace(/_/g, ' ')}: ${x.remaining}` })),
    { text: '', gap: 4 },
    { text: 'Retained, and why', size: 12, bold: true },
    ...(c.retained as { record: string; reason: string }[]).map(x => ({ text: `- ${x.record}: ${x.reason}` })),
    { text: '', gap: 8 },
    { text: `Certificate SHA-256: ${c.sha256}`, size: 8 },
    { text: `Recorded in the organisation's hash-chained audit log at sequence ${c.auditEvent.seq} (event hash ${c.auditEvent.hash}).`, size: 8 },
    { text: 'To verify: recompute the SHA-256 of the certificate JSON (keys sorted, without sha256 and auditEvent) and compare it with the audit export.', size: 8 },
  ]
  return textPdf(lines, { title: `Erasure certificate ${c.certificateId}`, creationDate: new Date(c.completedAt) })
}
