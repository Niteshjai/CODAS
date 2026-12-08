import type pg from 'pg'
import { emitEvent } from '../webhooks/events.js'
import type { TenantContext } from '../tenancy/context.js'

// The statement webhook events (ADR 0014, Phase 4; ADR 0008). Emitted inside the transaction of the change they
// report. Payloads carry ids, a status and the overall integrity level: never a name, number, narration or amount.

export type IntegrityLevelOrNone = 'clear' | 'review_suggested' | 'review_strongly_suggested' | 'not_computed'

export const emitStatementCompleted = (c: pg.PoolClient, ctx: TenantContext, e: { statementId: string; customerId: string; status: 'analysed' | 'failed'; integrityLevel: IntegrityLevelOrNone; failureCode?: string }) =>
  emitEvent(c, ctx, 'statement.analysis_completed', { statementId: e.statementId, customerId: e.customerId, status: e.status, integrityLevel: e.integrityLevel, ...(e.failureCode ? { failureCode: e.failureCode } : {}) })

export const emitStatementSetCompleted = (c: pg.PoolClient, ctx: TenantContext, e: { statementSetId: string; customerId: string; status: 'completed' | 'failed'; integrityLevel: IntegrityLevelOrNone; failureCode?: string }) =>
  emitEvent(c, ctx, 'statement_set.analysis_completed', { statementSetId: e.statementSetId, customerId: e.customerId, status: e.status, integrityLevel: e.integrityLevel, ...(e.failureCode ? { failureCode: e.failureCode } : {}) })
