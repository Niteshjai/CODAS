import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { decryptField, encryptField } from '../crypto/fieldCrypto.js'
import { findPii } from '../privacy/piiGuard.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import { auditActor, isUuid, type ApiActor } from '../customers/customers.js'
import { requireConsent, type ConsentGrant } from '../consent/enforcement.js'
import { DATA_SCOPES, type HoldingScope, ASSET_TYPES } from '../consent/vocabulary.js'
import { computeCashflow } from '../insights/cashflow.js'
import { loadHoldings, loadTransactions } from '../insights/load.js'
import { todayIst } from '../ingest/normalise.js'
import { decodeCursor, toPage, type Page } from '../http/pagination.js'
import { generateNarrative, NARRATIVE_SYSTEM_PROMPT } from '../ai/llm.js'
import { computeLendingAssessment, lendingFacts, lendingTemplate, type LoanRequest } from './lending.js'
import { computeEstateReport, estateFacts, estateTemplate, ESTATE_METHODOLOGY } from './estate.js'
import { enqueueJob, registerProcessor } from './jobs.js'
import { emitEvent } from '../webhooks/events.js'
import { meter } from '../billing/meter.js'
import { assertWithinPlan } from '../billing/plans.js'
import { tenantContext } from '../tenancy/context.js'

// Assessments (lending decision support) and estate reports: requested synchronously, computed
// by the fair job queue, read back by id. Results are encrypted at rest and withdrawn when the
// consent they were computed under ends. Institutions can send feedback or open a dispute on a
// result; a dispute flags it for human review.

const HOLDING_SCOPES = Object.keys(ASSET_TYPES) as HoldingScope[]
export const LENDING_PROMPT_VERSION = 'lending-narrative/1'
export const ESTATE_PROMPT_VERSION = 'estate-narrative/1'
export type ResourceType = 'assessment' | 'estate_report'
const TABLE: Record<ResourceType, string> = { assessment: 'b2b.assessments', estate_report: 'b2b.estate_reports' }
const PURPOSE: Record<ResourceType, string> = { assessment: 'credit_assessment', estate_report: 'estate_planning' }
const aad = (type: ResourceType, ctx: TenantContext, id: string) => `${type}.result:${ctx.orgId}:${ctx.environment}:${id}`

/** assessment.completed / estate_report.completed on every terminal state, so integrators never wait forever. */
async function emitFinished(client: pg.PoolClient, ctx: TenantContext, type: ResourceType, id: string, customerId: string, status: string, extra: Record<string, unknown> = {}) {
  await emitEvent(client, ctx, type === 'assessment' ? 'assessment.completed' : 'estate_report.completed', {
    [type === 'assessment' ? 'assessmentId' : 'estateReportId']: id, customerId, status, ...extra,
  })
}

// ---- requests ----------------------------------------------------------------------------------

function validLoan(raw: unknown): LoanRequest {
  const loan = (raw ?? {}) as Record<string, unknown>
  const out: LoanRequest = {}
  const num = (k: keyof LoanRequest, min: number, max: number, int = false) => {
    const v = loan[k]
    if (v === undefined) return
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
      throw new ApiError(400, 'VALIDATION_ERROR', `loan.${k} must be a number from ${min} to ${max}`, { fields: [{ field: `loan.${k}`, rule: 'range' }] })
    }
    out[k] = v
  }
  num('amount', 1000, 1e10); num('tenureMonths', 1, 480, true); num('annualRatePct', 0, 60); num('proposedEmi', 1, 1e9)
  return out
}

export async function requestPack(
  client: pg.PoolClient, ctx: TenantContext, type: ResourceType, customerId: string, body: { consentId?: string; loan?: unknown }, actor: ApiActor
): Promise<{ id: string; status: string; consentId: string; createdAt: string }> {
  const loan = type === 'assessment' ? validLoan(body.loan) : {}
  await assertWithinPlan(client, ctx, type === 'assessment' ? 'assessments' : 'estate_reports')
  const grant = await requireConsent(client, ctx, customerId, { purpose: PURPOSE[type], scopes: DATA_SCOPES, consentId: body.consentId, lock: true })
  const r = (await client.query(
    type === 'assessment'
      ? `INSERT INTO b2b.assessments (org_id, environment, customer_id, consent_id, request, requested_by_key) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, status, created_at`
      : `INSERT INTO b2b.estate_reports (org_id, environment, customer_id, consent_id, requested_by_key) VALUES ($1, $2, $3, $4, $5) RETURNING id, status, created_at`,
    type === 'assessment'
      ? [ctx.orgId, ctx.environment, customerId, grant.consent.id, JSON.stringify({ loan }), actor.apiKeyId]
      : [ctx.orgId, ctx.environment, customerId, grant.consent.id, actor.apiKeyId])).rows[0]
  await enqueueJob(client, ctx, type, r.id)
  await appendAuditEvent(client, ctx.orgId, {
    action: `${type}.requested`, ...auditActor(actor), environment: ctx.environment, resourceType: type, resourceId: r.id,
    consentId: grant.consent.id, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null, metadata: { customerId },
  })
  return { id: r.id, status: r.status, consentId: grant.consent.id, createdAt: new Date(r.created_at).toISOString() }
}

