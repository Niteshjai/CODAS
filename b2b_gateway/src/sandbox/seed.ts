import type pg from 'pg'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantContext, tenantRows, withTenant, type TenantContext } from '../tenancy/context.js'
import { createCustomer, findCustomerByExternalRef, type ApiActor } from '../customers/customers.js'
import { CONSENT_COLUMNS, recordConsent, revokeConsent, toConsent, type Consent } from '../consent/consents.js'
import { DATA_SCOPES, PURPOSES, type Purpose } from '../consent/vocabulary.js'
import { ingestCustomerData } from '../ingest/ingest.js'
import { todayIst } from '../ingest/normalise.js'
import { beginVendorCall } from './vendorGuard.js'
import { PERSONAS, SEED_VERSION, generatePersona } from './personas.js'

// Seeds an organisation's SANDBOX with the synthetic personas: one customer per persona, an
// active consent for every purpose (all data scopes), and the persona's data pushed through the
// real ingest pipeline, so developers exercise exactly what production does. Plus three demo
// customers for the consent error paths.
//
// Idempotent: running it again keeps the same customer and consent ids, replaces the persona's
// data with a fresh generation (as of today, or opts.asOf), and records consents again only where
// they lapsed. Customers the developer created are never touched.
//
// The environment is fixed to sandbox here, and every run writes a `synthetic_generator` vendor
// call, which the database refuses in production (migration 048): synthetic data cannot be
// written into a production environment even by a bug that passes a production context.

export const SANDBOX_REF_PREFIX = 'sandbox-persona:'
const SYSTEM: ApiActor = { apiKeyId: null, systemId: 'sandbox-seeder' }

export const DEMO_CUSTOMERS = [
  { id: 'demo_no_consent', label: 'Demo: no consent', description: 'Every data call returns 403 CONSENT_REQUIRED (reason no_consent).' },
  { id: 'demo_consent_revoked', label: 'Demo: revoked consent', description: 'Its consent was revoked: data calls return 403 CONSENT_REQUIRED (reason revoked).' },
  { id: 'demo_consent_expired', label: 'Demo: expired consent', description: 'Its only consent has expired: data calls return 403 CONSENT_EXPIRED.' },
] as const

export interface SeededCustomer {
  personaId: string
  customerId: string
  consents: { purpose: Purpose; consentId: string }[]
  ingested?: { accounts: number; transactions: number; rejected: number }
}

async function activeConsents(client: pg.PoolClient, ctx: TenantContext, customerId: string): Promise<Consent[]> {
  const rows = await tenantRows(client, ctx,
    `SELECT ${CONSENT_COLUMNS} FROM b2b.consent_records WHERE customer_id = $1 AND org_id = $2 AND environment = $3 ORDER BY recorded_at`,
    [customerId, ctx.orgId, ctx.environment])
  return rows.map(toConsent)
}

const consentInput = (purpose: Purpose) => ({
  purpose, dataScopes: [...DATA_SCOPES],
  grantedAt: new Date(Date.now() - 86_400_000).toISOString(),
  expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
  collectedBy: 'account_aggregator', evidenceRef: 'SANDBOX-SYNTHETIC',
})

async function seedPersona(ctx: TenantContext, personaId: string, asOf: string): Promise<SeededCustomer> {
  return withTenant(ctx, async client => {
    await beginVendorCall(client, ctx, 'synthetic_generator', 'sandbox.seed')
    const { customer } = await createCustomer(client, ctx, { externalRef: `${SANDBOX_REF_PREFIX}${personaId}` }, SYSTEM)

    const consents: SeededCustomer['consents'] = []
    const current = (await activeConsents(client, ctx, customer.id)).filter(c => c.status === 'active')
    for (const purpose of PURPOSES) {
      const have = current.find(c => c.purpose === purpose && c.dataScopes.length === DATA_SCOPES.length)
      const consent = have ?? await recordConsent(client, ctx, customer.id, consentInput(purpose), SYSTEM)
      consents.push({ purpose, consentId: consent.id })
    }

    // Replace the persona's data with a fresh generation
    await client.query(`DELETE FROM b2b.customer_accounts WHERE customer_id = $1`, [customer.id])
    const generated = generatePersona(personaId, { asOf, consentId: consents[0].consentId })
    const ingested = { accounts: 0, transactions: 0, rejected: 0 }
    for (const payload of generated.payloads) {
      const s = await ingestCustomerData(client, ctx, customer.id, payload, SYSTEM, undefined)
      ingested.accounts += s.accounts.stored
      ingested.transactions += s.transactions.stored
      ingested.rejected += s.accounts.rejected + s.transactions.rejected
    }
    return { personaId, customerId: customer.id, consents, ingested }
  })
}

