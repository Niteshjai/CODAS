import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// The error-code table for the docs. Codes are found by scanning src/ for `new ApiError(status, 'CODE'`
// (so a new code shows up automatically); the meaning of each is written here. A test fails when a
// scanned code has no meaning, so the table cannot silently go stale.
// Console-only codes (src/console/**) are not part of the /v1 API and are skipped.

export const MEANINGS: Record<string, string> = {
  FILE_TOO_LARGE: 'The uploaded file is larger than the configured limit (default 20 MB). Nothing was stored.',
  UNSUPPORTED_FILE_TYPE: 'The file is not a PDF, XLSX or CSV (checked by content, not by name).',
  FILE_TYPE_MISMATCH: 'The file content does not match the type its name or content type declares.',
  FILE_REJECTED_BY_SCANNER: 'The virus scan flagged the file. Nothing was stored.',
  VIRUS_SCANNER_UNAVAILABLE: 'No virus scanner is configured or reachable, and production refuses unscanned uploads. Retry later.',
  PASSWORD_REQUIRED: 'The PDF is password-protected and no `password` was sent.',
  PASSWORD_INCORRECT: 'The `password` does not open the PDF. It is never stored or echoed.',
  TOO_MANY_PAGES: 'The document has more pages than the configured limit (default 200).',
  STATEMENT_UNREADABLE: 'The file could not be read as a statement (corrupt or unsupported content).',
  STATEMENT_PARSE_TIMEOUT: 'Parsing exceeded its time limit and was stopped.',
  STATEMENT_TOO_COMPLEX: 'The statement exceeds the row or memory limits for parsing.',
  STATEMENT_NOT_FOUND: 'No such statement for this organisation and environment.',
  STATEMENT_NOT_ANALYSED: 'The statement has no analysis (yet): it is still being processed, it needs manual review, processing failed, or (integrity) the signals were not computed. `details.status` says which. For a statement set: a member is not analysed.',
  STATEMENT_SET_NOT_FOUND: 'No such statement set for this organisation and environment (a set is deleted together with any of its statements).',
  STATEMENT_SET_MIXED_CUSTOMERS: 'A statement of the set belongs to another customer than the one in the path. A set combines the statements of one customer only.',
  MEMBER_NOT_ANALYSED: 'Internal: a statement of a set was no longer analysed when the combination ran (the set is marked failed).',
  FORBIDDEN_ROLE: 'Console only: this action needs a signed-in organisation member (it cannot be done with an API key).',
  PAGE_IMAGE_NOT_AVAILABLE: 'Console only: there is no stored image for that statement page (CSV and XLSX have none; older text PDFs show the parsed table only).',
  SIGNAL_NOT_FOUND: 'Console only: the statement has no active signal with that key.',
  TRANSACTION_NOT_FOUND: 'Console only: the statement has no row with that id.',
  NO_ACTIVE_OVERRIDE: 'Console only: the row has no reviewer override to revert.',
  OVERRIDE_NOT_APPLICABLE: 'Console only: that override does not fit the row (for example marking a debit as income).',
  INVALID_MULTIPART: 'The multipart/form-data body is malformed, lacks the `file` field, or has too many parts.',
  STATEMENT_EXTRACT_MISSING: 'Internal: the stored extract of the statement is missing.',
  STATEMENT_ORIGINAL_MISSING: 'Internal: the stored original of the statement is missing.',
  STATEMENT_PROCESSING_ERROR: 'Internal: processing the statement failed unexpectedly.',
  CLASSIFIER_UNAVAILABLE: 'The transaction classifier could not be reached after the retries, so the statement could not be analysed. Its parsed rows are kept; upload again later.',
  VALIDATION_ERROR: 'The request does not match the schema. `details.fields` lists each field and the rule that failed (never the value).',
  INVALID_CURSOR: 'The `cursor` is not valid for this list. Start again without a cursor.',
  INVALID_IDEMPOTENCY_KEY: '`Idempotency-Key` must be 8 to 255 characters.',
  PERSONAL_IDENTIFIER_NOT_ALLOWED: 'A field looks like a personal identifier (Aadhaar, PAN, mobile, email, long number). It is refused and never echoed back.',
  WEBHOOK_URL_NOT_ALLOWED: 'The webhook URL must be https, without credentials, and resolve to a public internet address.',
  MISSING_CREDENTIALS: 'No API key was sent. Use `Authorization: Bearer <key>` or `X-API-Key`.',
  INVALID_API_KEY: 'The key is unknown, wrong, or for another environment. The cases are not told apart.',
  API_KEY_REVOKED: 'The key was revoked.',
  API_KEY_EXPIRED: 'The key has expired. Rotate it before expiry.',
  SIGNATURE_REQUIRED: 'This key requires signed requests; the signing headers are missing.',
  SIGNATURE_INVALID: 'The request signature or nonce is invalid.',
  SIGNATURE_TIMESTAMP_INVALID: '`X-AssetMap-Timestamp` is not the current Unix time (plus or minus 300 s).',
  REPLAY_DETECTED: 'This nonce was already used with this key.',
  SIGNATURE_CHECK_UNAVAILABLE: 'Signed requests cannot be verified right now (the nonce store is unavailable). Retry shortly.',
  PLAN_LIMIT_REACHED: "The plan's monthly allowance is used up.",
  INSUFFICIENT_SCOPE: 'The key lacks a scope the operation needs; `details.required` lists them.',
  IP_NOT_ALLOWED: "The request IP is not in the key's allowlist.",
  ORG_SUSPENDED: 'The organisation is suspended.',
  ORG_PENDING_REVIEW: 'The organisation is still pending review.',
  ORG_NOT_ACTIVE: 'The organisation is not active.',
  ORG_NOT_FOUND: 'The organisation of this key could not be found.',
  ENVIRONMENT_DISABLED: 'This environment is not enabled for the organisation (for example production before approval).',
  SANDBOX_ONLY: 'The operation exists only in the sandbox.',
  CONSENT_REQUIRED: 'No valid consent covers this purpose and these scopes. `details.reason` says why: no_consent, revoked, scope_not_covered, not_yet_valid, consent_not_found_for_purpose.',
  CONSENT_EXPIRED: 'The only matching consents have expired (`details.consentId`, `details.expiredAt`).',
  CUSTOMER_NOT_FOUND: 'No such customer in this organisation and environment.',
  CONSENT_NOT_FOUND: 'No such consent for this customer.',
  WEBHOOK_NOT_FOUND: 'No such webhook endpoint.',
  DELIVERY_NOT_FOUND: 'No such webhook delivery.',
  CERTIFICATE_NOT_FOUND: 'No such erasure certificate.',
  ASSESSMENT_NOT_FOUND: 'No such assessment.',
  ESTATE_REPORT_NOT_FOUND: 'No such estate report.',
  NOT_FOUND: 'The resource or route does not exist.',
  CONSENT_ARTIFACT_EXISTS: 'A consent with this `artifactId` is already recorded.',
  CUSTOMER_ALREADY_ERASED: 'The customer was already erased.',
  IDEMPOTENCY_IN_PROGRESS: 'The first request with this Idempotency-Key is still running. Retry shortly.',
  INVALID_TRANSITION: 'The resource is not in a state that allows this change (for example revoking an already revoked consent).',
  KEY_NOT_ACTIVE: 'The API key is not active.',
  WEBHOOK_DISABLED: 'The webhook endpoint is disabled. Re-enable it with `PATCH` and `status: active`.',
  WEBHOOK_LIMIT_REACHED: 'At most 10 webhook endpoints per environment.',
  REPORT_NOT_READY: 'A PDF was requested before the report completed.',
  EXPORT_TOO_LARGE: 'The requested export range is too large. Narrow `from` / `to`.',
  TOO_MANY_TRANSACTIONS: 'At most 10,000 transactions per data push; split it.',
  FORMAT_NOT_SUPPORTED: 'Only `assetmap.ingest.v1` is accepted for data pushes.',
  IDEMPOTENCY_KEY_REUSED: 'The Idempotency-Key was already used with a different request.',
  QUOTA_EXCEEDED: 'The daily request quota for this environment is used up (`Retry-After`).',
  RATE_LIMIT_EXCEEDED: 'Too many requests for the key or the organisation (`Retry-After`).',
  SANDBOX_RESET_THROTTLED: 'The sandbox can be reset once a minute.',
  ERASURE_VERIFICATION_FAILED: 'Erasure ran but could not be verified; nothing is reported as erased. Contact AssetMap.',
  INTERNAL_ERROR: 'An internal error occurred. Quote the `requestId` when you ask for help.',
  BAD_REQUEST: 'The request could not be processed.',
  UNAUTHENTICATED: 'Authentication is required.',
  FORBIDDEN: 'You do not have access to this resource.',
  METHOD_NOT_ALLOWED: 'Method not allowed.',
  CONFLICT: 'The request conflicts with the current state of the resource.',
  PAYLOAD_TOO_LARGE: 'The request body is too large (1 MB limit).',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported content type; send `application/json`.',
}

