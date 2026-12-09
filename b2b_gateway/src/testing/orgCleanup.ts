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
  // Background writes that outlive a test file (the buffered API-call meter flush, a job finishing)
  // can lock the same organisation rows; Postgres then aborts one side with a deadlock. The delete is
  // safe to repeat, so retry a few times before failing the file.
  for (let attempt = 1; ; attempt++) {
    try {
      return await destroyOnce(orgIds)
    } catch (err) {
      if ((err as { code?: string }).code !== '40P01' || attempt >= 3) throw err
      await new Promise(r => setTimeout(r, 200 * attempt))
    }
  }
}

async function destroyOnce(orgIds: string[]): Promise<void> {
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
