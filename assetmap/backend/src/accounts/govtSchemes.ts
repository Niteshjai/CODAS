// Government schemes a user already pays for through their bank, found in their Account
// Aggregator transactions: PMJJBY (life cover), PMSBY (accident cover) and Atal Pension Yojana.
// Pure: no database, no logging. Narrations are read here and never returned, logged or sent on.

export type SchemeId = 'PMJJBY' | 'PMSBY' | 'APY'

// TODO(verify with official scheme pages before launch): cover amounts, premiums and the
// 1 June to 31 May cover year below are from the schemes as announced in 2022, not re-checked.
export const SCHEME_FACTS: Record<SchemeId, {
  name: string
  kind: 'LIFE_COVER' | 'ACCIDENT_COVER' | 'PENSION'
  /** Cover paid on a claim; null for the pension */
  coverPaise: number | null
  /** Premiums banks debit for the scheme (full year and pro-rata), in rupees */
  knownPremiums: number[]
  /** Largest single debit we accept as this scheme */
  maxDebit: number
}> = {
  PMJJBY: { name: 'Pradhan Mantri Jeevan Jyoti Bima Yojana', kind: 'LIFE_COVER', coverPaise: 200_000_00, knownPremiums: [436, 342, 228, 114, 330], maxDebit: 1_000 },
  PMSBY: { name: 'Pradhan Mantri Suraksha Bima Yojana', kind: 'ACCIDENT_COVER', coverPaise: 200_000_00, knownPremiums: [20, 12], maxDebit: 100 },
  APY: { name: 'Atal Pension Yojana', kind: 'PENSION', coverPaise: null, knownPremiums: [], maxDebit: 10_000 },
}

export const SCHEME_IDS: SchemeId[] = ['PMJJBY', 'PMSBY', 'APY']

// A narration that names the scheme. Banks write these debits differently
// (TODO(verify with real bank narrations): collect samples per bank before widening these).
const NAMED: Record<SchemeId, RegExp> = {
  PMJJBY: /PMJJBY|PMJJY|JEEVAN\s*JYOTI/i,
  PMSBY: /PMSBY|SURAKSHA\s*BIMA/i,
  APY: /\bAPY\b|ATAL\s*PENSION/i,
}
// A generic insurance narration; only counts with a known premium in the renewal window
const GENERIC_INSURANCE = /JAN\s*SURAKSHA|INSURANCE|\bINS\b|BIMA|PREMIUM|\bPREM\b/i

export interface SchemeTxn {
  id: string
  /** YYYY-MM-DD */
  date: string
  type: string
  /** Rupees, positive */
  amount: number
  narration: string | null
  accountId: string | null
}

export interface DetectedScheme {
  scheme: SchemeId
  /** HIGH: the narration names the scheme. MEDIUM: a known premium in May or June with an insurance narration */
  confidence: 'HIGH' | 'MEDIUM'
  /** ACTIVE: paid for the current period. LAPSED: the yearly cover's period has ended. OVERDUE: a pension contribution is late */
  status: 'ACTIVE' | 'LAPSED' | 'OVERDUE'
  lastPaidOn: string
  lastAmountPaise: number
  firstSeenOn: string
  paymentsSeen: number
  /** Account of the latest payment */
  accountId: string | null
  /** Yearly covers: last day of the period the latest premium paid for (YYYY-MM-DD) */
  coveredUntil: string | null
  /** Pension: how often contributions are debited, when there are enough to tell */
  frequency: 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | null
}

const DAY = 86_400_000
const toTime = (d: string) => Date.parse(`${d}T00:00:00Z`)
const daysBetween = (a: string, b: string) => Math.round((toTime(b) - toTime(a)) / DAY)

/** Which scheme a debit pays for, if any. */
export function matchScheme(t: SchemeTxn): { scheme: SchemeId; confidence: 'HIGH' | 'MEDIUM' } | null {
  if (t.type !== 'DEBIT' || !(t.amount > 0) || !t.narration) return null
  for (const scheme of SCHEME_IDS) {
    if (NAMED[scheme].test(t.narration) && t.amount <= SCHEME_FACTS[scheme].maxDebit) return { scheme, confidence: 'HIGH' }
  }
  // Yearly premiums are auto-debited around the 1 June renewal
  const month = Number(t.date.slice(5, 7))
  if ((month === 5 || month === 6) && GENERIC_INSURANCE.test(t.narration)) {
    for (const scheme of ['PMJJBY', 'PMSBY'] as const) {
      if (SCHEME_FACTS[scheme].knownPremiums.includes(t.amount)) return { scheme, confidence: 'MEDIUM' }
    }
  }
  return null
}