// ---- processing (job processors) --------------------------------------------------------------

async function startOrCancel(client: pg.PoolClient, ctx: TenantContext, type: ResourceType, id: string): Promise<{ row: Record<string, any>; grant: ConsentGrant } | null> {
  const row = (await tenantRows(client, ctx, `SELECT * FROM ${TABLE[type]} WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`, [id, ctx.orgId, ctx.environment]))[0]
  if (!row || !['queued', 'running'].includes(row.status as string)) return null
  let grant: ConsentGrant
  try {
    // The consent may have ended since the request: then the work is not done at all
    grant = await requireConsent(client, ctx, row.customer_id as string, { purpose: PURPOSE[type], scopes: DATA_SCOPES, consentId: row.consent_id as string })
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 403) {
      await client.query(`UPDATE ${TABLE[type]} SET status = 'cancelled', failure_code = $2, completed_at = NOW() WHERE id = $1`, [id, err.code])
      await appendAuditEvent(client, ctx.orgId, { action: `${type}.cancelled`, actorType: 'system', actorId: 'pack-worker', environment: ctx.environment, resourceType: type, resourceId: id, metadata: { reason: err.code } })
      await emitFinished(client, ctx, type, id, row.customer_id as string, 'cancelled', { failureCode: err.code })
      return null
    }
    throw err
  }
  await client.query(`UPDATE ${TABLE[type]} SET status = 'running' WHERE id = $1`, [id])
  return { row, grant }
}

const holdingScopes = (g: ConsentGrant) => g.allowedScopes.filter((s): s is HoldingScope => (HOLDING_SCOPES as string[]).includes(s))

registerProcessor('assessment', async (client, ctx, id, log) => {
  const started = await startOrCancel(client, ctx, 'assessment', id)
  if (!started) return
  const { row, grant } = started
  const customerId = row.customer_id as string
  const asOf = todayIst()
  const cashflow = grant.allowedScopes.includes('transactions') ? computeCashflow(await loadTransactions(client, ctx, customerId, 12), { months: 12, today: asOf }) : null
  const holdings = await loadHoldings(client, ctx, customerId, holdingScopes(grant))
  const result = computeLendingAssessment({ cashflow, holdings, liabilitiesConsented: grant.allowedScopes.includes('liabilities'), request: (row.request?.loan ?? {}) as LoanRequest, asOf })
  const narrative = await generateNarrative(client, ctx, {
    feature: 'lending_narrative', resourceId: id, promptVersion: LENDING_PROMPT_VERSION, system: NARRATIVE_SYSTEM_PROMPT,
    facts: lendingFacts(result), fallback: lendingTemplate(result), log,
  })
  const full = {
    ...result, asOf,
    narrative: { text: narrative.text, source: narrative.source, model: narrative.model, promptVersion: narrative.promptVersion },
    inputs: { consentId: grant.consent.id, scopesUsed: grant.allowedScopes, scopesNotConsented: grant.omittedScopes, holdingsConsidered: holdings.length, transactionMonths: cashflow?.period.months ?? 0 },
  }
  await client.query(`
    UPDATE b2b.assessments SET status = 'completed', completed_at = NOW(), model_id = $2, model_version = $3, score = $4, score_band = $5,
           reason_codes = $6, result_enc = $7, narrative_source = $8, llm_model = $9, prompt_version = $10,
           human_review_required = $11, review_reasons = $12
     WHERE id = $1`,
    [id, result.model.id, result.model.version, result.score, result.scoreBand, result.reasonCodes, encryptField(JSON.stringify(full), aad('assessment', ctx, id)),
     narrative.source, narrative.model, narrative.promptVersion, result.humanReview.required, result.humanReview.reasons])
  await appendAuditEvent(client, ctx.orgId, {
    action: 'assessment.completed', actorType: 'system', actorId: 'pack-worker', environment: ctx.environment, resourceType: 'assessment', resourceId: id,
    consentId: grant.consent.id, metadata: { model: `${result.model.id}@${result.model.version}`, scoreBand: result.scoreBand, narrative: narrative.source },
  })
  await emitFinished(client, ctx, 'assessment', id, customerId, 'completed', { scoreBand: result.scoreBand, humanReviewRequired: result.humanReview.required })
  await meter(client, ctx, 'assessments', `${result.model.id}@${result.model.version}`)
}, async (client, id, code) => {
  const r = (await client.query(`UPDATE b2b.assessments SET status = 'failed', failure_code = $2, completed_at = NOW() WHERE id = $1 AND status IN ('queued', 'running') RETURNING org_id, environment, customer_id`, [id, code])).rows[0]
  if (r) await emitFinished(client, tenantContext(r.org_id, r.environment), 'assessment', id, r.customer_id, 'failed', { failureCode: code })
})

