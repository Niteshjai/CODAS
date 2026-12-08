import type { FastifyInstance } from 'fastify'
import { ApiError } from '../http/errors.js'
import { receiveStatement, readStatement } from '../statements/service.js'
import type { UploadParts } from '../statements/multipart.js'
import { listStatementTransactions, readStatementAnalysis, readStatementIntegrity, readStatementReport } from '../statements/views.js'
import { reportPdf } from '../statements/report/pdf.js'
import { createStatementSet, readStatementSet } from '../statements/sets/service.js'
import { STATEMENT_SET_METHODOLOGY } from '../statements/sets/methodology.js'
import { pageLimit, paginationQuery } from '../http/pagination.js'
import { actorOf } from './customers.js'
import { ConsentUsed, Pagination, component, customerParams, successOf } from './schemas.js'
import { StatementAnalysisView, StatementIntegrityView, StatementReportView, StatementSetCreated, StatementSetView, StatementTransaction } from './statementSchemas.js'

// Bank statement analysis, Phase 1 (ADR 0014): upload a statement, read its status and parse quality.
// Scopes: statements:write uploads, statements:read reads. Both need a customer consent for the
// purpose bank_statement_analysis covering the `statements` data scope.

const CONSENT_ERRORS = '403 CONSENT_REQUIRED (no valid consent for bank_statement_analysis covering statements, or it was revoked) or 403 CONSENT_EXPIRED.'

const StatementReceived = component('StatementReceived', {
  type: 'object', required: ['statementId', 'status'],
  properties: { statementId: { type: 'string', format: 'uuid' }, status: { const: 'received', description: 'Processing happens asynchronously: poll GET /v1/statements/{statementId}' } },
})

const nullable = (s: Record<string, unknown>) => ({ ...s, type: [s.type, 'null'] })

const Statement = component('Statement', {
  type: 'object',
  required: ['statementId', 'customerId', 'consent', 'status', 'sourceFormat', 'inputKind', 'passwordProtected', 'bankDetected', 'templateVersion', 'accountMasked', 'period',
    'balances', 'parseConfidence', 'pageCount', 'qualityReport', 'failureCode', 'receivedAt', 'parsedAt', 'retentionUntil', 'applicationDate', 'analysis', 'integrity', 'links'],
  properties: {
    statementId: { type: 'string', format: 'uuid' }, customerId: { type: 'string', format: 'uuid' }, consent: ConsentUsed,
    status: { enum: ['received', 'processing', 'parsed', 'needs_manual_review', 'failed'], description: 'needs_manual_review: parsing confidence was below the organisation\'s threshold (or the text could not be read); nothing was guessed' },
    sourceFormat: { enum: ['pdf', 'csv', 'xlsx'] }, inputKind: { enum: ['digital_pdf', 'scanned_pdf', 'csv', 'xlsx'], description: 'scanned_pdf is read with OCR, which is lower accuracy (qualityReport.warnings has OCR_LOWER_ACCURACY)' },
    passwordProtected: { type: 'boolean' },
    bankDetected: { ...nullable({ type: 'string' }), description: 'The template that read the statement, or "generic". No template has been verified against real bank statements yet' },
    templateVersion: nullable({ type: 'string' }),
    accountMasked: { ...nullable({ type: 'string' }), description: '"XX" and the last 4 characters of the account number; the number itself is never stored' },
    period: { type: 'object', required: ['start', 'end'], properties: { start: nullable({ type: 'string', format: 'date' }), end: nullable({ type: 'string', format: 'date' }) } },
    balances: { type: 'object', required: ['opening', 'closing'], description: 'Indian rupees', properties: { opening: nullable({ type: 'number' }), closing: nullable({ type: 'number' }) } },
    parseConfidence: { ...nullable({ type: 'number' }), description: '0 to 1; see the confidence model in ADR 0014' },
    pageCount: nullable({ type: 'integer' }),
    qualityReport: { type: 'object', additionalProperties: true, description: 'Counts, reason codes and page / row positions: pages and rows parsed, rows that could not be read (rowsUnreadable and unreadableRows: code and position, never values), confidence components, warnings' },
    failureCode: nullable({ type: 'string' }),
    receivedAt: { type: 'string', format: 'date-time' }, parsedAt: nullable({ type: 'string', format: 'date-time' }),
    retentionUntil: { type: 'string', format: 'date-time', description: 'The file, its extract and the rows are deleted at the latest then (the organisation\'s statement retention, default 30 days), or earlier if consent ends' },
    applicationDate: { ...nullable({ type: 'string', format: 'date' }), description: 'The application date sent with the upload (the reference of the future-date and cash-surge integrity signals); null when none was sent' },
    analysis: { type: 'object', required: ['status', 'analysedAt', 'methodology'], description: 'Whether the analysis exists: read it with GET /v1/statements/{statementId}/analysis', properties: { status: { enum: ['pending', 'completed', 'failed', 'not_available'] }, analysedAt: nullable({ type: 'string', format: 'date-time' }), methodology: nullable({ type: 'object', required: ['id', 'version'], properties: { id: { type: 'string' }, version: { type: 'string' } } }) } },
    integrity: { type: 'object', required: ['status', 'overallLevel', 'signalCounts', 'methodologyVersion'], description: 'Whether the integrity signals exist: read them with GET /v1/statements/{statementId}/integrity. Risk signals for human review, not conclusions', properties: { status: { enum: ['pending', 'completed', 'not_computed', 'not_available'] }, overallLevel: { type: ['string', 'null'], enum: ['clear', 'review_suggested', 'review_strongly_suggested', null] }, signalCounts: nullable({ type: 'object', required: ['low', 'medium', 'high'], properties: { low: { type: 'integer' }, medium: { type: 'integer' }, high: { type: 'integer' } } }), methodologyVersion: nullable({ type: 'string' }) } },
    links: { type: 'object', required: ['analysis', 'integrity', 'report', 'transactions'], properties: { analysis: { type: 'string' }, integrity: { type: 'string' }, report: { type: 'string' }, transactions: { type: 'string' } } },
  },
})

