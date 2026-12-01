import type pg from 'pg'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import type { HoldingLike } from '../packs/format.js'
import type { TxnRow } from './cashflow.js'

// Loads a customer's stored data for analyses. Callers pass only the scopes the consent covers.

export const MAX_ANALYSED_HOLDINGS = 5000

export async function loadHoldings(c: pg.PoolClient, ctx: TenantContext, customerId: string, scopes: string[]): Promise<HoldingLike[]> {
  return (await tenantRows(c, ctx, `
    SELECT id, org_id, environment, data_scope, asset_type, institution_name, masked_ref, holding, nominee_status, current_value,
           value_source, valued_at::text AS valued_at, attributes
      FROM b2b.customer_accounts
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3 AND data_scope = ANY($4::text[])
     ORDER BY data_scope, asset_type, id LIMIT ${MAX_ANALYSED_HOLDINGS}`, [customerId, ctx.orgId, ctx.environment, scopes])) as unknown as HoldingLike[]
}

/** Transactions from `months` months before the latest one (computeCashflow trims precisely). */
export async function loadTransactions(c: pg.PoolClient, ctx: TenantContext, customerId: string, months: number): Promise<TxnRow[]> {
  return (await tenantRows(c, ctx, `
    SELECT booked_on::text AS booked_on, direction, amount, category, counterparty_hash, org_id, environment
      FROM b2b.customer_transactions
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3
       AND booked_on > (SELECT max(booked_on) FROM b2b.customer_transactions WHERE customer_id = $1) - make_interval(months => $4)
     ORDER BY booked_on`, [customerId, ctx.orgId, ctx.environment, months + 1])) as unknown as TxnRow[]
}
