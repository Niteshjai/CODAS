import { inrText, pct, round2, valueOf, type HoldingLike } from './format.js'

// Wealth pack: consolidated holdings, asset-class allocation, concentration and liquidity flags.
// Decision support for an adviser; thresholds are part of the versioned methodology.

export const WEALTH_METHODOLOGY = {
  id: 'wealth-summary',
  version: '1.0.0',
  singleHoldingShare: 0.25,      // of financial assets
  assetClassShare: 0.6,          // of total assets
  institutionShare: 0.5,         // of financial assets
  minLiquidShare: 0.1,           // of total assets
  maxIlliquidShare: 0.7,
  minMonthsOfExpenses: 6,
} as const

export const ASSET_CLASS: Record<string, string> = {
  savings: 'cash', current: 'cash', term_deposit: 'cash', recurring_deposit: 'cash',
  equity: 'equity', etf: 'equity', mutual_fund: 'mutual_funds',
  bond: 'debt', government_security: 'debt',
  epf: 'retirement', ppf: 'retirement', nps: 'retirement',
  gold: 'gold', sovereign_gold_bond: 'gold',
  reit: 'real_estate_trusts', invit: 'real_estate_trusts',
  land: 'real_estate', residential_property: 'real_estate', commercial_property: 'real_estate',
  aif: 'alternatives', other_investment: 'alternatives',
  life_insurance: 'insurance_savings', health_insurance: 'insurance_savings', general_insurance: 'insurance_savings',
}
const LIQUID = new Set(['cash', 'equity', 'mutual_funds'])
const ILLIQUID = new Set(['real_estate', 'retirement', 'alternatives'])
const NON_FINANCIAL = new Set(['real_estate'])

export function computeWealthSummary(holdings: HoldingLike[], opts: { monthlyOutgoings: number | null; liabilities: number | null }) {
  const assets = holdings.filter(h => h.data_scope !== 'liabilities' && valueOf(h) > 0 && h.attributes.accountStatus !== 'closed')
  const total = assets.reduce((s, h) => s + valueOf(h), 0)
  const byClass = new Map<string, number>()
  for (const h of assets) {
    const c = ASSET_CLASS[h.asset_type] ?? 'alternatives'
    byClass.set(c, (byClass.get(c) ?? 0) + valueOf(h))
  }
  const financial = assets.filter(h => !NON_FINANCIAL.has(ASSET_CLASS[h.asset_type]))
  const financialTotal = financial.reduce((s, h) => s + valueOf(h), 0)
  const share = (v: number, of: number) => (of > 0 ? round2(v / of) : 0)

  const flags: { code: string; detail: string }[] = []
  const M = WEALTH_METHODOLOGY
  const biggest = [...financial].sort((a, b) => valueOf(b) - valueOf(a))[0]
  if (biggest && share(valueOf(biggest), financialTotal) > M.singleHoldingShare && financial.length > 1) {
    flags.push({ code: 'CONCENTRATION_SINGLE_HOLDING', detail: `One ${biggest.asset_type.replace(/_/g, ' ')} holding is ${pct(valueOf(biggest) / financialTotal)} of financial assets.` })
  }
  const topClass = [...byClass].sort((a, b) => b[1] - a[1])[0]
  if (topClass && share(topClass[1], total) > M.assetClassShare) {
    flags.push({ code: 'CONCENTRATION_ASSET_CLASS', detail: `${topClass[0].replace(/_/g, ' ')} is ${pct(topClass[1] / total)} of total assets.` })
  }
  const byInstitution = new Map<string, number>()
  for (const h of financial) {
    if (!h.institution_name || h.value_source === 'self_declared') continue
    byInstitution.set(h.institution_name, (byInstitution.get(h.institution_name) ?? 0) + valueOf(h))
  }
  const topInstitution = [...byInstitution].sort((a, b) => b[1] - a[1])[0]
  if (topInstitution && byInstitution.size > 1 && share(topInstitution[1], financialTotal) > M.institutionShare) {
    flags.push({ code: 'CONCENTRATION_INSTITUTION', detail: `One institution holds ${pct(topInstitution[1] / financialTotal)} of financial assets.` })
  }
  const liquid = [...byClass].filter(([c]) => LIQUID.has(c)).reduce((s, [, v]) => s + v, 0)
  const illiquid = [...byClass].filter(([c]) => ILLIQUID.has(c)).reduce((s, [, v]) => s + v, 0)
  if (total > 0 && liquid / total < M.minLiquidShare) flags.push({ code: 'LOW_LIQUIDITY', detail: `Liquid assets are ${pct(liquid / total)} of total assets.` })
  if (total > 0 && illiquid / total > M.maxIlliquidShare) flags.push({ code: 'ILLIQUID_HEAVY', detail: `Illiquid assets are ${pct(illiquid / total)} of total assets.` })
  const monthsCovered = opts.monthlyOutgoings && opts.monthlyOutgoings > 0 ? round2(liquid / opts.monthlyOutgoings) : null
  if (monthsCovered !== null && monthsCovered < M.minMonthsOfExpenses) {
    flags.push({ code: 'EMERGENCY_BUFFER_BELOW_6_MONTHS', detail: `Liquid assets cover about ${Math.round(monthsCovered)} months of outgoings.` })
  }
  const noNominee = assets.filter(h => h.nominee_status !== 'registered')
  if (noNominee.length) flags.push({ code: 'NOMINEE_GAPS', detail: `${noNominee.length} holdings worth ${inrText(noNominee.reduce((s, h) => s + valueOf(h), 0))} have no registered nominee.` })

  return {
    methodology: { id: M.id, version: M.version },
    totals: { assets: round2(total), financialAssets: round2(financialTotal), liabilities: opts.liabilities === null ? null : round2(opts.liabilities), currency: 'INR' as const },
    allocation: [...byClass].map(([assetClass, value]) => ({ assetClass, value: round2(value), share: share(value, total) })).sort((a, b) => b.value - a.value),
    largestHoldings: [...assets].sort((a, b) => valueOf(b) - valueOf(a)).slice(0, 5).map(h => ({
      holdingId: h.id, type: h.asset_type, assetClass: ASSET_CLASS[h.asset_type] ?? 'alternatives', institution: h.institution_name, value: valueOf(h), share: share(valueOf(h), total),
    })),
    liquidity: { liquidAssets: round2(liquid), illiquidAssets: round2(illiquid), monthsOfOutgoingsCovered: monthsCovered },
    flags,
  }
}