const TXN_NOTE = 'Before the statement is analysed the classification fields are null.'
const statementParams = { type: 'object', required: ['statementId'], properties: { statementId: { type: 'string', maxLength: 64, description: 'Statement id' } } } as const

export function registerStatementRoutes(app: FastifyInstance): void {
  app.post('/customers/:customerId/statements', {
    config: {
      scopes: ['statements:write'], multipart: true,
      openapiRequestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object', required: ['file'],
              properties: {
                file: { type: 'string', format: 'binary', description: 'The statement: PDF, XLSX or CSV. The type is checked by content, not by name. Size, page and row limits are in the configuration (default 20 MB, 200 pages)' },
                password: { type: 'string', maxLength: 256, description: 'Password of an encrypted PDF. Used in memory to unlock the file during this request, then dropped: never stored, logged or echoed' },
                application_date: { type: 'string', format: 'date', description: 'Optional, YYYY-MM-DD: the date the customer applied. When present it is the reference date of the future-date and cash-surge integrity signals (the upload time is used otherwise); the signal evidence says which was used' },
              },
            },
          },
        },
      },
    },
    schema: {
      operationId: 'uploadStatement', summary: 'Upload a bank statement', tags: ['Statements'],
      description: `Upload a customer's bank statement as multipart/form-data (\`file\`, and \`password\` for an encrypted PDF). Needs a consent for purpose bank_statement_analysis covering the statements scope. The file is scanned, stored encrypted and processed asynchronously; the response is 202 with the statement id. Send an Idempotency-Key to make retries safe. ${CONSENT_ERRORS} Other refusals: 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE / FILE_TYPE_MISMATCH, 400 VALIDATION_ERROR (a malformed application_date), 402 PLAN_LIMIT_REACHED (a hard-capped plan: monthly statement allowance is used up), 422 FILE_REJECTED_BY_SCANNER / PASSWORD_REQUIRED / PASSWORD_INCORRECT / TOO_MANY_PAGES / STATEMENT_UNREADABLE, 503 VIRUS_SCANNER_UNAVAILABLE. A refused upload stores nothing.`,
      params: customerParams,
      response: { 202: successOf(StatementReceived) },
    },
  }, async (req, reply) => {
    const { customerId } = req.params as { customerId: string }
    const parts = req.body as UploadParts | undefined
    if (!parts || !Buffer.isBuffer(parts.file)) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the statement as multipart/form-data with a "file" field')
    const result = await receiveStatement(req.tenant!, customerId, parts, actorOf(req))
    return reply.status(202).send({ success: true, data: result })
  })

  app.get('/statements/:statementId', {
    config: { scopes: ['statements:read'] },
    schema: {
      operationId: 'getStatement', summary: 'Get a statement\'s status and parse quality', tags: ['Statements'],
      description: `Status, period, detected bank (template), balances and the parsing quality report of an uploaded statement. Read through the customer's consent for bank_statement_analysis; the read is audited. ${CONSENT_ERRORS}`,
      params: statementParams,
      querystring: { type: 'object', properties: { consentId: { type: 'string', maxLength: 64, description: 'Use this consent (default: the valid consent that covers statements)' } } },
      response: { 200: successOf(Statement) },
    },
  }, async (req) => {
    const { statementId } = req.params as { statementId: string }
    const { consentId } = req.query as { consentId?: string }
    const { view, grant } = await readStatement(req.tenant!, statementId, actorOf(req), { consentId })
    return { success: true, data: { ...view, consent: { id: grant.consent.id, purpose: grant.consent.purpose, expiresAt: grant.consent.expiresAt } } }
  })

  // ---- Phase 4: analysis, integrity, report, transactions ----------------------------------------------------

  const consentQuery = { consentId: { type: 'string', maxLength: 64, description: 'Use this consent (default: the valid consent that covers statements)' } } as const
  const withConsent = (grant: { consent: { id: string; purpose: string; expiresAt: string } }) => ({ id: grant.consent.id, purpose: grant.consent.purpose, expiresAt: grant.consent.expiresAt })
  const NOT_ANALYSED = '409 STATEMENT_NOT_ANALYSED (not analysed yet, or it needs manual review, or processing failed: details.status says which).'

  app.get('/statements/:statementId/analysis', {
    config: { scopes: ['statements:read'] },
    schema: {
      operationId: 'getStatementAnalysis', summary: 'Get the analysis of a statement', tags: ['Statements'],
      description: `The computed sections of the statement's analysis (monthly cash flow, income and salary, obligations and FOIR, balance behaviour, bounces and charges, cash, large and unusual transactions, categories, assumptions), with data freshness (analysed at, statement period, methodology version) and data completeness (months covered, rows and pages read, OCR pages, unclassified share, items that could not be evaluated). Decision support: every figure carries its assumptions and, where it rests on rows, their ids. Needs consent for bank_statement_analysis covering statements; the read is audited. ${CONSENT_ERRORS} ${NOT_ANALYSED}`,
      params: statementParams, querystring: { type: 'object', properties: { ...consentQuery } },
      response: { 200: successOf(StatementAnalysisView) },
    },
  }, async (req) => {
    const { statementId } = req.params as { statementId: string }
    const { consentId } = req.query as { consentId?: string }
    const { result, grant } = await readStatementAnalysis(req.tenant!, statementId, actorOf(req), { consentId })
    return { success: true, data: { ...result, consent: withConsent(grant) } }
  })

  app.get('/statements/:statementId/integrity', {
    config: { scopes: ['statements:read'] },
    schema: {
      operationId: 'getStatementIntegrity', summary: 'Get the integrity signals of a statement', tags: ['Statements'],
      description: `Risk signals for human review: inconsistencies in the document or its data (each with severity, evidence ids, a plain-language explanation and possible innocent causes), the summary (overall level, counts, what to check manually), the checks that could not be evaluated, the methodology version and a fixed disclaimer. A signal is never a conclusion and nothing here is a decision. Keys of the signals and the summary keep the snake_case they are stored with. ${CONSENT_ERRORS} ${NOT_ANALYSED}`,
      params: statementParams, querystring: { type: 'object', properties: { ...consentQuery } },
      response: { 200: successOf(StatementIntegrityView) },
    },
  }, async (req) => {
    const { statementId } = req.params as { statementId: string }
    const { consentId } = req.query as { consentId?: string }
    const { result, grant } = await readStatementIntegrity(req.tenant!, statementId, actorOf(req), { consentId })
    return { success: true, data: { ...result, consent: withConsent(grant) } }
  })

  const reportJson = successOf(StatementReportView)
  app.get('/statements/:statementId/report', {
    config: {
      scopes: ['statements:read'],
      openapiResponses: {
        200: {
          description: 'The report: JSON by default, or a PDF with ?format=pdf',
          content: { 'application/json': { schema: reportJson }, 'application/pdf': { schema: { type: 'string', contentMediaType: 'application/pdf' } } },
        },
      },
    },
    schema: {
      operationId: 'getStatementReport', summary: 'Get the statement report (JSON or PDF)', tags: ['Statements'],
      description: `The standardised report of a statement: summary, income, obligations, cash flow (monthly series), integrity signals, parsing quality, assumptions and a disclaimer that the results are decision support requiring human review. \`format=json\` (default) or \`format=pdf\` (with a monthly credits and debits bar chart and a month-end balance line). Generated on demand from the stored analysis and never stored. ${CONSENT_ERRORS} ${NOT_ANALYSED}`,
      params: statementParams, querystring: { type: 'object', properties: { format: { enum: ['json', 'pdf'], default: 'json' }, ...consentQuery } },
      response: { 200: reportJson },
    },
  }, async (req, reply) => {
    const { statementId } = req.params as { statementId: string }
    const q = req.query as { format?: 'json' | 'pdf'; consentId?: string }
    const format = q.format === 'pdf' ? 'pdf' : 'json'
    const { result, grant } = await readStatementReport(req.tenant!, statementId, actorOf(req), { consentId: q.consentId, format })
    if (format === 'pdf') {
      const pdf = await reportPdf({ ...result })
      return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="statement-report-${statementId}.pdf"`).send(pdf)
    }
    return reply.send({ success: true, data: { ...result, consent: withConsent(grant) } })
  })

  const FLAG_RE = '^[a-z][a-z0-9_]{1,39}$'
  app.get('/statements/:statementId/transactions', {
    config: { scopes: ['statements:read'] },
    schema: {
      operationId: 'listStatementTransactions', summary: 'List the transactions of a statement', tags: ['Statements'],
      description: `The statement's transactions in date order, with category, confidence, who classified them, flags and the recognised merchant. The raw narration is included ONLY when the organisation's allow_raw_narration setting is on (default off). Filters: from / to (dates), direction, category, flag, needs_review and an amount range in paise. Keyset pagination: pass pagination.nextCursor back as cursor. ${CONSENT_ERRORS} ${TXN_NOTE}`,
      params: statementParams,
      querystring: {
        type: 'object',
        properties: {
          ...paginationQuery,
          from: { type: 'string', format: 'date', description: 'Transactions on or after this date (YYYY-MM-DD)' },
          to: { type: 'string', format: 'date', description: 'Transactions on or before this date (YYYY-MM-DD)' },
          direction: { enum: ['credit', 'debit'] },
          category: { type: 'string', pattern: '^[A-Z][A-Z_]{1,39}$', description: 'Category code, e.g. SALARY, EMI, ATM' },
          flag: { type: 'string', pattern: FLAG_RE, description: 'Rows carrying this flag, e.g. cash_deposit, cheque_bounce, own_transfer, recurring' },
          needs_review: { type: 'boolean', description: 'Only rows the classifier could not settle (true) or only settled rows (false)' },
          min_amount_paise: { type: 'integer', minimum: 0, description: 'Amount of the row (debit or credit), in paise, at least' },
          max_amount_paise: { type: 'integer', minimum: 0, description: 'Amount of the row, in paise, at most' },
          ...consentQuery,
        },
      },
      response: { 200: successOf({ type: 'array', items: StatementTransaction }, { pagination: Pagination }) },
    },
  }, async (req) => {
    const { statementId } = req.params as { statementId: string }
    const q = req.query as Record<string, unknown>
    const limit = pageLimit(q.limit)
    if (q.from && q.to && String(q.from) > String(q.to)) throw new ApiError(400, 'VALIDATION_ERROR', 'from must not be after to', { fields: [{ field: 'from', rule: 'range' }] })
    if (q.min_amount_paise !== undefined && q.max_amount_paise !== undefined && Number(q.min_amount_paise) > Number(q.max_amount_paise)) throw new ApiError(400, 'VALIDATION_ERROR', 'min_amount_paise must not exceed max_amount_paise', { fields: [{ field: 'min_amount_paise', rule: 'range' }] })
    const { result } = await listStatementTransactions(req.tenant!, statementId, actorOf(req), {
      consentId: q.consentId as string | undefined, cursor: q.cursor as string | undefined, limit,
      filters: {
        from: q.from as string | undefined, to: q.to as string | undefined, direction: q.direction as 'credit' | 'debit' | undefined, category: q.category as string | undefined, flag: q.flag as string | undefined,
        needsReview: q.needs_review as boolean | undefined, minAmountPaise: q.min_amount_paise as number | undefined, maxAmountPaise: q.max_amount_paise as number | undefined,
      },
    })
    return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor, limit } }
  })

  // ---- statement sets ---------------------------------------------------------------------------------------

  app.post('/customers/:customerId/statement-sets', {
    config: { scopes: ['statements:write'] },
    schema: {
      operationId: 'createStatementSet', summary: 'Analyse several statements of a customer together', tags: ['Statements'],
      description: `Combine a customer's analysed statements (2 to ${STATEMENT_SET_METHODOLOGY.maxMembers}) into one analysis: duplicate rows of overlapping periods of the same account are removed (same date, direction, amount and printed balance, and the same payment reference when both rows have one), matching debit and credit pairs across the customer's different accounts become own-account transfers, and the statements' integrity summaries are aggregated. Returns 202 with a set id; read it with GET /v1/statement-sets/{statementSetId} or wait for the statement_set.analysis_completed webhook. Send an Idempotency-Key to make retries safe. ${CONSENT_ERRORS} 404 STATEMENT_NOT_FOUND (a statement is not this organisation's, not in this environment, or was deleted), 409 STATEMENT_NOT_ANALYSED, 422 STATEMENT_SET_MIXED_CUSTOMERS (a statement belongs to another customer).`,
      params: customerParams,
      body: {
        type: 'object', required: ['statement_ids'], additionalProperties: false,
        properties: { statement_ids: { type: 'array', minItems: STATEMENT_SET_METHODOLOGY.minMembers, maxItems: STATEMENT_SET_METHODOLOGY.maxMembers, uniqueItems: true, items: { type: 'string', format: 'uuid' }, description: 'The statements to combine; every one must belong to this customer and be analysed' } },
      },
      response: { 202: successOf(StatementSetCreated) },
    },
  }, async (req, reply) => {
    const { customerId } = req.params as { customerId: string }
    const { statement_ids } = req.body as { statement_ids: string[] }
    const created = await createStatementSet(req.tenant!, customerId, statement_ids, actorOf(req))
    return reply.status(202).send({ success: true, data: created })
  })

  app.get('/statement-sets/:statementSetId', {
    config: { scopes: ['statements:read'] },
    schema: {
      operationId: 'getStatementSet', summary: 'Get a statement set', tags: ['Statements'],
      description: `Status, members, de-duplication statistics, own-account transfer pairs and, once completed, the combined analysis (the same sections as GET /v1/statements/{statementId}/analysis) and the aggregated integrity summaries. A set is deleted together with any of its statements. ${CONSENT_ERRORS} 404 STATEMENT_SET_NOT_FOUND.`,
      params: { type: 'object', required: ['statementSetId'], properties: { statementSetId: { type: 'string', maxLength: 64, description: 'Statement set id' } } },
      querystring: { type: 'object', properties: { ...consentQuery } },
      response: { 200: successOf(StatementSetView) },
    },
  }, async (req) => {
    const { statementSetId } = req.params as { statementSetId: string }
    const { consentId } = req.query as { consentId?: string }
    return { success: true, data: await readStatementSet(req.tenant!, statementSetId, actorOf(req), { consentId }) }
  })
}
