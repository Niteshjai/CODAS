import { gzipSync, gunzipSync } from 'node:zlib'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { keyedHash, keyedHashBuffer } from '../crypto/fieldCrypto.js'
import { b2bConfig } from '../config/b2bConfig.js'
import { auditActor, type ApiActor } from '../customers/customers.js'
import { auditDataAccess, requireConsent, type ConsentGrant } from '../consent/enforcement.js'
import { enqueueJob, registerProcessor, type JobProcessor } from '../packs/jobs.js'
import { meter } from '../billing/meter.js'
import { assertWithinPlan } from '../billing/plans.js'
import { tenantContext, tenantRows, withTenant, type TenantContext } from '../tenancy/context.js'
import { newDataKey, unwrapDataKey, wrapDataKey } from './crypto.js'
import { acceptedFormat } from './fileType.js'
import { scanOrReject } from './scanner.js'
import { isScanned } from './sandbox/pdf.js'
import { SandboxError, sandboxedAnalyse, sandboxedPdfExtract, toApiError, type AnalyseSource } from './sandbox/run.js'
import { deleteStatements, getBlob, getStatementSettings, putBlob, renderedPageNumbers, replaceTransactions } from './store.js'
import { needsReview } from './parsing/parse.js'
import { enqueueAnalysis } from './analyse.js'
import { emitStatementCompleted } from './events.js'
import { publicQualityReport } from './report/build.js'
import type { InputKind, PdfExtract, QualityReport, SourceFormat } from './types.js'
import type { UploadParts } from './multipart.js'

// Bank statement upload, status and processing (ADR 0014).

export const STATEMENT_PURPOSE = 'bank_statement_analysis'
export const STATEMENT_SCOPES = ['statements'] as const

// ---- upload --------------------------------------------------------------------------------

export interface ReceivedStatement { statementId: string; status: 'received' }

/**
 * The upload, in order: consent (the customer must exist and have consented), size, file type by
 * content, virus scan, page limit and password (PDF: unlocked and extracted here, in the sandbox, so
 * the password never outlives this call), then ONE transaction storing the statement, its encrypted
 * blobs, the queued job and the audit event. Any refusal before that stores nothing.
 */