// Raised by member management, which only the admin console API reaches
const CONSOLE_ONLY = new Set(['LAST_OWNER', 'MEMBER_EXISTS'])

export interface ErrorCode { code: string; statuses: number[]; meaning: string }

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) yield* walk(p)
    else if (p.endsWith('.ts')) yield p
  }
}

/** Codes found in src/ plus the codes the shared handlers and the OpenAPI document name. */
export function scanErrorCodes(srcDir: string): { code: string; status: number }[] {
  const found: { code: string; status: number }[] = []
  for (const file of walk(srcDir)) {
    const rel = relative(srcDir, file).split(sep).join('/')
    if (rel.startsWith('console/') || rel.startsWith('dx/') || rel.startsWith('testing/') || rel.endsWith('.test.ts')) continue
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/new ApiError\(\s*(\d{3}),\s*'([A-Z][A-Z0-9_]+)'/g)) found.push({ code: m[2], status: Number(m[1]) })
  }
  // Raised from shared handlers or tables rather than a literal call (src/http/errors.ts, packs/results.ts, v1/packs.ts)
  found.push(
    { code: 'INTERNAL_ERROR', status: 500 }, { code: 'ASSESSMENT_NOT_FOUND', status: 404 }, { code: 'ESTATE_REPORT_NOT_FOUND', status: 404 },
    { code: 'REPORT_NOT_READY', status: 409 },
    { code: 'BAD_REQUEST', status: 400 }, { code: 'UNAUTHENTICATED', status: 401 }, { code: 'FORBIDDEN', status: 403 }, { code: 'METHOD_NOT_ALLOWED', status: 405 },
    { code: 'CONFLICT', status: 409 }, { code: 'PAYLOAD_TOO_LARGE', status: 413 }, { code: 'UNSUPPORTED_MEDIA_TYPE', status: 415 },
  )
  return found
}

export function errorCodes(srcDir: string): ErrorCode[] {
  const map = new Map<string, Set<number>>()
  for (const { code, status } of scanErrorCodes(srcDir)) if (!CONSOLE_ONLY.has(code)) map.set(code, (map.get(code) ?? new Set()).add(status))
  return [...map].map(([code, s]) => ({ code, statuses: [...s].sort(), meaning: MEANINGS[code] ?? '' }))
    .sort((a, b) => a.statuses[0] - b.statuses[0] || a.code.localeCompare(b.code))
}
