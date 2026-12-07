import type pg from 'pg'
import { platformPool } from '../db/tenantPool.js'
import { ENVIRONMENTS, tenantContext, withPlatformTenant, type Environment } from '../tenancy/context.js'
import { decryptField, encryptField, keyIdOf } from './fieldCrypto.js'
import { activeKeyProvider } from './keyProviders.js'
import { ENCRYPTED_COLUMNS } from './encryptedColumns.js'

// Key rotation for field encryption. Rotating is:
//   1. add the new key to the keyring (B2B_DATA_KEYS, or the wrapped keyring with a KMS) and make it
//      active (B2B_DATA_ACTIVE_KEY); new ciphertexts use it at once, old ones still decrypt;
//   2. run this job (npm run org -- reencrypt --operator <you>): every ciphertext on another key is
//      decrypted and re-encrypted with the active key, tenant by tenant, in batches;
//   3. when the encryption_keys health check reports nothing left on the old key (and caches have
//      expired, ~60 s), remove the old key from the keyring.
// Each run is recorded in b2b.key_rotation_runs.

const BATCH = 500

export interface KeyUsage { [table_column: string]: Record<string, number> }

async function forEachTenant(fn: (orgId: string, environment: Environment | null) => Promise<void>, onlyOrgs?: string[]): Promise<void> {
  const orgs = (await platformPool().query(`SELECT id FROM b2b.organizations WHERE ($1::uuid[] IS NULL OR id = ANY($1::uuid[])) ORDER BY id`, [onlyOrgs ?? null])).rows.map(r => r.id as string)
  for (const orgId of orgs) {
    await fn(orgId, null)
    for (const env of ENVIRONMENTS) await fn(orgId, env)
  }
}

const tableColumn = (t: string, c: string) => `${t}.${c}`

/** Count ciphertexts per key id, per column, across every tenant. */
export async function keyUsage(opts: { orgIds?: string[] } = {}): Promise<KeyUsage> {
  const usage: KeyUsage = {}
  await forEachTenant(async (orgId, env) => {
    const cols = ENCRYPTED_COLUMNS.filter(c => c.environmentScoped === (env !== null))
    if (!cols.length) return
    await withPlatformTenant(tenantContext(orgId, env ?? 'sandbox'), async client => {
      for (const c of cols) {
        const r = await client.query(`
          SELECT split_part(${c.column}, '.', 2) AS kid, count(*)::int AS n FROM b2b.${c.table}
           WHERE org_id = $1 ${env ? 'AND environment = $2' : ''} AND ${c.column} IS NOT NULL GROUP BY 1`, env ? [orgId, env] : [orgId])
        const slot = (usage[tableColumn(c.table, c.column)] ??= {})
        for (const row of r.rows) slot[row.kid] = (slot[row.kid] ?? 0) + row.n
      }
    })
  }, opts.orgIds)
  return usage
}

async function reencryptTenant(client: pg.PoolClient, orgId: string, env: Environment | null, target: string, dryRun: boolean, counts: Record<string, number>): Promise<void> {
  for (const c of ENCRYPTED_COLUMNS.filter(x => x.environmentScoped === (env !== null))) {
    const name = tableColumn(c.table, c.column)
    for (;;) {
      const rows = (await client.query(`
        SELECT * FROM b2b.${c.table}
         WHERE org_id = $1 ${env ? 'AND environment = $3' : ''} AND ${c.column} IS NOT NULL AND split_part(${c.column}, '.', 2) <> $2
         LIMIT ${BATCH}`, env ? [orgId, target, env] : [orgId, target])).rows
      if (!rows.length) break
      if (dryRun) { counts[name] = (counts[name] ?? 0) + rows.length; break }
      for (const row of rows) {
        const aad = c.aad(row)
        const fresh = encryptField(decryptField(row[c.column], aad), aad)
        if (keyIdOf(fresh) !== target) throw new Error('The active key is not the rotation target')
        const where = c.key.map((k, i) => `${k} = $${i + 2}`).join(' AND ')
        await client.query(`UPDATE b2b.${c.table} SET ${c.column} = $1 WHERE ${where}`, [fresh, ...c.key.map(k => row[k])])
      }
      counts[name] = (counts[name] ?? 0) + rows.length
    }
  }
}

/** Re-encrypt every ciphertext that is not on the active key. */
export async function reencryptAll(opts: { operator: string; dryRun?: boolean; /** Limit to these orgs (tests, staged rollouts) */ orgIds?: string[] }): Promise<{ target: string; reencrypted: Record<string, number>; remaining: KeyUsage }> {
  if (!opts.operator?.trim()) throw new Error('operator is required')
  const target = activeKeyProvider().activeKeyId()
  const run = (await platformPool().query(
    `INSERT INTO b2b.key_rotation_runs (operator, target_key_id, dry_run) VALUES ($1, $2, $3) RETURNING id`, [opts.operator, target, !!opts.dryRun])).rows[0].id
  const counts: Record<string, number> = {}
  await forEachTenant(async (orgId, env) => {
    // Owner connection (column grants do not cover every encrypted column) but tenant-scoped
    await withPlatformTenant(tenantContext(orgId, env ?? 'sandbox'), c => reencryptTenant(c, orgId, env, target, !!opts.dryRun, counts))
  }, opts.orgIds)
  const remaining = await keyUsage({ orgIds: opts.orgIds })
  await platformPool().query(`UPDATE b2b.key_rotation_runs SET finished_at = NOW(), reencrypted = $2, remaining = $3 WHERE id = $1`,
    [run, JSON.stringify(counts), JSON.stringify(remaining)])
  return { target, reencrypted: counts, remaining }
}