export async function receiveStatement(ctx: TenantContext, customerId: string, parts: UploadParts, actor: ApiActor, opts: { consentId?: string } = {}): Promise<ReceivedStatement> {
  const cfg = b2bConfig().statements
  // 1. Consent first: nothing about the file is looked at for a customer who has not consented
  const settings = await withTenant(ctx, async c => {
    await requireConsent(c, ctx, customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: opts.consentId })
    return getStatementSettings(c, ctx)
  })

  // 2. Size, 3. type by content, 4. scan
  const bytes = parts.file!
  if (bytes.length > cfg.maxFileBytes) throw new ApiError(413, 'FILE_TOO_LARGE', `The file is larger than the ${Math.floor(cfg.maxFileBytes / 1024 / 1024)} MB limit`)
  const format: SourceFormat = acceptedFormat(bytes, parts.filename, parts.mimetype)
  await scanOrReject(bytes)

  // 5. PDFs: page limit, password, extraction (the password is only an argument to this call)
  let inputKind: InputKind = format === 'pdf' ? 'digital_pdf' : format
  let extract: PdfExtract | null = null
  let renders: { pageNo: number; png: Uint8Array }[] = []
  let passwordProtected = false
  let pageCount: number | null = null
  if (format === 'pdf') {
    let outcome
    try {
      outcome = await sandboxedPdfExtract({ bytes, password: parts.password, render: true })
    } catch (err) {
      throw toApiError(err) ?? err
    }
    switch (outcome.status) {
      case 'password_required': throw new ApiError(422, 'PASSWORD_REQUIRED', 'The PDF is password-protected. Send the password in the "password" field.')
      case 'wrong_password': throw new ApiError(422, 'PASSWORD_INCORRECT', 'The password does not open the PDF.')
      case 'invalid': throw new ApiError(422, 'STATEMENT_UNREADABLE', 'The file could not be read as a PDF')
      case 'too_many_pages': throw new ApiError(422, 'TOO_MANY_PAGES', `The PDF has more than ${cfg.maxPages} pages`, { maxPages: cfg.maxPages })
    }
    extract = outcome.extract
    renders = outcome.renders
    pageCount = extract.pageCount
    passwordProtected = extract.meta.encrypted
    if (isScanned(extract)) inputKind = 'scanned_pdf'
  }

  // 6. Everything in one transaction
  return withTenant(ctx, async c => {
    // Consent again under a lock: a revocation between step 1 and now wins
    const grant = await requireConsent(c, ctx, customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: opts.consentId, lock: true })
    await assertWithinPlan(c, ctx, 'statements')              // a hard-capped plan refuses the upload past its monthly allowance (402 PLAN_LIMIT_REACHED)
    const dek = newDataKey()
    const id = (await c.query(`SELECT gen_random_uuid() AS id`)).rows[0].id as string
    await c.query(`
      INSERT INTO b2b.statements (id, org_id, environment, customer_id, consent_id, status, source_format, input_kind, password_protected, file_hash, size_bytes, page_count,
                                  dek_enc, retention_until, api_key_id, request_id, application_date)
      VALUES ($1, $2, $3, $4, $5, 'received', $6, $7, $8, $9, $10, $11, $12, NOW() + make_interval(days => $13), $14, $15, $16)`,
    [id, ctx.orgId, ctx.environment, customerId, grant.consent.id, format, inputKind, passwordProtected, keyedHashBuffer(bytes, `statement_file:${ctx.orgId}:${ctx.environment}`),
      bytes.length, pageCount, wrapDataKey(dek, ctx, id), settings.retentionDays, actor.apiKeyId, actor.requestId ?? null, parts.applicationDate ?? null])
    await putBlob(c, ctx, id, dek, 'original', 0, bytes)
    if (extract) {
      await putBlob(c, ctx, id, dek, 'extract', 0, gzipSync(Buffer.from(JSON.stringify(extract), 'utf8')))
      for (const r of renders) await putBlob(c, ctx, id, dek, 'page_render', r.pageNo, Buffer.from(r.png))      // scanned pages (for OCR) and, since Phase 5, digital pages (for the console's side-by-side view)
    }
    await enqueueJob(c, ctx, 'statement_process', id)
    await meter(c, ctx, 'statements', inputKind)                // an accepted upload, in the transaction that accepts it
    await appendAuditEvent(c, ctx.orgId, {
      action: 'statement.received', ...auditActor(actor), environment: ctx.environment, resourceType: 'statement', resourceId: id, consentId: grant.consent.id,
      requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      metadata: { sourceFormat: format, inputKind, passwordProtected, sizeKb: Math.ceil(bytes.length / 1024), pageCount, applicationDateGiven: !!parts.applicationDate },
    })
    return { statementId: id, status: 'received' as const }
  })
}

// ---- status --------------------------------------------------------------------------------

export interface StatementView {
  statementId: string
  customerId: string
  status: string
  sourceFormat: string
  inputKind: string
  passwordProtected: boolean
  bankDetected: string | null
  templateVersion: string | null
  accountMasked: string | null
  period: { start: string | null; end: string | null }
  balances: { opening: number | null; closing: number | null }
  parseConfidence: number | null
  pageCount: number | null
  qualityReport: QualityReport | Record<string, never>
  failureCode: string | null
  receivedAt: string
  parsedAt: string | null
  retentionUntil: string
  /** The date the customer applied, when the upload carried one (YYYY-MM-DD) */
  applicationDate: string | null
  /** The analysis (classification and cash-flow measurements) of this statement; see GET /v1/statements/{id}/analysis */
  analysis: { status: 'pending' | 'completed' | 'failed' | 'not_available'; analysedAt: string | null; methodology: { id: string; version: string } | null }
  /** Integrity signals (risk signals for human review); see GET /v1/statements/{id}/integrity */
  integrity: { status: 'pending' | 'completed' | 'not_computed' | 'not_available'; overallLevel: string | null; signalCounts: { low: number; medium: number; high: number } | null; methodologyVersion: string | null; computedAt: string | null }
  links: { analysis: string; integrity: string; report: string; transactions: string }
}

