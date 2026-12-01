import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { findPii } from '../privacy/piiGuard.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import { decodeCursor, toPage, type Page } from '../http/pagination.js'
import { emitEvent } from '../webhooks/events.js'
import { DELETION_REQUEST_SQL } from '../privacy/retention.js'
import { getCustomer, isUuid, auditActor, type ApiActor } from '../customers/customers.js'
import {
  PURPOSES, DATA_SCOPES, COLLECTED_BY, REVOCATION_REASONS,
  type Purpose, type DataScope, type CollectedBy, type RevocationReason,
} from './vocabulary.js'

// Consent records (migration 045). The institution records its customer's consent here before it
// pushes data or reads results; every data endpoint then checks it (enforcement.ts). Records are
// never edited: revocation is the only change, it is final, and it queues deletion of data the
// customer no longer consents to (deletion.ts).

export type ConsentStatus = 'active' | 'expired' | 'revoked'

export interface Consent {
  id: string
  customerId: string
  purpose: Purpose
  dataScopes: DataScope[]
  status: ConsentStatus
  grantedAt: string
  expiresAt: string
  collectedBy: CollectedBy
  evidenceRef: string | null
  artifactId: string | null
  recordedAt: string
  revokedAt: string | null
  revocationReason: RevocationReason | null
}

export interface ConsentInput {
  purpose: string
  dataScopes: string[]
  grantedAt: string
  expiresAt: string
  collectedBy: string
  evidenceRef?: string | null
  artifactId?: string | null
}

export const MAX_CONSENT_DAYS = 3650
const CLOCK_SKEW_MS = 5 * 60_000
const REFERENCE = /^[\x21-\x7e]([\x20-\x7e]{0,198}[\x21-\x7e])?$/

const invalid = (field: string, rule: string, message: string) =>
  new ApiError(400, 'VALIDATION_ERROR', message, { fields: [{ field, rule }] })

function parseInstant(value: string, field: string): Date {
  // RFC 3339 with an explicit offset: a consent instant must not depend on the server's time zone
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw invalid(field, 'format', `${field} must be an ISO 8601 date-time with a time zone, e.g. 2026-04-01T10:00:00+05:30`)
  }
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) throw invalid(field, 'format', `${field} is not a valid date-time`)
  return d
}

function validReference(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !REFERENCE.test(value)) {
    throw invalid(field, 'pattern', `${field} must be 1-200 printable ASCII characters`)
  }
  const pii = findPii(value)
  if (pii) {
    throw new ApiError(400, 'PERSONAL_IDENTIFIER_NOT_ALLOWED',
      `${field} looks like it contains a personal identifier. Send a reference to the evidence you hold, not personal data.`,
      { field, kind: pii.kind })
  }
  return value
}

export function validateConsentInput(input: ConsentInput, now = new Date()): {
  purpose: Purpose; dataScopes: DataScope[]; grantedAt: Date; expiresAt: Date; collectedBy: CollectedBy
  evidenceRef: string | null; artifactId: string | null
} {
  if (!(PURPOSES as readonly string[]).includes(input.purpose)) throw invalid('purpose', 'enum', `purpose must be one of ${PURPOSES.join(', ')}`)
  const scopes = [...new Set(input.dataScopes ?? [])]
  if (!scopes.length || !scopes.every(s => (DATA_SCOPES as readonly string[]).includes(s))) {
    throw invalid('dataScopes', 'enum', `dataScopes must be a non-empty list of ${DATA_SCOPES.join(', ')}`)
  }
  if (!(COLLECTED_BY as readonly string[]).includes(input.collectedBy)) throw invalid('collectedBy', 'enum', `collectedBy must be one of ${COLLECTED_BY.join(', ')}`)
  const grantedAt = parseInstant(input.grantedAt, 'grantedAt')
  const expiresAt = parseInstant(input.expiresAt, 'expiresAt')
  if (grantedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) throw invalid('grantedAt', 'maximum', 'grantedAt cannot be in the future')
  if (expiresAt.getTime() <= now.getTime()) throw invalid('expiresAt', 'minimum', 'expiresAt must be in the future')
  if (expiresAt.getTime() <= grantedAt.getTime()) throw invalid('expiresAt', 'minimum', 'expiresAt must be after grantedAt')
  if (expiresAt.getTime() - grantedAt.getTime() > MAX_CONSENT_DAYS * 86_400_000) {
    throw invalid('expiresAt', 'maximum', `A consent can last at most ${MAX_CONSENT_DAYS} days`)
  }
  return {
    purpose: input.purpose as Purpose,
    dataScopes: DATA_SCOPES.filter(s => scopes.includes(s)),     // canonical order
    grantedAt, expiresAt,
    collectedBy: input.collectedBy as CollectedBy,
    evidenceRef: validReference(input.evidenceRef, 'evidenceRef'),
    artifactId: validReference(input.artifactId, 'artifactId'),
  }
}

