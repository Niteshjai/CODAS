import { Queue, Worker, UnrecoverableError, type Job } from 'bullmq'
import type pg from 'pg'
import { redis } from '../db/redis.js'
import { withRedisDeadline } from '../db/redisSafe.js'
import { platformPool } from '../db/tenantPool.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantContext, tenantRows, withTenant, ENVIRONMENTS, type TenantContext } from '../tenancy/context.js'
import { tenantJob, type TenantJobData } from '../tenancy/tenantJobs.js'
import { ASSET_TYPES, DATA_SCOPES, type DataScope, type HoldingScope } from './vocabulary.js'
import { DELETION_REQUEST_SQL } from '../privacy/retention.js'
import { deleteStatements } from '../statements/store.js'

// Deleting customer data when consent ends (migration 047).
//
// Revocation (consents.ts) and expiry (sweep below) insert a data_deletion_requests row in the
// same transaction that ends the consent. Processing a request deletes every data scope the
// customer no longer has ANY valid consent for, and records what was deleted. Recomputing from
// the current consents (instead of deleting "the revoked consent's scopes") makes processing
// idempotent and correct when several consents overlap.
//
// Delivery: the request is queued on BullMQ after the commit. If Redis is down the row stays
// 'queued' and the periodic sweep re-queues it, so a deletion is never lost.
//
// Deletion runs for suspended orgs too (obligations to the customer continue), so the worker does
// not use tenantProcessor's org-status check, only its tenant scoping.
//
// TODO(Phase 8): per-org retention policy (delete vs anonymise, grace period) and deletion
// certificates. Today the policy is: delete.

const HOLDING_SCOPES = Object.keys(ASSET_TYPES) as HoldingScope[]

export interface DeletionResult {
  requestId: string
  deletedScopes: DataScope[]
  counts: { accounts: number; transactions: number; assessments: number; estateReports: number; anonymised: number; statements: number; statementSets?: number }
}

/** The org's anonymised pool: a customer row that no API call can reach (status anonymised_pool). */
async function anonymisedPool(client: pg.PoolClient, ctx: TenantContext): Promise<string> {
  const find = () => client.query(`SELECT id FROM b2b.end_customers WHERE org_id = $1 AND environment = $2 AND status = 'anonymised_pool'`, [ctx.orgId, ctx.environment])
  const existing = (await find()).rows[0]
  if (existing) return existing.id as string
  await client.query(`INSERT INTO b2b.end_customers (org_id, environment, status) VALUES ($1, $2, 'anonymised_pool') ON CONFLICT DO NOTHING`, [ctx.orgId, ctx.environment])
  return (await find()).rows[0].id as string
}

