import type { FastifyInstance } from 'fastify'
import { ApiError } from '../http/errors.js'
import { receiveStatement, readStatement } from '../statements/service.js'
import type { UploadParts } from '../statements/multipart.js'
import { actorOf } from './customers.js'
import { ConsentUsed, component, customerParams, successOf } from './schemas.js'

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
    'balances', 'parseConfidence', 'pageCount', 'qualityReport', 'failureCode', 'receivedAt', 'parsedAt', 'retentionUntil'],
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
    qualityReport: { type: 'object', additionalProperties: true, description: 'Counts, reason codes and page / row positions: pages and rows parsed, rows rejected (code and position, never values), confidence components, warnings' },
    failureCode: nullable({ type: 'string' }),
    receivedAt: { type: 'string', format: 'date-time' }, parsedAt: nullable({ type: 'string', format: 'date-time' }),
    retentionUntil: { type: 'string', format: 'date-time', description: 'The file, its extract and the rows are deleted at the latest then (the organisation\'s statement retention, default 30 days), or earlier if consent ends' },
  },
})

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
              },
            },
          },
        },
      },
    },
    schema: {
      operationId: 'uploadStatement', summary: 'Upload a bank statement', tags: ['Statements'],
      description: `Upload a customer's bank statement as multipart/form-data (\`file\`, and \`password\` for an encrypted PDF). Needs a consent for purpose bank_statement_analysis covering the statements scope. The file is scanned, stored encrypted and processed asynchronously; the response is 202 with the statement id. Send an Idempotency-Key to make retries safe. ${CONSENT_ERRORS} Other refusals: 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE / FILE_TYPE_MISMATCH, 422 FILE_REJECTED_BY_SCANNER / PASSWORD_REQUIRED / PASSWORD_INCORRECT / TOO_MANY_PAGES / STATEMENT_UNREADABLE, 503 VIRUS_SCANNER_UNAVAILABLE. A refused upload stores nothing.`,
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
}