registerProcessor('estate_report', async (client, ctx, id, log) => {
  const started = await startOrCancel(client, ctx, 'estate_report', id)
  if (!started) return
  const { row, grant } = started
  const asOf = todayIst()
  const holdings = await loadHoldings(client, ctx, row.customer_id as string, holdingScopes(grant))
  const report = computeEstateReport(holdings, asOf)
  const narrative = await generateNarrative(client, ctx, {
    feature: 'estate_narrative', resourceId: id, promptVersion: ESTATE_PROMPT_VERSION, system: NARRATIVE_SYSTEM_PROMPT,
    facts: estateFacts(report), fallback: estateTemplate(report), log,
  })
  const full = {
    ...report,
    narrative: { text: narrative.text, source: narrative.source, model: narrative.model, promptVersion: narrative.promptVersion },
    inputs: { consentId: grant.consent.id, scopesUsed: grant.allowedScopes, scopesNotConsented: grant.omittedScopes, holdingsConsidered: holdings.length },
  }
  const review = report.probableUnclaimed.length > 0
  await client.query(`
    UPDATE b2b.estate_reports SET status = 'completed', completed_at = NOW(), methodology_version = $2, result_enc = $3, narrative_source = $4,
           llm_model = $5, prompt_version = $6, human_review_required = $7
     WHERE id = $1`,
    [id, `${ESTATE_METHODOLOGY.id}@${ESTATE_METHODOLOGY.version}`, encryptField(JSON.stringify(full), aad('estate_report', ctx, id)),
     narrative.source, narrative.model, narrative.promptVersion, review])
  await appendAuditEvent(client, ctx.orgId, {
    action: 'estate_report.completed', actorType: 'system', actorId: 'pack-worker', environment: ctx.environment, resourceType: 'estate_report', resourceId: id,
    consentId: grant.consent.id, metadata: { leads: report.probableUnclaimed.length, narrative: narrative.source },
  })
  await emitFinished(client, ctx, 'estate_report', id, row.customer_id as string, 'completed', { leads: report.probableUnclaimed.length })
  await meter(client, ctx, 'estate_reports', `${ESTATE_METHODOLOGY.id}@${ESTATE_METHODOLOGY.version}`)
}, async (client, id, code) => {
  const r = (await client.query(`UPDATE b2b.estate_reports SET status = 'failed', failure_code = $2, completed_at = NOW() WHERE id = $1 AND status IN ('queued', 'running') RETURNING org_id, environment, customer_id`, [id, code])).rows[0]
  if (r) await emitFinished(client, tenantContext(r.org_id, r.environment), 'estate_report', id, r.customer_id, 'failed', { failureCode: code })
})

// ---- reads -------------------------------------------------------------------------------------

const NOT_FOUND: Record<ResourceType, [string, string]> = { assessment: ['ASSESSMENT_NOT_FOUND', 'Assessment not found'], estate_report: ['ESTATE_REPORT_NOT_FOUND', 'Estate report not found'] }