/** Process one deletion request inside its tenant. Returns null if it was already completed or does not exist. */
export async function processDeletionRequest(client: pg.PoolClient, ctx: TenantContext, requestId: string): Promise<DeletionResult | null> {
  const req = (await tenantRows(client, ctx,
    `SELECT * FROM b2b.data_deletion_requests WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`,
    [requestId, ctx.orgId, ctx.environment]))[0]
  if (!req || req.status === 'completed') return null
  // Within the retention grace period: not yet (the sweep dispatches it when due)
  if ((await client.query(`SELECT $1::timestamptz > NOW() AS early`, [req.not_before])).rows[0].early) return null
  const customerId = req.customer_id as string
  const anonymise = req.action === 'anonymise'

  // Races only ever delete more, never keep data without consent: a consent recorded concurrently
  // is not seen (its data is pushed again later), and a consent revoked concurrently gets its own
  // deletion request, processed after this one
  const covered = new Set((await tenantRows(client, ctx, `
    SELECT data_scopes, org_id, environment FROM b2b.consent_records
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3 AND revoked_at IS NULL AND expires_at > NOW()`,
    [customerId, ctx.orgId, ctx.environment])).flatMap(r => r.data_scopes as string[]))
  const toDelete = DATA_SCOPES.filter(s => !covered.has(s))
  const holdingScopes = HOLDING_SCOPES.filter(s => toDelete.includes(s))

  let transactions = 0
  let anonymised = 0
  if (anonymise && holdingScopes.length) {
    // Detach the holdings (and their transactions) into the org's anonymised pool, stripped of
    // every reference that could link them back to the customer or the account
    const pool = await anonymisedPool(client, ctx)
    const t = await client.query(`
      UPDATE b2b.customer_transactions t SET customer_id = $3, counterparty_hash = NULL, fingerprint = encode(sha256(gen_random_uuid()::text::bytea), 'hex')
        FROM b2b.customer_accounts a WHERE t.account_id = a.id AND a.customer_id = $1 AND a.data_scope = ANY($2::text[])`, [customerId, holdingScopes, pool])
    const a = await client.query(`
      UPDATE b2b.customer_accounts SET customer_id = $3, institution_name = NULL, masked_ref = NULL, attributes = '{}'::jsonb, last_batch_id = NULL,
             nominee_status = 'unknown', holding = 'unknown', account_ref_hash = encode(sha256(gen_random_uuid()::text::bytea), 'hex')
       WHERE customer_id = $1 AND data_scope = ANY($2::text[])`, [customerId, holdingScopes, pool])
    anonymised = (a.rowCount ?? 0) + (t.rowCount ?? 0)
  }
  // Transactions of accounts being deleted go with them, even if transactions are still consented
  if (holdingScopes.length && !anonymise) {
    const r = await client.query(`
      DELETE FROM b2b.customer_transactions t USING b2b.customer_accounts a
       WHERE t.account_id = a.id AND a.customer_id = $1 AND a.data_scope = ANY($2::text[])`, [customerId, holdingScopes])
    transactions += r.rowCount ?? 0
  }
  if (toDelete.includes('transactions')) {
    const r = await client.query(`DELETE FROM b2b.customer_transactions WHERE customer_id = $1`, [customerId])
    transactions += r.rowCount ?? 0
  }
  const accounts = holdingScopes.length && !anonymise
    ? (await client.query(`DELETE FROM b2b.customer_accounts WHERE customer_id = $1 AND data_scope = ANY($2::text[])`, [customerId, holdingScopes])).rowCount ?? 0
    : 0

  // Results computed under a consent that is no longer valid are withdrawn with the data
  const withdrawSql = (table: string) => `
    UPDATE ${table} SET status = 'withdrawn', result_enc = NULL
     WHERE customer_id = $1 AND status IN ('queued', 'running', 'completed')
       AND consent_id NOT IN (SELECT id FROM b2b.consent_records WHERE customer_id = $1 AND revoked_at IS NULL AND expires_at > NOW())`
  const assessments = (await client.query(withdrawSql('b2b.assessments'), [customerId])).rowCount ?? 0
  const estateReports = (await client.query(withdrawSql('b2b.estate_reports'), [customerId])).rowCount ?? 0

  // Uploaded bank statements (files, extracts, rows) go when no consent covers the statements scope any more
  const statementDeletion = toDelete.includes('statements') ? await deleteStatements(client, ctx, { customerId }, 'consent_revoked') : null
  const statements = statementDeletion?.statements ?? 0
  const statementSets = statementDeletion?.sets ?? 0

  const counts = { accounts, transactions, assessments, estateReports, anonymised, statements, statementSets }
  await client.query(`
    UPDATE b2b.data_deletion_requests
       SET status = 'completed', completed_at = NOW(), attempts = attempts + 1, deleted_scopes = $2, deleted_counts = $3
     WHERE id = $1`, [requestId, toDelete, JSON.stringify(counts)])
  await appendAuditEvent(client, ctx.orgId, {
    action: 'data.deleted', actorType: 'system', actorId: 'consent-deletion', environment: ctx.environment,
    resourceType: 'end_customer', resourceId: customerId, consentId: (req.consent_id as string | null) ?? null,
    metadata: { deletionRequestId: requestId, trigger: req.trigger, action: req.action, scopes: toDelete, accounts, transactions, assessments, estateReports, anonymised, statements, statementSets },
  })
  return { requestId, deletedScopes: toDelete, counts }
}

/** Mark consents that have expired, and create their deletion requests. Returns the request ids. */
export async function processExpiredConsents(client: pg.PoolClient, ctx: TenantContext): Promise<string[]> {
  const expired = await tenantRows(client, ctx, `
    UPDATE b2b.consent_records SET expiry_processed_at = NOW()
     WHERE org_id = $1 AND environment = $2 AND revoked_at IS NULL AND expiry_processed_at IS NULL AND expires_at <= NOW()
    RETURNING id, customer_id, org_id, environment`, [ctx.orgId, ctx.environment])
  const ids: string[] = []
  for (const c of expired) {
    const r = await tenantRows(client, ctx, DELETION_REQUEST_SQL('consent_expired'), [ctx.orgId, ctx.environment, c.customer_id, c.id])
    ids.push(r[0].id as string)
    await appendAuditEvent(client, ctx.orgId, {
      action: 'consent.expired', actorType: 'system', actorId: 'consent-expiry-sweep', environment: ctx.environment,
      resourceType: 'end_customer', resourceId: c.customer_id as string, consentId: c.id as string,
      metadata: { deletionRequestId: r[0].id },
    })
  }
  return ids
}

