// Tenant-isolation test kit: create organisations through the real code paths and tear them
// down afterwards. Every later phase's isolation tests (customers, consents, data, keys,
// webhooks, jobs) build on two orgs from here and assert that org A never sees org B.
import { after } from 'node:test'
import { randomBytes } from 'node:crypto'
import './harness.js'
import { b2bConfig } from '../config/b2bConfig.js'
import { platformPool, tenantPool } from '../db/tenantPool.js'
import { createOrganization, type OrgType } from '../tenancy/organizations.js'
import { setOrgStatus, enableProduction } from '../tenancy/platformOps.js'
import { tenantContext, type TenantContext, type Environment } from '../tenancy/context.js'
import { closeSharedConnections } from './harness.js'

/** Isolation tests are meaningless if the tenant role bypasses RLS: refuse to run them that way. */
export async function requireEnforcedRls(): Promise<void> {
  if (b2bConfig().tenantPoolIsFallback) {
    throw new Error('B2B_APP_DATABASE_URL is not set: isolation tests must run as the b2b_app role (see db/roles/001_create_b2b_app_role.sql)')
  }
  const r = await tenantPool().query(`SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`)
  if (r.rows[0].bypass) throw new Error('The tenant connection bypasses row-level security: isolation tests cannot prove anything')
}

export interface TestOrg {
  orgId: string
  ownerMemberId: string
  ctx: (environment?: Environment) => TenantContext
}

const created: string[] = []

// Registered at import time so it attaches to the test FILE. (Calling after() inside a before()
// hook attaches it to that hook, which would delete the orgs before any test runs.)
// Close the shared connections even when cleanup fails: an open Redis or pool handle would keep the
// test process alive forever instead of letting the failure be reported.
after(async () => {
  try {
    await destroyTestOrgs(created.splice(0))
  } finally {
    await closeSharedConnections()
  }
})

export async function createTestOrg(label: string, opts: { status?: 'pending_review' | 'active' | 'suspended'; production?: boolean; orgType?: OrgType; seedSandbox?: boolean } = {}): Promise<TestOrg> {
  const { orgId, ownerMemberId } = await createOrganization(
    { legalName: `${label} Test Org ${randomBytes(3).toString('hex')}`, orgType: opts.orgType ?? 'nbfc', ownerEmail: `owner-${randomBytes(4).toString('hex')}@example.test` },
    { type: 'system', id: 'test-suite' },
    { seedSandbox: opts.seedSandbox ?? false }
  )
  created.push(orgId)
  if (opts.status && opts.status !== 'pending_review') {
    await setOrgStatus(orgId, 'active', { operator: 'test-suite' })
    if (opts.production) await enableProduction(orgId, { operator: 'test-suite' })
    if (opts.status === 'suspended') await setOrgStatus(orgId, 'suspended', { operator: 'test-suite' })
  }
  return { orgId, ownerMemberId, ctx: (environment: Environment = 'sandbox') => tenantContext(orgId, environment) }
}

/**
 * Remove test orgs including their append-only audit events. Needs a superuser connection
 * (session_replication_role disables the immutability trigger); the harness has already
 * refused to run against anything but a local or CI database.
 */
export async function destroyTestOrgs(orgIds: string[]): Promise<void> {
  if (!orgIds.length) return
  const client = await platformPool().connect()
  try {
    await client.query('BEGIN')
    // Replica mode disables the audit log's immutability trigger, but ALSO the triggers that
    // implement ON DELETE CASCADE: use it only for the audit rows, then switch back so deleting
    // the organisations cascades to every tenant table (keys, members, idempotency, ...)
    await client.query(`SET LOCAL session_replication_role = replica`)
    await client.query(`DELETE FROM b2b.audit_events WHERE org_id = ANY($1::uuid[])`, [orgIds])
    await client.query(`DELETE FROM b2b.audit_chain_heads WHERE org_id = ANY($1::uuid[])`, [orgIds])
    await client.query(`SET LOCAL session_replication_role = origin`)
    await client.query(`DELETE FROM b2b.organizations WHERE id = ANY($1::uuid[])`, [orgIds])
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** A raw b2b_app connection with an arbitrary (or no) tenant setting, for attack-style tests. */
export async function rawTenantQuery(setting: { orgId?: string | null; environment?: string | null }, sql: string, params: unknown[] = []) {
  const client = await tenantPool().connect()
  try {
    await client.query('BEGIN')
    if (setting.orgId !== undefined) await client.query(`SELECT set_config('app.org_id', $1, true)`, [setting.orgId ?? ''])
    if (setting.environment !== undefined) await client.query(`SELECT set_config('app.environment', $1, true)`, [setting.environment ?? ''])
    const r = await client.query(sql, params)
    await client.query('COMMIT')
    return r
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}
