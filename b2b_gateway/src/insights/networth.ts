import type { DataScope } from '../consent/vocabulary.js'

// Net worth from stored holdings. Pure: the route loads rows (already limited to the consented
// scopes) and passes them here.
//
// Assets: accounts, investments, insurance (surrender / current value as reported), property.
// Liabilities: outstanding amounts of loans and cards. A total is marked partial when a scope it
// needs is not consented (above all liabilities: an assets-only "net worth" overstates), when a
// holding has no value, or when the result relies on self-declared values.

export interface HoldingRow {
  data_scope: string
  asset_type: string
  current_value: string | number | null
  value_source: 'reported' | 'self_declared'
  valued_at: string | null
}

export const STALE_AFTER_DAYS = 90
const round2 = (n: number) => Math.round(n * 100) / 100

export interface NetWorth {
  totals: { assets: number; liabilities: number; netWorth: number; currency: 'INR' }
  byCategory: { category: string; total: number; holdings: number }[]
  byType: { type: string; category: string; total: number; holdings: number }[]
  valueSources: { reported: number; selfDeclared: number }
  completeness: {
    partial: boolean
    reasons: string[]
    holdingsWithoutValue: number
  }
  freshness: { oldestValuationDate: string | null; staleValuations: number }
}

export function computeNetWorth(rows: HoldingRow[], omittedScopes: DataScope[], asOf: string): NetWorth {
  const cat = new Map<string, { total: number; holdings: number }>()
  const typ = new Map<string, { category: string; total: number; holdings: number }>()
  let assets = 0
  let liabilities = 0
  let reported = 0
  let selfDeclared = 0
  let withoutValue = 0
  let stale = 0
  let oldest: string | null = null
  const staleBefore = new Date(Date.parse(asOf) - STALE_AFTER_DAYS * 86_400_000).toISOString().slice(0, 10)

  for (const r of rows) {
    const c = cat.get(r.data_scope) ?? { total: 0, holdings: 0 }
    const t = typ.get(r.asset_type) ?? { category: r.data_scope, total: 0, holdings: 0 }
    c.holdings++; t.holdings++
    if (r.current_value === null) { withoutValue++ } else {
      const v = Number(r.current_value)
      c.total += v; t.total += v
      if (r.data_scope === 'liabilities') liabilities += v; else assets += v
      if (r.data_scope !== 'liabilities') {
        if (r.value_source === 'self_declared') selfDeclared += v; else reported += v
      }
      if (r.valued_at) {
        if (!oldest || r.valued_at < oldest) oldest = r.valued_at
        if (r.valued_at < staleBefore) stale++
      }
    }
    cat.set(r.data_scope, c)
    typ.set(r.asset_type, t)
  }

  const reasons: string[] = []
  if (omittedScopes.includes('liabilities')) reasons.push('LIABILITIES_NOT_CONSENTED')
  const omittedAssets = omittedScopes.filter(s => s !== 'liabilities')
  if (omittedAssets.length) reasons.push('SOME_ASSET_SCOPES_NOT_CONSENTED')
  if (withoutValue) reasons.push('HOLDINGS_WITHOUT_VALUE')
  if (selfDeclared > 0) reasons.push('INCLUDES_SELF_DECLARED_VALUES')
  if (stale) reasons.push('STALE_VALUATIONS')

  return {
    totals: { assets: round2(assets), liabilities: round2(liabilities), netWorth: round2(assets - liabilities), currency: 'INR' },
    byCategory: [...cat].map(([category, v]) => ({ category, total: round2(v.total), holdings: v.holdings })).sort((a, b) => b.total - a.total),
    byType: [...typ].map(([type, v]) => ({ type, category: v.category, total: round2(v.total), holdings: v.holdings })).sort((a, b) => b.total - a.total),
    valueSources: { reported: round2(reported), selfDeclared: round2(selfDeclared) },
    // Self-declared values and stale valuations are flagged but do not by themselves make the total partial
    completeness: { partial: reasons.some(r => ['LIABILITIES_NOT_CONSENTED', 'SOME_ASSET_SCOPES_NOT_CONSENTED', 'HOLDINGS_WITHOUT_VALUE'].includes(r)), reasons, holdingsWithoutValue: withoutValue },
    freshness: { oldestValuationDate: oldest, staleValuations: stale },
  }
}
