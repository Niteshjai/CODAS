import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { b2bConfig } from '../config/b2bConfig.js'
import { requireConsent } from '../consent/enforcement.js'
import { counterpartyHash } from '../ingest/normalise.js'
import { InternalCallError, type ClassifiedItem, type ClassifyItem } from '../internal/backendClient.js'
import { enqueueJob, registerProcessor, type JobProcessor } from '../packs/jobs.js'
import { emitStatementCompleted } from './events.js'
import { meter } from '../billing/meter.js'
import { llmTokensAvailable } from '../billing/plans.js'
import { beginVendorCall } from '../sandbox/vendorGuard.js'
import { breakerFor, CircuitOpenError } from '../reliability/circuitBreaker.js'
import { gunzipSync } from 'node:zlib'
import { tenantContext, tenantRows, type TenantContext } from '../tenancy/context.js'
import { classifyInBatches, type ClassifyBatchResult } from './classify.js'
import { analyseStatement } from './analysis/engine.js'
import { STATEMENT_ANALYSIS_METHODOLOGY } from './analysis/methodology.js'
import { namesOwnAccount, statementFlags, withoutMonthNames, type RowFlag } from './rules.js'
import { deleteStatements, getBlob, getStatementSettings, loadClassified, loadTransactions, replaceAnalysis, replaceIntegrity, saveClassification, syncSignals, type ClassificationUpdate, type StatementSettings } from './store.js'
import { unwrapDataKey } from './crypto.js'
import { buildIntegrityInput } from './integrity/input.js'
import { runIntegrity } from './integrity/registry.js'
import { INTEGRITY_METHODOLOGY_LABEL } from './integrity/methodology.js'
import { signalKeys } from './review/signalKey.js'
import { scanPdfStructure, type PdfStructure } from './integrity/pdfStructure.js'
import type { IntegrityResult, InputKind as IntegrityInputKind } from './integrity/types.js'
import type { PdfExtract, QualityReport } from './types.js'
import { STATEMENT_PURPOSE, STATEMENT_SCOPES } from './service.js'

// statement_analyse (ADR 0014, Phase 2): the job that follows a successful parse.
//
//   1. re-check consent (revoked: the statement is deleted and the job ends, nothing is analysed),
//   2. classify every row through the backend's classifier (rules + the global merchant map),
//   3. when the AI tier is allowed, send ONLY the rows the rules could not settle to the AI tier,
//   4. store the classification, flags and counterparty hash on the rows (merchant encrypted),
//   5. compute the analysis (pure, versioned), store it encrypted, set the status to analysed, audit.
//
// A backend that cannot be reached makes the attempt fail and the queue retries with backoff; out of
// attempts the statement is marked failed with CLASSIFIER_UNAVAILABLE. A narration is read here and
// sent over the signed internal call; it is never logged, audited or stored in the result.

export const CLASSIFY_PROMPT_VERSION = 'statement-classify/1'
const ACCEPT_CONFIDENCE = 70
const CATEGORY_RE = /^[A-Z][A-Z_]{1,39}$/

/** Enqueue the analysis of a parsed statement (in the transaction that sets it parsed). */
export const enqueueAnalysis = (c: pg.PoolClient, ctx: TenantContext, statementId: string) => enqueueJob(c, ctx, 'statement_analyse', statementId)

export interface AiGate { allowed: boolean; reason: 'allowed' | 'not_needed' | 'not_enabled' | 'not_production' | 'llm_disabled' | 'circuit_open' | 'token_allowance' }

/**
 * The AI tier runs only when ALL of these hold: the organisation opted in (statement_settings), the
 * environment is production (sandbox never reaches the real provider), the B2B LLM switch is on, the
 * provider's circuit is not open and the plan's token allowance is not used up. The vendor ledger is the
 * last gate, at the moment of the call (beginVendorCall, in the caller).
 */
export async function aiTierGate(c: pg.PoolClient, ctx: TenantContext, settings: StatementSettings): Promise<AiGate> {
  if (!settings.aiClassificationEnabled) return { allowed: false, reason: 'not_enabled' }
  if (ctx.environment !== 'production') return { allowed: false, reason: 'not_production' }
  if (!b2bConfig().llm.enabled) return { allowed: false, reason: 'llm_disabled' }
  if (breakerFor('anthropic').state === 'open') return { allowed: false, reason: 'circuit_open' }
  if (!(await llmTokensAvailable(c, ctx))) return { allowed: false, reason: 'token_allowance' }
  return { allowed: true, reason: 'allowed' }
}