async function seedDemo(ctx: TenantContext, demoId: typeof DEMO_CUSTOMERS[number]['id']): Promise<SeededCustomer> {
  return withTenant(ctx, async client => {
    const { customer } = await createCustomer(client, ctx, { externalRef: `${SANDBOX_REF_PREFIX}${demoId}` }, SYSTEM)
    const existing = await activeConsents(client, ctx, customer.id)
    if (demoId === 'demo_consent_revoked' && !existing.length) {
      const c = await recordConsent(client, ctx, customer.id, consentInput('credit_assessment'), SYSTEM)
      await revokeConsent(client, ctx, c.id, 'customer_request', SYSTEM)
    }
    if (demoId === 'demo_consent_expired' && !existing.length) {
      // The API only accepts consents that are still valid; write an already expired one directly
      await client.query(`
        INSERT INTO b2b.consent_records (org_id, environment, customer_id, purpose, data_scopes, granted_at, expires_at, collected_by, evidence_ref)
        VALUES ($1, $2, $3, 'credit_assessment', $4, NOW() - interval '400 days', NOW() - interval '35 days', 'account_aggregator', 'SANDBOX-SYNTHETIC')`,
        [ctx.orgId, ctx.environment, customer.id, [...DATA_SCOPES]])
    }
    const after = await activeConsents(client, ctx, customer.id)
    return { personaId: demoId, customerId: customer.id, consents: after.map(c => ({ purpose: c.purpose, consentId: c.id })) }
  })
}

/** Seed (or reset) the sandbox of an organisation. */
export async function seedSandbox(orgId: string, opts: { asOf?: string } = {}): Promise<{ asOf: string; seedVersion: string; customers: SeededCustomer[] }> {
  const ctx = tenantContext(orgId, 'sandbox')
  const asOf = opts.asOf ?? todayIst()
  const customers: SeededCustomer[] = []
  for (const p of PERSONAS) customers.push(await seedPersona(ctx, p.id, asOf))
  for (const d of DEMO_CUSTOMERS) customers.push(await seedDemo(ctx, d.id))
  await withTenant(ctx, c => appendAuditEvent(c, orgId, {
    action: 'sandbox.seeded', actorType: 'system', actorId: 'sandbox-seeder', environment: 'sandbox',
    resourceType: 'organization', resourceId: orgId, metadata: { personas: PERSONAS.length, seedVersion: SEED_VERSION, asOf },
  }))
  return { asOf, seedVersion: SEED_VERSION, customers }
}

/** The personas and demo customers with their customer ids in this sandbox (null until seeded). */
export async function listSandboxCustomers(ctx: TenantContext): Promise<{ id: string; label: string; description: string; traits: string[]; customerId: string | null; consents: { purpose: string; consentId: string; status: string }[] }[]> {
  const all = [
    ...PERSONAS.map(p => ({ id: p.id, label: p.label, description: p.description, traits: [...p.traits] })),
    ...DEMO_CUSTOMERS.map(d => ({ id: d.id, label: d.label, description: d.description, traits: [] as string[] })),
  ]
  return withTenant(ctx, async client => {
    const out = []
    for (const p of all) {
      const customer = await findCustomerByExternalRef(client, ctx, `${SANDBOX_REF_PREFIX}${p.id}`)
      const consents = customer ? (await activeConsents(client, ctx, customer.id)).map(c => ({ purpose: c.purpose, consentId: c.id, status: c.status })) : []
      out.push({ ...p, customerId: customer?.id ?? null, consents })
    }
    return out
  })
}
