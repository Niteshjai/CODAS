// Deleting test organisations, shared by the node:test kit (tenants.ts) and the browser smoke
// test's org script (e2eOrg.ts). Kept free of node:test so plain scripts can import it.
import './harness.js'
import { platformPool } from '../db/tenantPool.js'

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