const rupees = (paise: unknown) => (paise === null || paise === undefined ? null : Number(paise) / 100)

export async function statementCustomer(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<string> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(statementId)) throw new ApiError(404, 'STATEMENT_NOT_FOUND', 'Statement not found')
  const r = (await tenantRows(c, ctx, `SELECT customer_id, org_id, environment FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!r) throw new ApiError(404, 'STATEMENT_NOT_FOUND', 'Statement not found')
  return r.customer_id as string
}

/**
 * The public vocabulary (GET /v1/statements/{id}, OpenAPI) has not changed in Phase 2: a statement that is
 * being analysed or has been analysed is `parsed` there. The analysis status is exposed with the analysis
 * endpoints (Phase 4).
 */
const publicStatus = (status: string): string => (status === 'analysing' || status === 'analysed' ? 'parsed' : status)

/** Status of a statement: consent and tenant enforced, the read audited with key and consent. */
export async function readStatement(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { consentId?: string } = {}): Promise<{ view: StatementView; grant: ConsentGrant }> {
  return withTenant(ctx, async c => {
    const customerId = await statementCustomer(c, ctx, statementId)
    const grant = await requireConsent(c, ctx, customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: opts.consentId })
    const r = (await tenantRows(c, ctx, `SELECT *, period_start::text AS ps, period_end::text AS pe, application_date::text AS app_date FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
    const an = (await tenantRows(c, ctx, `SELECT methodology_id, methodology_version, created_at FROM b2b.statement_analyses WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
    const ig = (await tenantRows(c, ctx, `SELECT overall_level, signal_counts, methodology_version, created_at FROM b2b.statement_integrity WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
    await auditDataAccess(c, ctx, grant, actor, { endpoint: 'GET /v1/statements/{id}' })
    const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
    return {
      grant,
      view: {
        statementId, customerId, status: publicStatus(r.status as string), sourceFormat: r.source_format as string, inputKind: r.input_kind as string,
        passwordProtected: r.password_protected as boolean, bankDetected: (r.bank_detected as string | null) ?? null, templateVersion: (r.template_version as string | null) ?? null,
        accountMasked: (r.account_masked as string | null) ?? null,
        period: { start: (r.ps as string | null) ?? null, end: (r.pe as string | null) ?? null },
        balances: { opening: rupees(r.opening_balance_paise), closing: rupees(r.closing_balance_paise) },
        parseConfidence: r.parse_confidence === null ? null : Number(r.parse_confidence), pageCount: (r.page_count as number | null) ?? null,
        qualityReport: publicQualityReport(r.quality_report) as StatementView['qualityReport'], failureCode: (r.failure_code as string | null) ?? null,
        receivedAt: iso(r.created_at)!, parsedAt: iso(r.parsed_at), retentionUntil: iso(r.retention_until)!, applicationDate: (r.app_date as string | null) ?? null,
        analysis: an
          ? { status: 'completed', analysedAt: iso(an.created_at), methodology: { id: an.methodology_id as string, version: an.methodology_version as string } }
          : { status: r.status === 'failed' ? 'failed' : r.status === 'needs_manual_review' ? 'not_available' : 'pending', analysedAt: null, methodology: null },
        integrity: ig
          ? { status: 'completed', overallLevel: ig.overall_level as string, signalCounts: ig.signal_counts as { low: number; medium: number; high: number }, methodologyVersion: ig.methodology_version as string, computedAt: iso(ig.created_at) }
          : { status: an ? 'not_computed' : r.status === 'failed' || r.status === 'needs_manual_review' ? 'not_available' : 'pending', overallLevel: null, signalCounts: null, methodologyVersion: null, computedAt: null },
        links: { analysis: `/v1/statements/${statementId}/analysis`, integrity: `/v1/statements/${statementId}/integrity`, report: `/v1/statements/${statementId}/report`, transactions: `/v1/statements/${statementId}/transactions` },
      },
    }
  })
}

// ---- the job -------------------------------------------------------------------------------

const PERMANENT = new Set(['FILE_UNREADABLE', 'TOO_MANY_ROWS', 'PARSE_TIMEOUT', 'PARSE_MEMORY_LIMIT'])

const failStatement = async (c: pg.PoolClient, ctx: TenantContext, id: string, code: string) => {
  const failure = /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : 'PROCESSING_ERROR'
  const row = (await c.query(`UPDATE b2b.statements SET status = 'failed', failure_code = $4, updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3 AND status IN ('received', 'processing') RETURNING customer_id`,
    [id, ctx.orgId, ctx.environment, failure])).rows[0]
  // A statement that failed before it could be analysed still ends the wait: statement.analysis_completed with status failed
  if (row) await emitStatementCompleted(c, ctx, { statementId: id, customerId: row.customer_id as string, status: 'failed', integrityLevel: 'not_computed', failureCode: failure })
}

/**
 * statement_process: re-check consent (a revocation cancels the job and the statement is deleted),
 * decrypt, parse in the sandbox from the stored extract (PDF) or the original (CSV / XLSX), store the
 * rows, set the status. Below the confidence threshold the statement goes to needs_manual_review and
 * the rows are kept. Deterministic failures fail at once with a code; anything else is retried by the
 * queue and, out of attempts, marked failed by onGiveUp.
 */
export const processStatement: JobProcessor = async (c, ctx, statementId, log) => {
  const s = (await tenantRows(c, ctx, `SELECT * FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!s || !['received', 'processing'].includes(s.status as string)) return           // deleted meanwhile, or already done

  try {
    await requireConsent(c, ctx, s.customer_id as string, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: s.consent_id as string })
  } catch (err) {
    if (err instanceof ApiError && (err.code === 'CONSENT_REQUIRED' || err.code === 'CONSENT_EXPIRED')) {
      // Consent ended while queued: stop, and delete what was stored
      await deleteStatements(c, ctx, { statementIds: [statementId] }, 'consent_revoked')
      return
    }
    throw err
  }
  await c.query(`UPDATE b2b.statements SET status = 'processing', updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])

  const settings = await getStatementSettings(c, ctx)
  const dek = unwrapDataKey(s.dek_enc as string, ctx, statementId)
  const format = s.source_format as SourceFormat

  let source: AnalyseSource
  if (format === 'pdf') {
    const raw = await getBlob(c, ctx, statementId, dek, 'extract', 0)
    if (!raw) throw new ApiError(500, 'STATEMENT_EXTRACT_MISSING', 'The stored extract is missing')
    const extract = JSON.parse(gunzipSync(raw).toString('utf8')) as PdfExtract
    const renders: { pageNo: number; png: Uint8Array }[] = []
    // Page images are only input to OCR: digital PDFs (rendered for the console view) do not send them to the sandbox
    if (isScanned(extract)) {
      for (const n of await renderedPageNumbers(c, ctx, statementId)) {
        const png = await getBlob(c, ctx, statementId, dek, 'page_render', n)
        if (png) renders.push({ pageNo: n, png: new Uint8Array(png) })
      }
    }
    source = { kind: 'pdf', extract, renders }
  } else {
    const original = await getBlob(c, ctx, statementId, dek, 'original', 0)
    if (!original) throw new ApiError(500, 'STATEMENT_ORIGINAL_MISSING', 'The stored file is missing')
    source = { kind: 'tabular', format, bytes: new Uint8Array(original) }
  }

  let outcome
  try {
    outcome = await sandboxedAnalyse(source, settings.parseConfidenceThreshold)
  } catch (err) {
    if (err instanceof SandboxError && PERMANENT.has(err.code)) {
      await failStatement(c, ctx, statementId, err.code)
      await auditParsed(c, ctx, statementId, { status: 'failed', failureCode: err.code })
      log.warn({ statementId, code: err.code }, 'statement failed')
      return
    }
    throw new ApiError(500, 'STATEMENT_PROCESSING_ERROR', 'Parsing failed')
  }

  if (outcome.status !== 'ok') {
    // Scanned input that could not be read by OCR: keep it for a person, say why
    const warning = outcome.status === 'no_renders' ? 'OCR_NOT_ATTEMPTED' : outcome.status === 'ocr_unavailable' ? 'OCR_UNAVAILABLE' : 'OCR_FAILED'
    const report = { inputKind: 'scanned_pdf', warnings: [warning, 'NO_TRANSACTIONS_FOUND'], confidence: 0, threshold: settings.parseConfidenceThreshold, rowsParsed: 0, rowsRejected: 0 }
    await c.query(`
      UPDATE b2b.statements SET status = 'needs_manual_review', input_kind = 'scanned_pdf', parse_confidence = 0, quality_report = $4, parsed_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment, JSON.stringify(report)])
    await replaceTransactions(c, ctx, statementId, [])
    await auditParsed(c, ctx, statementId, { status: 'needs_manual_review', rowsParsed: 0, rowsRejected: 0, confidence: 0, warning })
    return
  }

  const p = outcome.parsed
  // Pages actually read are metered where they are read (rolled back with the job if this attempt fails)
  if (format === 'pdf' && p.report.pagesParsed > 0) await meter(c, ctx, 'statement_pages', outcome.inputKind, p.report.pagesParsed)
  if (outcome.inputKind === 'scanned_pdf' && source.kind === 'pdf' && source.renders.length) await meter(c, ctx, 'statement_ocr_pages', outcome.inputKind, source.renders.length)
  const status = needsReview(p) ? 'needs_manual_review' : 'parsed'
  await replaceTransactions(c, ctx, statementId, p.rows)
  await c.query(`
    UPDATE b2b.statements SET status = $4, input_kind = $5, bank_detected = $6, template_version = $7, account_masked = $8, account_ref_hash = $9,
           period_start = $10, period_end = $11, opening_balance_paise = $12, closing_balance_paise = $13, parse_confidence = $14, quality_report = $15,
           failure_code = NULL, parsed_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND org_id = $2 AND environment = $3`,
  [statementId, ctx.orgId, ctx.environment, status, outcome.inputKind, p.bankId, p.templateVersion, p.accountMasked,
    p.accountNumber ? keyedHash(p.accountNumber, `statement_account:${ctx.orgId}:${ctx.environment}`) : null,
    p.periodStart, p.periodEnd, p.openingBalancePaise, p.closingBalancePaise, p.report.confidence, JSON.stringify(p.report)])
  await auditParsed(c, ctx, statementId, { status, rowsParsed: p.rows.length, rowsRejected: p.report.rowsRejected, confidence: p.report.confidence, bank: p.bankId })
  // Classification and analysis follow a clean parse (statements in manual review are not analysed automatically)
  if (status === 'parsed') await enqueueAnalysis(c, ctx, statementId)
}

async function auditParsed(c: pg.PoolClient, ctx: TenantContext, statementId: string, metadata: Record<string, unknown>): Promise<void> {
  await appendAuditEvent(c, ctx.orgId, {
    action: 'statement.processed', actorType: 'system', actorId: 'statement-processor', environment: ctx.environment,
    resourceType: 'statement', resourceId: statementId, metadata,
  })
}

registerProcessor('statement_process', processStatement, async (c, statementId, code) => {
  const failure = /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : 'PROCESSING_ERROR'
  const row = (await c.query(`UPDATE b2b.statements SET status = 'failed', failure_code = $2, updated_at = NOW() WHERE id = $1 AND status IN ('received', 'processing') RETURNING org_id, environment, customer_id`,
    [statementId, failure])).rows[0]
  if (row) await emitStatementCompleted(c, tenantContext(row.org_id as string, row.environment as 'sandbox' | 'production'), { statementId, customerId: row.customer_id as string, status: 'failed', integrityLevel: 'not_computed', failureCode: failure })
})