class AiTierUnavailable extends Error {}

const unavailable = () => new ApiError(503, 'CLASSIFIER_UNAVAILABLE', 'The transaction classifier is not available')

export const processStatementAnalysis: JobProcessor = async (c, ctx, statementId, log) => {
  const s = (await tenantRows(c, ctx, `SELECT *, period_start::text AS ps, period_end::text AS pe, application_date::text AS app_date FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!s || !['parsed', 'analysing'].includes(s.status as string)) return           // deleted meanwhile, or already done

  try {
    await requireConsent(c, ctx, s.customer_id as string, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: s.consent_id as string })
  } catch (err) {
    if (err instanceof ApiError && (err.code === 'CONSENT_REQUIRED' || err.code === 'CONSENT_EXPIRED')) {
      await deleteStatements(c, ctx, { statementIds: [statementId] }, 'consent_revoked')
      return
    }
    throw err
  }
  await c.query(`UPDATE b2b.statements SET status = 'analysing', updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])

  const settings = await getStatementSettings(c, ctx)
  const txns = await loadTransactions(c, ctx, statementId)
  const items: ClassifyItem[] = txns.map(t => ({
    key: t.id, narration: t.narration, amountPaise: (t.debitPaise ?? t.creditPaise)!, type: t.debitPaise ? 'debit' : 'credit', date: t.date, mode: t.mode === 'OTHER' ? null : t.mode,
  }))

  // Pass 1: rules and the global merchant map only (no AI)
  let pass: ClassifyBatchResult
  try {
    pass = await classifyInBatches(items, { ai: false, orgScope: { orgId: ctx.orgId, environment: ctx.environment } })       // this organisation's reviewer-taught merchants first
  } catch (err) {
    if (err instanceof InternalCallError) { log.warn({ statementId, status: err.status }, 'statement classifier unreachable'); throw unavailable() }
    throw err
  }
  const labels = new Map<string, ClassifiedItem>(pass.byKey)

  // Pass 2 (optional): only rows the rules could not settle, and only when every gate allows it
  let aiRows = 0
  const unsure = items.filter(i => (labels.get(i.key)?.confidence ?? 0) < ACCEPT_CONFIDENCE)
  const gate = unsure.length ? await aiTierGate(c, ctx, settings) : { allowed: false, reason: 'not_needed' as const }
  if (gate.allowed) {
    let proceed = true
    try {
      await beginVendorCall(c, ctx, 'anthropic', 'llm.statement_classify')      // the vendor ledger has the last word
    } catch (err) {
      if (!(err instanceof ApiError)) throw err
      proceed = false
    }
    if (proceed) {
      const started = Date.now()
      let partial: ClassifyBatchResult | null = null
      let outcome: 'ok' | 'fallback_error' | 'fallback_circuit_open' = 'ok'
      try {
        await breakerFor('anthropic').run(async () => {
          partial = await classifyInBatches(unsure, { ai: true })
          if (partial.aiStatus === 'unavailable') throw new AiTierUnavailable()
        })
      } catch (err) {
        outcome = err instanceof CircuitOpenError ? 'fallback_circuit_open' : 'fallback_error'
        log.warn({ statementId, errorType: (err as Error).name }, 'AI classification tier unavailable; rule labels kept')
      }
      const result = partial as ClassifyBatchResult | null
      if (result) for (const [k, v] of result.byKey) if (v.layer === 'ai') { labels.set(k, v); aiRows++ }
      const usage = result?.aiUsage
      if (usage) {
        // Tokens are metered per organisation exactly like the narrative feature (b2b.llm_usage + the llm_tokens meter)
        await c.query(`
          INSERT INTO b2b.llm_usage (org_id, environment, feature, resource_id, provider, model, prompt_version, input_tokens, output_tokens, outcome, latency_ms)
          VALUES ($1, $2, 'statement_classify', $3, 'anthropic', $4, $5, $6, $7, $8, $9)`,
        [ctx.orgId, ctx.environment, statementId, usage.model, CLASSIFY_PROMPT_VERSION, usage.inputTokens, usage.outputTokens, outcome, Date.now() - started])
        if (usage.inputTokens + usage.outputTokens > 0) await meter(c, ctx, 'llm_tokens', usage.model, usage.inputTokens + usage.outputTokens)
      }
    }
  }

  // Store the classification, the flags and the counterparty hash (the merchant only encrypted)
  const updates: ClassificationUpdate[] = txns.map(t => {
    const l = labels.get(t.id)
    const dir = t.debitPaise ? 'debit' : 'credit'
    const flags = new Set<RowFlag>(statementFlags(t.narration, dir, t.mode))
    if (namesOwnAccount(t.narration, (s.account_masked as string | null) ?? null)) flags.add('own_transfer')
    if (l?.isRecurring) flags.add('recurring')
    if (l?.isEmi) flags.add('emi')
    const valid = l && CATEGORY_RE.test(l.category) && ['expense', 'revenue', 'transfer', 'ignore'].includes(l.categoryGroup)
    return {
      id: t.id,
      category: valid ? l.category : (dir === 'credit' ? 'OTHER_INCOME' : 'OTHER_EXPENSE'),
      subcategory: valid ? String(l.subcategory ?? '').slice(0, 60) : 'Other',
      categoryGroup: valid ? l.categoryGroup : (dir === 'credit' ? 'revenue' : 'expense'),
      confidence: valid ? Math.max(0, Math.min(100, Math.round(l.confidence))) : 0,
      classifiedBy: valid ? l.layer : 'fallback',
      needsReview: valid ? l.needsReview : true,
      flags: [...flags],
      counterpartyHash: counterpartyHash(ctx, withoutMonthNames(t.narration)),
      merchant: valid && l.merchantName && l.merchantName !== 'Unknown' ? l.merchantName.slice(0, 120) : null,
    }
  })
  await saveClassification(c, ctx, updates)

  // The analysis works from the stored classification: no narration is passed to it
  const rows = await loadClassified(c, ctx, statementId)
  const report = (s.quality_report ?? {}) as { order?: 'oldest_first' | 'newest_first' }
  const analysis = analyseStatement({
    rows, periodStart: (s.ps as string | null) ?? null, periodEnd: (s.pe as string | null) ?? null,
    openingBalancePaise: s.opening_balance_paise === null ? null : Number(s.opening_balance_paise),
    closingBalancePaise: s.closing_balance_paise === null ? null : Number(s.closing_balance_paise),
    order: report.order === 'newest_first' ? 'newest_first' : 'oldest_first',
    parseConfidence: s.parse_confidence === null ? null : Number(s.parse_confidence),
    settings: { largeTxnThresholdPaise: settings.largeTxnThresholdPaise, lowBalanceThresholdPaise: settings.lowBalanceThresholdPaise, countPossibleOwnTransfersAsIncome: settings.countPossibleOwnTransfersAsIncome },
  })
  await replaceAnalysis(c, ctx, statementId, {
    methodologyId: STATEMENT_ANALYSIS_METHODOLOGY.id, methodologyVersion: STATEMENT_ANALYSIS_METHODOLOGY.version,
    result: analysis, completeness: analysis.completeness, aiUsed: aiRows > 0,
  })
  // Document-integrity signals (Phase 3): risk signals for human review. A failing step never fails the job.
  const integrity = await computeAndStoreIntegrity(c, ctx, s, statementId, { rows, txns, analysis, report: report as Partial<QualityReport> }, log)
  await c.query(`UPDATE b2b.statements SET status = 'analysed', failure_code = NULL, updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])
  // statement.analysis_completed: in this transaction, ids, status and the overall level only
  await emitStatementCompleted(c, ctx, { statementId, customerId: s.customer_id as string, status: 'analysed', integrityLevel: integrity ? integrity.integrity_summary.overall_level : 'not_computed' })
  await appendAuditEvent(c, ctx.orgId, {
    action: 'statement.analysed', actorType: 'system', actorId: 'statement-analyser', environment: ctx.environment, resourceType: 'statement', resourceId: statementId,
    metadata: {
      rows: rows.length, aiLabelledRows: aiRows, needsReviewRows: rows.filter(r => r.needsReview).length, months: analysis.completeness.monthsCovered,
      salaryDetected: analysis.salary.detected, foirComputed: analysis.foir.value !== null, aiTier: gate.allowed ? 'allowed' : gate.reason,
      methodology: `${STATEMENT_ANALYSIS_METHODOLOGY.id}@${STATEMENT_ANALYSIS_METHODOLOGY.version}`,
      ...(integrity ? { integrityLevel: integrity.integrity_summary.overall_level, integritySignals: integrity.integrity_summary.counts_by_severity, integrityMethodology: INTEGRITY_METHODOLOGY_LABEL } : { integrityLevel: 'not_computed' }),
    },
  })
}

type Log = { warn: (o: object, m: string) => void }

/**
 * Run the integrity detectors and store the result (encrypted). The original and the extract are
 * decrypted in memory for the PDF checks and dropped. Anything that goes wrong here is recorded as
 * a code in the log and the statement is analysed without an integrity result: the job never fails
 * because of it. The storage is inside a savepoint so a database error cannot abort the job's transaction.
 */
export async function computeAndStoreIntegrity(c: pg.PoolClient, ctx: TenantContext, s: Record<string, unknown>, statementId: string,
  d: { rows: Awaited<ReturnType<typeof loadClassified>>; txns: Awaited<ReturnType<typeof loadTransactions>>; analysis: ReturnType<typeof analyseStatement>; report: Partial<QualityReport> }, log: Log): Promise<IntegrityResult | null> {
  try {
    let pdf: { extract: PdfExtract; structure: PdfStructure | null } | null = null
    if (s.source_format === 'pdf') {
      const dek = unwrapDataKey(s.dek_enc as string, ctx, statementId)
      const rawExtract = await getBlob(c, ctx, statementId, dek, 'extract', 0)
      if (rawExtract) {
        const original = await getBlob(c, ctx, statementId, dek, 'original', 0)
        pdf = { extract: JSON.parse(gunzipSync(rawExtract).toString('utf8')) as PdfExtract, structure: original ? scanPdfStructure(new Uint8Array(original)) : null }
      }
    }
    const input = buildIntegrityInput({
      rows: d.rows, narrations: new Map(d.txns.map(t => [t.id, t.narration])), order: d.report.order === 'newest_first' ? 'newest_first' : 'oldest_first',
      periodStart: (s.ps as string | null) ?? null, periodEnd: (s.pe as string | null) ?? null,
      openingBalancePaise: s.opening_balance_paise === null ? null : Number(s.opening_balance_paise), closingBalancePaise: s.closing_balance_paise === null ? null : Number(s.closing_balance_paise),
      bankId: (s.bank_detected as string | null) ?? null, inputKind: ((s.input_kind as string) || 'csv') as IntegrityInputKind,
      // The application date, when the upload carried one, is the reference; the upload time is the fallback
      referenceTime: s.app_date ? `${s.app_date as string}T00:00:00.000Z` : new Date(s.created_at as string).toISOString(), referenceKind: s.app_date ? 'application_date' : 'upload_time', rejections: (d.report.rejections ?? []).map(r => ({ code: r.code, pageNo: r.pageNo, rowNo: r.rowNo })),
      analysis: d.analysis, pdf,
    })
    const result = runIntegrity(input)
    await c.query('SAVEPOINT statement_integrity')
    try {
      await replaceIntegrity(c, ctx, statementId, result)
      const keys = signalKeys(result.signals)
      await syncSignals(c, ctx, statementId, result.signals.map((g, i) => ({ key: keys[i], detector: g.detector, code: g.signal_code, severity: g.severity })))
      await c.query('RELEASE SAVEPOINT statement_integrity')
    } catch (err) {
      await c.query('ROLLBACK TO SAVEPOINT statement_integrity')
      throw err
    }
    return result
  } catch (err) {
    log.warn({ statementId, errorType: (err as Error).name }, 'statement integrity step failed; the statement is analysed without an integrity result')
    return null
  }
}

registerProcessor('statement_analyse', processStatementAnalysis, async (c, statementId, code) => {
  const failure = /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : 'PROCESSING_ERROR'
  const row = (await c.query(`UPDATE b2b.statements SET status = 'failed', failure_code = $2, updated_at = NOW() WHERE id = $1 AND status IN ('parsed', 'analysing') RETURNING org_id, environment, customer_id`,
    [statementId, failure])).rows[0]
  if (row) await emitStatementCompleted(c, tenantContext(row.org_id as string, row.environment as 'sandbox' | 'production'), { statementId, customerId: row.customer_id as string, status: 'failed', integrityLevel: 'not_computed', failureCode: failure })
})