// ---- queue ---------------------------------------------------------------------------------

export const DELETION_QUEUE = 'b2b-data-deletion'
const STALE_QUEUED_MS = 2 * 60_000
type DeletionJob = TenantJobData<{ requestId: string }>

let queue: Queue | null = null
function deletionQueue(): Queue {
  queue ??= new Queue(DELETION_QUEUE, {
    connection: redis,
    defaultJobOptions: {
      attempts: 8, backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { age: 24 * 3600, count: 1000 }, removeOnFail: { age: 30 * 24 * 3600 },
    },
  })
  return queue
}

/** Closes the lazily created deletion queue if this process created one (the worker also closes it). */
export async function closeDeletionQueue(): Promise<void> {
  const q = queue
  queue = null
  await q?.close()
}

export type DeletionDispatcher = (ctx: TenantContext, requestId: string) => Promise<void>

const queueDispatcher: DeletionDispatcher = async (ctx, requestId) => {
  // jobId de-duplicates a request queued twice (by the API and by a sweep)
  await withRedisDeadline(() => deletionQueue().add('delete', tenantJob(ctx, { requestId }), { jobId: requestId }), 2000)
}
let dispatcher: DeletionDispatcher = queueDispatcher

/** Tests replace the queue with an in-process dispatcher. */
export function setDeletionDispatcher(d: DeletionDispatcher | null): void { dispatcher = d ?? queueDispatcher }

/** Hand a committed deletion request to the worker. Never throws: the sweep retries what could not be queued. */
export async function dispatchDeletion(ctx: TenantContext, requestId: string, log?: { warn: (o: object, m: string) => void }): Promise<void> {
  try {
    await dispatcher(ctx, requestId)
  } catch (err) {
    log?.warn({ err: (err as Error).message }, 'deletion request not queued; the sweep will retry it')
  }
}

/**
 * For every org and environment: turn newly expired consents into deletion requests, and
 * (re)dispatch requests still queued after a few minutes (Redis was down, or a job was lost).
 */
export async function sweepConsentDeletions(): Promise<{ expired: number; dispatched: number }> {
  const orgs = (await platformPool().query(`SELECT id FROM b2b.organizations ORDER BY id`)).rows.map(r => r.id as string)
  let expired = 0
  let dispatched = 0
  for (const orgId of orgs) {
    for (const environment of ENVIRONMENTS) {
      const ctx = tenantContext(orgId, environment)
      const { fresh, stale } = await withTenant(ctx, async client => {
        const fresh = await processExpiredConsents(client, ctx)
        const stale = (await tenantRows(client, ctx, `
          SELECT id, org_id, environment FROM b2b.data_deletion_requests
           WHERE org_id = $1 AND environment = $2 AND status = 'queued' AND not_before <= NOW()
             AND GREATEST(requested_at, not_before) < NOW() - make_interval(secs => $3)
           ORDER BY requested_at LIMIT 500`, [orgId, environment, STALE_QUEUED_MS / 1000])).map(r => r.id as string)
        return { fresh, stale }
      })
      expired += fresh.length
      for (const id of [...fresh, ...stale]) { await dispatchDeletion(ctx, id); dispatched++ }
    }
  }
  return { expired, dispatched }
}

/** Starts the deletion worker and a sweep every 15 minutes (gateway process). */
export async function startDeletionWorker(log: { info: (m: string) => void; error: (o: object, m: string) => void }): Promise<{ close: () => Promise<void> }> {
  await deletionQueue().upsertJobScheduler('consent-deletion-sweep', { every: 15 * 60_000 }, { name: 'sweep', data: {} })
  const worker = new Worker(DELETION_QUEUE, async (job: Job) => {
    if (job.name === 'sweep') {
      const { sweepKeyExpiry } = await import('../webhooks/keyExpiry.js')
      const { sweepRetention } = await import('../privacy/retention.js')
      return { ...await sweepConsentDeletions(), keyExpiryNotices: await sweepKeyExpiry(), retention: await sweepRetention() }
    }
    const data = job.data as DeletionJob
    let ctx: TenantContext
    try {
      ctx = tenantContext(data.tenant.orgId, data.tenant.environment)
    } catch (err) {
      throw new UnrecoverableError(`TENANT_INVALID: ${(err as Error).message}`)
    }
    return withTenant(ctx, client => processDeletionRequest(client, ctx, data.payload.requestId))
  }, { connection: redis, concurrency: 2 })
  worker.on('failed', (job, err) => log.error({ jobId: job?.id, err: err.message }, 'deletion job failed'))
  log.info('consent deletion worker started')
  return {
    close: async () => {
      await worker.close()
      await queue?.close()
    },
  }
}