/**
 * The yearly covers run 1 June to 31 May. The renewal debit comes in late May, and a new
 * enrolment pays for cover until the next 31 May; so a premium paid from 1 May on covers until
 * 31 May of the following year, one paid earlier until 31 May of the same year.
 */
export function coveredUntil(paidOn: string): string {
  const year = Number(paidOn.slice(0, 4))
  const month = Number(paidOn.slice(5, 7))
  return `${month >= 5 ? year + 1 : year}-05-31`
}

function pensionFrequency(dates: string[]): DetectedScheme['frequency'] {
  if (dates.length < 2) return null
  const gaps = dates.slice(1).map((d, i) => daysBetween(dates[i], d)).sort((a, b) => a - b)
  const median = gaps[Math.floor(gaps.length / 2)]
  if (median <= 45) return 'MONTHLY'
  if (median <= 110) return 'QUARTERLY'
  return 'HALF_YEARLY'
}
const FREQUENCY_DAYS = { MONTHLY: 31, QUARTERLY: 92, HALF_YEARLY: 183 } as const

/** Schemes found in the transactions, as of `today` (YYYY-MM-DD). Order: PMJJBY, PMSBY, APY. */
export function detectSchemes(txns: SchemeTxn[], today: string): DetectedScheme[] {
  const found = new Map<SchemeId, { t: SchemeTxn; confidence: 'HIGH' | 'MEDIUM' }[]>()
  for (const t of txns) {
    if (t.date > today) continue
    const m = matchScheme(t)
    if (!m) continue
    const list = found.get(m.scheme) ?? []
    list.push({ t, confidence: m.confidence })
    found.set(m.scheme, list)
  }

  const out: DetectedScheme[] = []
  for (const scheme of SCHEME_IDS) {
    const hits = found.get(scheme)
    if (!hits?.length) continue
    hits.sort((a, b) => a.t.date.localeCompare(b.t.date) || a.t.id.localeCompare(b.t.id))
    const last = hits[hits.length - 1].t
    const confidence = hits.some(h => h.confidence === 'HIGH') ? 'HIGH' : 'MEDIUM'
    const base = {
      scheme, confidence,
      lastPaidOn: last.date,
      lastAmountPaise: Math.round(last.amount * 100),
      firstSeenOn: hits[0].t.date,
      paymentsSeen: hits.length,
      accountId: last.accountId,
    } as const

    if (scheme === 'APY') {
      const frequency = pensionFrequency(hits.map(h => h.t.date))
      // One contribution alone: allow a half-year before calling it late
      const allowed = (frequency ? FREQUENCY_DAYS[frequency] : FREQUENCY_DAYS.HALF_YEARLY) + 30
      out.push({ ...base, status: daysBetween(last.date, today) > allowed ? 'OVERDUE' : 'ACTIVE', coveredUntil: null, frequency })
    } else {
      const until = coveredUntil(last.date)
      out.push({ ...base, status: today > until ? 'LAPSED' : 'ACTIVE', coveredUntil: until, frequency: null })
    }
  }
  return out
}

// Who can join Atal Pension Yojana. Checked 2026-12-22 against PFRDA's APY page
// (https://pfrda.org.in/web/pfrda/schemes/atal-pension-yojana-apy): savings account holders aged
// 18 to 40 who are not income-tax payers; since 1 October 2022 anyone who is or has been an
// income-tax payer can't join. TODO(verify with PFRDA): whether a 40-year-old can still join.
export const APY_JOINING_AGE = { min: 18, max: 40 } as const
export const APY_INFO_URL = 'https://pfrda.org.in/web/pfrda/schemes/atal-pension-yojana-apy'

/** HAS_IT: contributions found. CAN_JOIN: none found, a bank is linked and the user is 18 to 40.
 *  OUTSIDE_JOINING_AGE: none found and the user is outside 18 to 40. UNKNOWN: no bank linked, or no
 *  usable age (none on file, or only a year of birth that straddles a limit). */
export type ApyStatus = 'HAS_IT' | 'CAN_JOIN' | 'OUTSIDE_JOINING_AGE' | 'UNKNOWN'

export function assessApy(
  hasApy: boolean, bankLinked: boolean, age: { min: number; max: number } | null,
): ApyStatus {
  if (hasApy) return 'HAS_IT'
  if (!bankLinked || !age) return 'UNKNOWN'
  if (age.min >= APY_JOINING_AGE.min && age.max <= APY_JOINING_AGE.max) return 'CAN_JOIN'
  if (age.max < APY_JOINING_AGE.min || age.min > APY_JOINING_AGE.max) return 'OUTSIDE_JOINING_AGE'
  return 'UNKNOWN'
}
