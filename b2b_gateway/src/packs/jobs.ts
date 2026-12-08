import { randomBytes } from 'node:crypto'
import type pg from 'pg'
import { b2bConfig } from '../config/b2bConfig.js'
import { tenantPool } from '../db/tenantPool.js'
import { ApiError } from '../http/errors.js'
import { tenantContext, withTenant, type TenantContext } from '../tenancy/context.js'
import { assertOrgCanAccess } from '../tenancy/orgAccess.js'

// Asynchronous pack jobs (assessments, estate reports) on a fair queue in Postgres
// (b2b.job_queue, migration 049).
//
// Why not BullMQ: fairness across tenants needs per-group scheduling, which open-source BullMQ
// does not provide. b2b.claim_next_job() picks the oldest ready job of the organisation served
// least recently, and skips organisations already running their cap of jobs, so one
// organisation's burst cannot starve the others. The job row is written in the same transaction
// as the resource it processes, so a request can never be accepted without its job.
//
// Each job then runs inside its tenant (row-level security). A failure is retried with backoff
// up to max_attempts; a job for a suspended organisation waits until it is reinstated.

export type JobKind = 'assessment' | 'estate_report' | 'webhook_delivery' | 'statement_process' | 'statement_analyse' | 'statement_set_analyse'
/**
 * A processor either completes (returns nothing), or reports a failed attempt that should be
 * retried by returning { retry: code }: unlike throwing, its writes (e.g. an attempt log) commit.
 */
export type JobProcessor = (client: pg.PoolClient, ctx: TenantContext, resourceId: string, log: WorkerLog) => Promise<void | { retry: string }>
export interface WorkerLog { info: (m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void }

const processors = new Map<JobKind, { run: JobProcessor; onGiveUp: (client: pg.PoolClient, resourceId: string, code: string) => Promise<void> }>()
export function registerProcessor(kind: JobKind, run: JobProcessor, onGiveUp: (client: pg.PoolClient, resourceId: string, code: string) => Promise<void>): void {
  processors.set(kind, { run, onGiveUp })
}

/** Tests: swap a processor and get the previous one back. */
export function swapProcessorForTests(kind: JobKind, run: JobProcessor | null): JobProcessor | null {
  const current = processors.get(kind)
  if (current && run) processors.set(kind, { ...current, run })
  return current?.run ?? null
}

/** Enqueue in the caller's tenant transaction. */
export async function enqueueJob(client: pg.PoolClient, ctx: TenantContext, kind: JobKind, resourceId: string, opts: { maxAttempts?: number } = {}): Promise<string> {
  const r = await client.query(
    `INSERT INTO b2b.job_queue (org_id, environment, kind, resource_id, max_attempts) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [ctx.orgId, ctx.environment, kind, resourceId, opts.maxAttempts ?? 3])
  return r.rows[0].id as string
}

const SUSPENDED_RETRY_S = 900
const backoffSeconds = (attempt: number) => Math.min(30 * 2 ** (attempt - 1), 1800)

/** Claim and run one job. Returns false when nothing was ready. */
export async function runNextJob(workerId: string, log: WorkerLog): Promise<boolean> {
  const claimed = (await tenantPool().query(
    `SELECT * FROM b2b.claim_next_job($1, $2)`, [workerId, b2bConfig().jobs.perOrgLimit])).rows[0] as
    { id: string; org_id: string; environment: 'sandbox' | 'production'; kind: JobKind; resource_id: string; attempts: number } | undefined
  if (!claimed) return false
  const ctx = tenantContext(claimed.org_id, claimed.environment)
  const proc = processors.get(claimed.kind)

  const setState = (sql: string, params: unknown[]) => withTenant(ctx, c => c.query(sql, params))
  try {
    await assertOrgCanAccess(ctx)
  } catch (err) {
    if (err instanceof ApiError) {
      // Suspended (or environment disabled): park the job; it resumes after reinstatement
      await setState(`UPDATE b2b.job_queue SET state = 'queued', run_after = NOW() + make_interval(secs => $2), last_error_code = $3, locked_by = NULL WHERE id = $1`,
        [claimed.id, SUSPENDED_RETRY_S, err.code])
      return true
    }
    throw err
  }

  let failure: string | null = null
  try {
    if (!proc) throw new Error(`No processor for ${claimed.kind}`)
    const outcome = await withTenant(ctx, async c => {
      const r = await proc.run(c, ctx, claimed.resource_id, log)
      if (!r?.retry) await c.query(`UPDATE b2b.job_queue SET state = 'done', finished_at = NOW(), locked_by = NULL WHERE id = $1`, [claimed.id])
      return r
    })
    if (outcome?.retry) failure = outcome.retry
  } catch (err) {
    failure = err instanceof ApiError ? err.code : 'PROCESSING_ERROR'
    log.error({ jobId: claimed.id, kind: claimed.kind, code: failure, errorType: (err as Error).name }, 'job failed')
  }
  if (failure) {
    const code = failure
    const max = (await withTenant(ctx, c => c.query(`SELECT max_attempts FROM b2b.job_queue WHERE id = $1`, [claimed.id]))).rows[0]?.max_attempts ?? 3
    if (claimed.attempts >= max) {
      await withTenant(ctx, async c => {
        await c.query(`UPDATE b2b.job_queue SET state = 'failed', finished_at = NOW(), last_error_code = $2, locked_by = NULL WHERE id = $1`, [claimed.id, code])
        if (proc) await proc.onGiveUp(c, claimed.resource_id, code)
      })
    } else {
      await setState(`UPDATE b2b.job_queue SET state = 'queued', run_after = NOW() + make_interval(secs => $2), last_error_code = $3, locked_by = NULL WHERE id = $1`,
        [claimed.id, backoffSeconds(claimed.attempts), code])
    }
  }
  return true
}

/** Runs `concurrency` claim loops in this process until closed. */
export function startPackWorker(log: WorkerLog): { close: () => Promise<void> } {
  const workerId = `gw-${process.pid}-${randomBytes(3).toString('hex')}`
  let stopping = false
  let wake: (() => void) | null = null
  const loop = async () => {
    while (!stopping) {
      let worked = false
      try {
        worked = await runNextJob(workerId, log)
      } catch (err) {
        log.error({ errorType: (err as Error).name }, 'pack worker loop error')
      }
      if (!worked && !stopping) await new Promise<void>(r => { const t = setTimeout(r, 1000); wake = () => { clearTimeout(t); r() } })
    }
  }
  const loops = Array.from({ length: b2bConfig().jobs.concurrency }, () => loop())
  log.info(`pack worker started (${loops.length} slots)`)
  return {
    close: async () => {
      stopping = true
      wake?.()
      await Promise.race([Promise.all(loops), new Promise(r => setTimeout(r, 20_000))])
    },
  }
}
