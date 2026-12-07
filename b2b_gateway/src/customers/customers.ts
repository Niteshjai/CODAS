import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { keyedHash } from '../crypto/fieldCrypto.js'
import { findPii } from '../privacy/piiGuard.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import { decodeCursor, toPage, type Page } from '../http/pagination.js'

// End customers: the institution's customers, known here only by an org-scoped random id.
//
// The institution may attach its own reference (e.g. its CRM customer id) so that creating the
// same customer twice returns the same id. The reference is stored only as a keyed hash, scoped
// to the org and environment, and anything that looks like a personal identifier (Aadhaar, PAN,
// mobile, email, account number) is refused, so no raw identifier is ever stored.

/**
 * Who acts: an institution's API key, a console member (memberId, apiKeyId null), or (both null)
 * an AssetMap system job such as sandbox seeding.
 */
export interface ApiActor { apiKeyId: string | null; memberId?: string; systemId?: string; requestId?: string; sourceIp?: string | null }

export function auditActor(a: ApiActor): { actorType: 'api_key' | 'member' | 'system'; actorId: string; apiKeyId: string | null } {
  if (a.apiKeyId) return { actorType: 'api_key', actorId: a.apiKeyId, apiKeyId: a.apiKeyId }
  if (a.memberId) return { actorType: 'member', actorId: a.memberId, apiKeyId: null }
  return { actorType: 'system', actorId: a.systemId ?? 'system', apiKeyId: null }
}

export interface Customer {
  id: string
  status: 'active' | 'erased'
  hasExternalRef: boolean
  createdAt: string
}

const EXTERNAL_REF = /^[A-Za-z0-9][A-Za-z0-9_.:\-/]{0,127}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isUuid = (s: string): boolean => UUID.test(s)

function externalRefHash(ctx: TenantContext, ref: string): string {
  return keyedHash(ref, `customer_ref:${ctx.orgId}:${ctx.environment}`)
}

export function validateExternalRef(ref: unknown): string | null {
  if (ref === undefined || ref === null) return null
  if (typeof ref !== 'string' || !EXTERNAL_REF.test(ref)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'externalRef must be 1-128 characters: letters, digits and _ . : - /', { fields: [{ field: 'externalRef', rule: 'pattern' }] })
  }
  const pii = findPii(ref)
  if (pii) {
    throw new ApiError(400, 'PERSONAL_IDENTIFIER_NOT_ALLOWED',
      'externalRef looks like a personal identifier. Use your own internal customer reference, never an Aadhaar, PAN, mobile number, email or account number.',
      { field: 'externalRef', kind: pii.kind })
  }
  return ref
}

const toCustomer = (r: Record<string, unknown>): Customer => ({
  id: r.id as string,
  status: r.status as Customer['status'],
  hasExternalRef: r.external_ref_hash !== null,
  createdAt: new Date(r.created_at as string).toISOString(),
})

/** Create a customer, or return the existing one with the same externalRef (created: false). */
export async function createCustomer(
  client: pg.PoolClient, ctx: TenantContext, input: { externalRef?: unknown }, actor: ApiActor
): Promise<{ customer: Customer; created: boolean }> {
  const ref = validateExternalRef(input.externalRef)
  const refHash = ref ? externalRefHash(ctx, ref) : null

  const inserted = await tenantRows(client, ctx, `
    INSERT INTO b2b.end_customers (org_id, environment, external_ref_hash, created_by_key)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (org_id, environment, external_ref_hash) WHERE external_ref_hash IS NOT NULL DO NOTHING
    RETURNING *`, [ctx.orgId, ctx.environment, refHash, actor.apiKeyId])

  if (inserted[0]) {
    await appendAuditEvent(client, ctx.orgId, {
      action: 'customer.created', ...auditActor(actor),
      environment: ctx.environment, resourceType: 'end_customer', resourceId: inserted[0].id as string,
      requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      metadata: { externalRef: refHash !== null },
    })
    return { customer: toCustomer(inserted[0]), created: true }
  }
  const existing = await tenantRows(client, ctx,
    `SELECT * FROM b2b.end_customers WHERE org_id = $1 AND environment = $2 AND external_ref_hash = $3`,
    [ctx.orgId, ctx.environment, refHash])
  return { customer: toCustomer(existing[0]), created: false }
}

/** The customer an institution reference points to, if any (no audit: nothing is created). */
export async function findCustomerByExternalRef(client: pg.PoolClient, ctx: TenantContext, ref: string): Promise<Customer | null> {
  const rows = await tenantRows(client, ctx,
    `SELECT * FROM b2b.end_customers WHERE org_id = $1 AND environment = $2 AND external_ref_hash = $3 AND status = 'active'`,
    [ctx.orgId, ctx.environment, externalRefHash(ctx, ref)])
  return rows[0] ? toCustomer(rows[0]) : null
}

/** The customer, or 404 (also for another org's customer: RLS hides it). */
export async function getCustomer(client: pg.PoolClient, ctx: TenantContext, customerId: string, opts: { lock?: boolean } = {}): Promise<Customer> {
  if (!isUuid(customerId)) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found')
  const rows = await tenantRows(client, ctx,
    `SELECT * FROM b2b.end_customers WHERE id = $1 AND org_id = $2 AND environment = $3${opts.lock ? ' FOR SHARE' : ''}`,
    [customerId, ctx.orgId, ctx.environment])
  if (!rows[0] || rows[0].status !== 'active') throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found')
  return toCustomer(rows[0])
}

/** Customers, newest first, keyset-paginated. */
export async function listCustomers(client: pg.PoolClient, ctx: TenantContext, opts: { limit: number; cursor?: string }): Promise<Page<Customer>> {
  const after = decodeCursor('customers', opts.cursor, 2)
  const rows = await tenantRows(client, ctx, `
    SELECT *, created_at::text AS created_key FROM b2b.end_customers
     WHERE org_id = $1 AND environment = $2 AND status = 'active'
       AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
     ORDER BY created_at DESC, id DESC
     LIMIT $5`, [ctx.orgId, ctx.environment, after?.[0] ?? null, after?.[1] ?? null, opts.limit + 1])
  return toPage('customers', rows, opts.limit, r => [r.created_key as string, r.id as string], toCustomer)
}
