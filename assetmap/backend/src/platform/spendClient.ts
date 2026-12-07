// Typed client for the spend service's internal API (src/spend/internalRoutes.ts).
// Kit-level: imports only the service client.
import { serviceClient } from './serviceClient'

export type NetFlowPeriod = '6m' | '12m' | '24m' | 'all'
export interface NetFlowRow { month: string; type: string; units: string }

/** Whole-rupee sums of the user's classified transactions per month and stored type. */
export async function getNetFlowByMonth(userId: string, period: NetFlowPeriod, opts: { as: string }): Promise<NetFlowRow[]> {
  const r = await serviceClient.call<{ rows: NetFlowRow[] }>(
    'spend', 'GET', `/internal/spend/users/${encodeURIComponent(userId)}/net-flow`, { as: opts.as, query: { period } })
  return r.rows
}
