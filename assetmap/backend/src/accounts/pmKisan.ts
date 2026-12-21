// PM-KISAN: whether a user already receives it (credits in their AA transactions), used to and
// stopped, or may qualify (agricultural land in their records and no credit in the last year).
// Pure: no database, no logging. Narrations are read here and never returned, logged or sent on.
// We only ever say "may qualify": the scheme decides, using rules we can't see in the user's data.

// TODO(verify with the official PM-KISAN pages before launch): amounts and instalment pattern are
// from the scheme as announced (₹6,000 a year in three ₹2,000 instalments), not re-checked.
export const KISAN_FACTS = {
  name: 'Pradhan Mantri Kisan Samman Nidhi',
  yearlyPaise: 6_000_00,
  instalmentPaise: 2_000_00,
  /** Largest single credit we accept as PM-KISAN (a few instalments paid together) */
  maxCredit: 6_000,
  /** Credits this recent count as "receiving" */
  windowDays: 365,
} as const

// TODO(verify with real bank narrations): DBT credits are worded differently by each bank.
const KISAN_CREDIT = /PM[\s\-_.]*KISAN|KISAN\s*SAMMAN/i
/** Cheap SQL prefilter for KISAN_CREDIT (case-insensitive substring) */
export const KISAN_SQL_HINT = 'KISAN'

export interface KisanTxn {
  id: string
  /** YYYY-MM-DD */
  date: string
  type: string
  /** Rupees, positive */
  amount: number
  narration: string | null
  accountId: string | null
}

export function isKisanCredit(t: KisanTxn): boolean {
  return t.type === 'CREDIT' && t.amount > 0 && t.amount <= KISAN_FACTS.maxCredit && !!t.narration && KISAN_CREDIT.test(t.narration)
}

/** A parcel of farm land, from a land record or a manually added asset. */
export interface FarmParcel {
  areaValue: number | null
  areaUnit: string | null
  district: string | null
  state: string | null
  /** land_records.ownership_type, or 'joint' / 'unknown' from a manual asset's title status */
  ownership: string | null
}

// Hectares per unit. A guntha is 1/40 acre.
const HECTARES_PER: Record<string, number> = {
  acre: 0.40468564, acres: 0.40468564,
  hectare: 1, hectares: 1, ha: 1,
  guntha: 0.01011714, gunthas: 0.01011714,
  sqft: 0.0000092903, sq_ft: 0.0000092903,
  sqm: 0.0001, sq_m: 0.0001,
}

/** Total area in hectares (2 decimals), or null when any parcel's area or unit is unknown. */
export function totalHectares(parcels: FarmParcel[]): number | null {
  let total = 0
  for (const p of parcels) {
    const per = p.areaUnit ? HECTARES_PER[p.areaUnit.trim().toLowerCase()] : undefined
    if (p.areaValue == null || !(p.areaValue > 0) || per == null) return null
    total += p.areaValue * per
  }
  return Math.round(total * 100) / 100
}

export type KisanStatus = 'RECEIVING' | 'STOPPED' | 'MAY_QUALIFY' | 'NO_FARM_LAND'

export interface KisanAssessment {
  status: KisanStatus
  land: {
    parcels: number
    hectares: number | null
    /** Up to three distinct "district, state" places */
    places: string[]
    /** SELF: every parcel is recorded as the user's own. SHARED: some are joint or inherited */
    ownership: 'SELF' | 'SHARED' | 'UNKNOWN'
  } | null
  lastCredit: { on: string; amountPaise: number; accountId: string | null } | null
  /** PM-KISAN credits in the last windowDays */
  creditsInWindow: number
  receivedInWindowPaise: number
}

const DAY = 86_400_000
const toTime = (d: string) => Date.parse(`${d}T00:00:00Z`)

export function assessKisan(txns: KisanTxn[], parcels: FarmParcel[], today: string): KisanAssessment {
  const credits = txns.filter(t => isKisanCredit(t) && t.date <= today).sort((a, b) => a.date.localeCompare(b.date))
  const since = toTime(today) - KISAN_FACTS.windowDays * DAY
  const recent = credits.filter(t => toTime(t.date) > since)
  const last = credits.at(-1)

  const places = [...new Set(parcels
    .map(p => [p.district, p.state].filter(x => x && x.trim()).join(', '))
    .filter(Boolean))].slice(0, 3)
  const owners = parcels.map(p => (p.ownership ?? 'unknown').toLowerCase())
  const land = parcels.length ? {
    parcels: parcels.length,
    hectares: totalHectares(parcels),
    places,
    ownership: owners.every(o => o === 'self') ? 'SELF' as const
      : owners.some(o => o === 'joint' || o === 'inherited') ? 'SHARED' as const
      : 'UNKNOWN' as const,
  } : null

  const status: KisanStatus = recent.length ? 'RECEIVING' : credits.length ? 'STOPPED' : land ? 'MAY_QUALIFY' : 'NO_FARM_LAND'
  return {
    status,
    land,
    lastCredit: last ? { on: last.date, amountPaise: Math.round(last.amount * 100), accountId: last.accountId } : null,
    creditsInWindow: recent.length,
    receivedInWindowPaise: Math.round(recent.reduce((s, t) => s + t.amount, 0) * 100),
  }
}
