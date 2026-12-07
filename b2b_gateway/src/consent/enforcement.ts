import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import { getCustomer, isUuid, auditActor, type ApiActor } from '../customers/customers.js'
import { CONSENT_COLUMNS, toConsent, type Consent } from './consents.js'
import { PURPOSES, type DataScope, type Purpose } from './vocabulary.js'

// Consent enforcement for every endpoint that returns or accepts customer data.
//
// The caller states the purpose (and may name the consent). The check runs in the database on
// every request, with the database clock, so a revocation or expiry takes effect on the very next
// request; nothing about consent is cached.
//
//   403 CONSENT_REQUIRED   no consent for this purpose, it was revoked, or it does not cover any
//                          of the data scopes the endpoint serves
//   403 CONSENT_EXPIRED    the only consents for this purpose have expired
//
// Data minimisation: the grant says which of the endpoint's scopes the consent covers; the
// endpoint returns (or stores) only those, and lists the rest as omitted.

export interface ConsentGrant {
  consent: Consent
  /** Scopes the endpoint may use: its own scopes that the consent covers. */
  allowedScopes: DataScope[]
  /** Scopes the endpoint serves that this consent does not cover (not returned). */
  omittedScopes: DataScope[]
}

export interface ConsentRequirement {
  purpose: string
  /** The data scopes this endpoint serves; at least one must be consented. */
  scopes: readonly DataScope[]
  consentId?: string
  /** Scopes the consent must cover, all of them (e.g. transactions for cashflow). */
  mustCover?: readonly DataScope[]
  /** Lock the consent row against a concurrent revocation (writes). */
  lock?: boolean
}

export async function requireConsent(
  client: pg.PoolClient, ctx: TenantContext, customerId: string, req: ConsentRequirement
): Promise<ConsentGrant> {
  if (!(PURPOSES as readonly string[]).includes(req.purpose)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `purpose must be one of ${PURPOSES.join(', ')}`, { fields: [{ field: 'purpose', rule: 'enum' }] })
  }
  const purpose = req.purpose as Purpose
  await getCustomer(client, ctx, customerId)

  if (req.consentId !== undefined && !isUuid(req.consentId)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'consentId must be a UUID', { fields: [{ field: 'consentId', rule: 'format' }] })
  }
  const rows = (await tenantRows(client, ctx, `
    SELECT ${CONSENT_COLUMNS}, (granted_at <= NOW()) AS started FROM b2b.consent_records
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3 AND purpose = $4
       AND ($5::uuid IS NULL OR id = $5::uuid)
     ORDER BY recorded_at DESC
     ${req.lock ? 'FOR SHARE' : ''}`,
    [customerId, ctx.orgId, ctx.environment, purpose, req.consentId ?? null]))

  const usable = rows.filter(r => r.status === 'active' && r.started)
  const required = { purpose, requiredScopes: [...req.scopes] }

  if (!usable.length) {
    const expired = rows.filter(r => r.status === 'expired')
      .sort((a, b) => new Date(b.expires_at as string).getTime() - new Date(a.expires_at as string).getTime())[0]
    if (expired) {
      throw new ApiError(403, 'CONSENT_EXPIRED', `The customer's consent for ${purpose} has expired. Record a new consent to continue.`,
        { ...required, consentId: expired.id, expiredAt: new Date(expired.expires_at as string).toISOString() })
    }
    const reason = req.consentId && !rows.length ? 'consent_not_found_for_purpose'
      : rows.some(r => r.status === 'revoked') ? 'revoked'
      : rows.length ? 'not_yet_valid' : 'no_consent'
    throw new ApiError(403, 'CONSENT_REQUIRED', reason === 'revoked'
      ? `The customer's consent for ${purpose} was revoked. Record a new consent to continue.`
      : `No valid consent from this customer covers ${purpose}. Record one with POST /v1/customers/{id}/consents.`,
      { ...required, reason })
  }

  // The consent covering the most of what this endpoint serves; then the one lasting longest
  const cover = (r: Record<string, unknown>) => req.scopes.filter(s => (r.data_scopes as string[]).includes(s))
  if (req.mustCover?.length) {
    const covering = usable.filter(r => req.mustCover!.every(s => (r.data_scopes as string[]).includes(s)))
    if (!covering.length) {
      throw new ApiError(403, 'CONSENT_REQUIRED', `The customer's consent for ${purpose} does not cover ${req.mustCover.join(', ')}, which this endpoint needs`,
        { ...required, requiredScopes: [...req.mustCover], reason: 'scope_not_covered', consentedScopes: usable[0].data_scopes })
    }
    usable.splice(0, usable.length, ...covering)
  }
  usable.sort((a, b) => cover(b).length - cover(a).length ||
    new Date(b.expires_at as string).getTime() - new Date(a.expires_at as string).getTime())
  const best = usable[0]
  const allowedScopes = cover(best)
  if (!allowedScopes.length) {
    throw new ApiError(403, 'CONSENT_REQUIRED', `The customer's consent for ${purpose} does not cover any of: ${req.scopes.join(', ')}`,
      { ...required, reason: 'scope_not_covered', consentId: best.id, consentedScopes: best.data_scopes })
  }
  return {
    consent: toConsent(best),
    allowedScopes,
    omittedScopes: req.scopes.filter(s => !allowedScopes.includes(s)),
  }
}

/** Audit a read of customer data: who (key), what (endpoint, scopes), under which consent. Same transaction as the read. */
export async function auditDataAccess(
  client: pg.PoolClient, ctx: TenantContext, grant: ConsentGrant, actor: ApiActor, what: { endpoint: string }
): Promise<void> {
  await appendAuditEvent(client, ctx.orgId, {
    action: 'data.accessed', ...auditActor(actor),
    environment: ctx.environment, resourceType: 'end_customer', resourceId: grant.consent.customerId,
    consentId: grant.consent.id, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
    metadata: { endpoint: what.endpoint, purpose: grant.consent.purpose, scopes: grant.allowedScopes },
  })
}
