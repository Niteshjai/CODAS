import { UnrecoverableError, type Job } from 'bullmq'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { tenantContext, withTenant, TenantIsolationError, type TenantContext, type Environment } from './context.js'
import { assertOrgCanAccess } from './orgAccess.js'

// Queue jobs carry their tenant explicitly, and processors only ever run inside that tenant:
//
//   queue.add('assess', tenantJob(ctx, { customerId }))
//   new Worker('assessments', tenantProcessor(async (payload, ctx, client) => { ... }))
//
// The processor gets a client already scoped to the job's tenant (row-level security), so it
// cannot read another org's data even if the payload names another org's records. A job with a
// missing or malformed tenant, or for an org that is suspended (or cannot use that environment),
// fails permanently instead of retrying. Job data must never contain personal identifiers.

export interface TenantJobData<P> {
  tenant: { orgId: string; environment: Environment }
  payload: P
}

export function tenantJob<P>(ctx: TenantContext, payload: P): TenantJobData<P> {
  return { tenant: { orgId: ctx.orgId, environment: ctx.environment }, payload }
}

export function tenantProcessor<P, R>(
  fn: (payload: P, ctx: TenantContext, client: pg.PoolClient, job: Job<TenantJobData<P>>) => Promise<R>
): (job: Job<TenantJobData<P>>) => Promise<R> {
  return async (job) => {
    let ctx: TenantContext
    try {
      const t = job.data?.tenant
      if (!t) throw new TenantIsolationError('Job has no tenant')
      ctx = tenantContext(t.orgId, t.environment)
    } catch (err) {
      throw new UnrecoverableError(`TENANT_INVALID: ${(err as Error).message}`)
    }
    try {
      await assertOrgCanAccess(ctx)
    } catch (err) {
      if (err instanceof ApiError) throw new UnrecoverableError(err.code)
      throw err
    }
    return withTenant(ctx, client => fn(job.data.payload, ctx, client, job))
  }
}