// status is computed by the database clock so every check agrees on "now"
export const CONSENT_COLUMNS = `*,
  CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
       WHEN expires_at <= NOW() THEN 'expired'
       ELSE 'active' END AS status`

const iso = (v: unknown): string => new Date(v as string).toISOString()

export function toConsent(r: Record<string, unknown>): Consent {
  return {
    id: r.id as string,
    customerId: r.customer_id as string,
    purpose: r.purpose as Purpose,
    dataScopes: r.data_scopes as DataScope[],
    status: r.status as ConsentStatus,
    grantedAt: iso(r.granted_at),
    expiresAt: iso(r.expires_at),
    collectedBy: r.collected_by as CollectedBy,
    evidenceRef: (r.evidence_ref as string | null) ?? null,
    artifactId: (r.artifact_id as string | null) ?? null,
    recordedAt: iso(r.recorded_at),
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    revocationReason: (r.revocation_reason as RevocationReason | null) ?? null,
  }
}

export async function recordConsent(
  client: pg.PoolClient, ctx: TenantContext, customerId: string, input: ConsentInput, actor: ApiActor
): Promise<Consent> {
  const v = validateConsentInput(input)
  await getCustomer(client, ctx, customerId, { lock: true })
  if (v.artifactId) {
    const dup = await tenantRows(client, ctx,
      `SELECT id FROM b2b.consent_records WHERE org_id = $1 AND environment = $2 AND artifact_id = $3`,
      [ctx.orgId, ctx.environment, v.artifactId])
    if (dup[0]) throw new ApiError(409, 'CONSENT_ARTIFACT_EXISTS', 'A consent with this artifactId is already recorded', { consentId: dup[0].id })
  }
  const rows = await tenantRows(client, ctx, `
    INSERT INTO b2b.consent_records
      (org_id, environment, customer_id, purpose, data_scopes, granted_at, expires_at, collected_by, evidence_ref, artifact_id, recorded_by_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING ${CONSENT_COLUMNS}`,
    [ctx.orgId, ctx.environment, customerId, v.purpose, v.dataScopes, v.grantedAt, v.expiresAt, v.collectedBy, v.evidenceRef, v.artifactId, actor.apiKeyId])
  const consent = toConsent(rows[0])
  await appendAuditEvent(client, ctx.orgId, {
    action: 'consent.recorded', ...auditActor(actor),
    environment: ctx.environment, resourceType: 'end_customer', resourceId: customerId, consentId: consent.id,
    requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
    metadata: { purpose: v.purpose, dataScopes: v.dataScopes, collectedBy: v.collectedBy, expiresAt: consent.expiresAt, artifactId: v.artifactId !== null },
  })
  return consent
}