export async function getPackResult(client: pg.PoolClient, ctx: TenantContext, type: ResourceType, id: string) {
  if (!isUuid(id)) throw new ApiError(404, ...NOT_FOUND[type])
  const row = (await tenantRows(client, ctx, `
    SELECT r.*, (c.revoked_at IS NULL AND c.expires_at > NOW()) AS consent_valid
      FROM ${TABLE[type]} r JOIN b2b.consent_records c ON c.id = r.consent_id
     WHERE r.id = $1 AND r.org_id = $2 AND r.environment = $3`, [id, ctx.orgId, ctx.environment]))[0]
  if (!row) throw new ApiError(404, ...NOT_FOUND[type])
  // A result whose consent has ended is withdrawn even before the deletion job has run
  const withdrawn = row.status === 'withdrawn' || (!row.consent_valid && row.status === 'completed')
  const status = withdrawn ? 'withdrawn' : row.status as string
  const result = status === 'completed' && row.result_enc ? JSON.parse(decryptField(row.result_enc as string, aad(type, ctx, id))) : null
  return {
    id: row.id as string, customerId: row.customer_id as string, consentId: row.consent_id as string, status,
    createdAt: new Date(row.created_at as string).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at as string).toISOString() : null,
    failureCode: (row.failure_code as string | null) ?? null,
    humanReview: { required: row.human_review_required as boolean || row.disputed as boolean, disputed: row.disputed as boolean },
    result,
  }
}

export async function listAssessments(client: pg.PoolClient, ctx: TenantContext, customerId: string, opts: { limit: number; cursor?: string }): Promise<Page<Record<string, unknown>>> {
  const after = decodeCursor('assessments', opts.cursor, 2)
  const rows = await tenantRows(client, ctx, `
    SELECT id, org_id, environment, status, score_band, model_id, model_version, human_review_required, disputed, created_at, completed_at, created_at::text AS created_key
      FROM b2b.assessments WHERE customer_id = $1 AND org_id = $2 AND environment = $3
       AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
     ORDER BY created_at DESC, id DESC LIMIT $6`, [customerId, ctx.orgId, ctx.environment, after?.[0] ?? null, after?.[1] ?? null, opts.limit + 1])
  return toPage('assessments', rows, opts.limit, r => [r.created_key as string, r.id as string], r => ({
    id: r.id, status: r.status, scoreBand: r.score_band ?? null, model: r.model_id ? `${r.model_id}@${r.model_version}` : null,
    humanReviewRequired: Boolean(r.human_review_required || r.disputed), createdAt: new Date(r.created_at as string).toISOString(),
    completedAt: r.completed_at ? new Date(r.completed_at as string).toISOString() : null,
  }))
}

// ---- feedback and disputes --------------------------------------------------------------------

export const FEEDBACK_REASONS = {
  feedback: ['helpful', 'not_helpful', 'unclear_explanation', 'other'],
  dispute: ['income_misread', 'obligation_misread', 'collateral_misvalued', 'asset_missing', 'asset_not_customers', 'data_outdated', 'other'],
} as const

export async function submitFeedback(
  client: pg.PoolClient, ctx: TenantContext, type: ResourceType, id: string,
  body: { kind: 'feedback' | 'dispute'; reasonCode: string; comment?: string }, actor: ApiActor
) {
  const exists = await getPackResult(client, ctx, type, id)
  if (!(FEEDBACK_REASONS[body.kind] as readonly string[]).includes(body.reasonCode)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `reasonCode for ${body.kind} must be one of ${FEEDBACK_REASONS[body.kind].join(', ')}`, { fields: [{ field: 'reasonCode', rule: 'enum' }] })
  }
  if (body.comment) {
    const pii = findPii(body.comment)
    if (pii) throw new ApiError(400, 'PERSONAL_IDENTIFIER_NOT_ALLOWED', 'The comment looks like it contains a personal identifier. Describe the issue without personal data.', { field: 'comment', kind: pii.kind })
  }
  const row = (await client.query(`
    INSERT INTO b2b.result_feedback (org_id, environment, resource_type, resource_id, kind, reason_code, comment_enc, submitted_by_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, status, created_at`,
    [ctx.orgId, ctx.environment, type, id, body.kind, body.reasonCode,
     body.comment ? encryptField(body.comment, `result_feedback.comment:${ctx.orgId}:${id}`) : null, actor.apiKeyId])).rows[0]
  if (body.kind === 'dispute') {
    await client.query(`UPDATE ${TABLE[type]} SET disputed = true, human_review_required = true WHERE id = $1`, [id])
  }
  await appendAuditEvent(client, ctx.orgId, {
    action: body.kind === 'dispute' ? 'result.disputed' : 'result.feedback', ...auditActor(actor), environment: ctx.environment,
    resourceType: type, resourceId: id, consentId: exists.consentId, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
    metadata: { reasonCode: body.reasonCode, comment: Boolean(body.comment) },
  })
  return { id: row.id as string, kind: body.kind, reasonCode: body.reasonCode, status: row.status as string, createdAt: new Date(row.created_at).toISOString() }
}