export async function getConsent(client: pg.PoolClient, ctx: TenantContext, consentId: string, opts: { lock?: 'share' | 'update' } = {}): Promise<Consent> {
  if (!isUuid(consentId)) throw new ApiError(404, 'CONSENT_NOT_FOUND', 'Consent not found')
  const lock = opts.lock === 'update' ? ' FOR UPDATE' : opts.lock === 'share' ? ' FOR SHARE' : ''
  const rows = await tenantRows(client, ctx,
    `SELECT ${CONSENT_COLUMNS} FROM b2b.consent_records WHERE id = $1 AND org_id = $2 AND environment = $3${lock}`,
    [consentId, ctx.orgId, ctx.environment])
  if (!rows[0]) throw new ApiError(404, 'CONSENT_NOT_FOUND', 'Consent not found')
  return toConsent(rows[0])
}

/** A customer's consents, newest first, keyset-paginated. */
export async function listConsents(client: pg.PoolClient, ctx: TenantContext, customerId: string, opts: { limit: number; cursor?: string }): Promise<Page<Consent>> {
  await getCustomer(client, ctx, customerId)
  const after = decodeCursor('consents', opts.cursor, 2)
  const rows = await tenantRows(client, ctx, `
    SELECT ${CONSENT_COLUMNS}, recorded_at::text AS recorded_key FROM b2b.consent_records
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3
       AND ($4::timestamptz IS NULL OR (recorded_at, id) < ($4::timestamptz, $5::uuid))
     ORDER BY recorded_at DESC, id DESC
     LIMIT $6`, [customerId, ctx.orgId, ctx.environment, after?.[0] ?? null, after?.[1] ?? null, opts.limit + 1])
  return toPage('consents', rows, opts.limit, r => [r.recorded_key as string, r.id as string], toConsent)
}

/**
 * Revoke a consent. Access under it stops with this commit (every data request re-checks consent
 * in the database). A deletion request is inserted in the same transaction; the caller queues it
 * after the commit (deletion.ts), and a sweep picks it up if the queue was unavailable.
 * Revoking an already revoked consent changes nothing and returns it.
 */
export async function revokeConsent(
  client: pg.PoolClient, ctx: TenantContext, consentId: string, reason: string | undefined, actor: ApiActor
): Promise<{ consent: Consent; deletionRequestId: string | null; deletionDue: boolean; alreadyRevoked: boolean }> {
  const r = reason ?? 'institution_request'
  if (!(REVOCATION_REASONS as readonly string[]).includes(r)) throw invalid('reason', 'enum', `reason must be one of ${REVOCATION_REASONS.join(', ')}`)
  const current = await getConsent(client, ctx, consentId, { lock: 'update' })
  if (current.status === 'revoked') return { consent: current, deletionRequestId: null, deletionDue: false, alreadyRevoked: true }

  const rows = await tenantRows(client, ctx, `
    UPDATE b2b.consent_records SET revoked_at = NOW(), revocation_reason = $2, revoked_by_key = $3
     WHERE id = $1 AND org_id = $4 AND environment = $5
    RETURNING ${CONSENT_COLUMNS}`, [consentId, r, actor.apiKeyId, ctx.orgId, ctx.environment])
  const consent = toConsent(rows[0])
  // Follows the org's retention policy: deletion (or anonymisation) after its grace period
  const del = await tenantRows(client, ctx, DELETION_REQUEST_SQL('consent_revoked'), [ctx.orgId, ctx.environment, consent.customerId, consent.id])
  await appendAuditEvent(client, ctx.orgId, {
    action: 'consent.revoked', ...auditActor(actor),
    environment: ctx.environment, resourceType: 'end_customer', resourceId: consent.customerId, consentId: consent.id,
    requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
    metadata: { reason: r, deletionRequestId: del[0].id },
  })
  await emitEvent(client, ctx, 'consent.revoked', { consentId: consent.id, customerId: consent.customerId, reason: r, revokedAt: consent.revokedAt })
  return { consent, deletionRequestId: del[0].id as string, deletionDue: new Date(del[0].not_before as string) <= new Date(), alreadyRevoked: false }
}
