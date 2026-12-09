import { findRecurringGroups, groupByCounterparty, median, monthIndex, monthOf } from '../../insights/recurrence.js'
import { STATEMENT_ANALYSIS_METHODOLOGY as M } from './methodology.js'

// The statement analysis (ADR 0014, Phase 2): a pure function from classified rows to measurements.
// No I/O, no clock, no narration: it never sees one (rows carry a category, flags and a keyed
// counterparty hash). The job in ../analyse.ts loads the rows and stores the result encrypted.
//
// Every number comes with what it rests on: transaction ids as evidence, and an assumptions list that
// says which income counted, which obligations were included, which months were used and what was
// excluded. Where something cannot be measured the value is null and a reason says why; nothing is
// guessed. There is no approve / reject outcome anywhere in the result.

// ---- input ------------------------------------------------------------------------------------

export interface AnalysisRow {
  id: string
  /** YYYY-MM-DD */
  date: string
  debitPaise: number | null
  creditPaise: number | null
  balancePaise: number | null
  mode: string
  pageNo: number
  rowNo: number
  category: string | null
  subcategory: string | null
  categoryGroup: string | null
  /** 0 to 100 */
  confidence: number | null
  classifiedBy: 'rules' | 'global_map' | 'ai' | 'fallback' | 'reviewer' | null
  needsReview: boolean
  flags: string[]
  counterpartyHash: string | null
}

export interface AnalysisSettings {
  largeTxnThresholdPaise: number | null
  lowBalanceThresholdPaise: number | null
  countPossibleOwnTransfersAsIncome: boolean
}

export interface AnalysisInput {
  rows: AnalysisRow[]
  periodStart: string | null
  periodEnd: string | null
  openingBalancePaise: number | null
  closingBalancePaise: number | null
  /** The order the statement lists its rows in: decides which row of a day is the last one */
  order: 'oldest_first' | 'newest_first'
  parseConfidence: number | null
  settings: AnalysisSettings
}

// ---- output -----------------------------------------------------------------------------------

export interface Evidence { transactionIds: string[]; truncated: boolean }
export interface Assumption { code: string; text: string }
export type IncomeKind = 'salary' | 'business' | 'rent_received' | 'interest' | 'dividend' | 'refund' | 'other_income' | 'possible_own_transfer'
export type ObligationType = 'emi' | 'credit_card' | 'rent' | 'insurance' | 'sip'

export interface MonthSummary {
  month: string
  partial: boolean
  coveredDays: number
  daysInMonth: number
  transactions: number
  creditsPaise: number
  debitsPaise: number
  ownTransferCreditsPaise: number
  ownTransferDebitsPaise: number
  verifiedIncomePaise: number
  closingBalancePaise: number | null
}

export interface SalarySource {
  /** Shortened keyed hash of the payer token (not reversible to a name) */
  payerRef: string
  monthsWithCredit: number
  medianMonthlyPaise: number
  amountCv: number | null
  dayOfMonthSd: number | null
  longestConsecutiveMonths: number
  confidence: number
  confidenceBand: 'high' | 'medium' | 'low'
  components: { amountRegularity: number; dayRegularity: number; consecutiveShare: number; coverageShare: number }
  countedAsVerified: boolean
  notCountedReason: string | null
  evidence: Evidence
}

export interface ObligationItem {
  type: ObligationType
  counterpartyRef: string | null
  frequency: 'monthly' | 'quarterly'
  estimatedMonthlyPaise: number
  typicalAmountPaise: number
  monthsPresent: number
  occurrences: number
  lastSeen: string
  active: boolean
  confidence: number
  components: { categoryConfidence: number; recurrenceShare: number; amountStability: number }
  aiLabelled: boolean
  countedInFoir: boolean
  notCountedReason: string | null
  evidence: Evidence
}

export interface CountAmount { count: number; totalPaise: number; evidence: Evidence }
export interface TxnRef { transactionId: string; date: string; amountPaise: number; direction: 'credit' | 'debit'; category: string | null }

export interface StatementAnalysis {
  methodology: { id: string; version: string }
  period: { start: string | null; end: string | null }
  months: MonthSummary[]
  monthsUsed: { included: string[]; partial: string[]; includedAreFullMonths: boolean }
  averages: {
    monthlyCreditsPaise: number | null
    monthlyDebitsPaise: number | null
    monthlyCreditsExcludingOwnTransfersPaise: number | null
    monthlyDebitsExcludingOwnTransfersPaise: number | null
    averageMonthEndBalancePaise: number | null
  }
  salary: {
    detected: boolean
    verifiedMonthlyPaise: number | null
    confidence: number | null
    sources: SalarySource[]
    method: string
  }
  income: {
    verifiedMonthlyPaise: number | null
    byKindMonthlyPaise: Record<IncomeKind, number>
    /** Credits labelled by AI or below the acceptance threshold: NEVER counted as verified income until a reviewer confirms them */
    unverifiedCandidates: { count: number; totalPaise: number; monthlyAveragePaise: number; reason: string; evidence: Evidence }
    possibleOwnTransfers: { count: number; totalPaise: number; countedAsIncome: boolean; evidence: Evidence }
  }
  obligations: {
    items: ObligationItem[]
    totalMonthlyPaise: number
    byTypeMonthlyPaise: Record<ObligationType, number>
    notCounted: number
  }
  foir: {
    value: number | null
    obligationsMonthlyPaise: number
    verifiedIncomeMonthlyPaise: number | null
    surplusMonthlyPaise: number | null
    reason: string | null
  }
  balance: {
    available: boolean
    reason: string | null
    method: string
    lowBalanceThresholdPaise: number
    minimum: { balancePaise: number; date: string; transactionId: string | null } | null
    daysAssessed: number
    daysBelowThreshold: number
    weekly: { week: string; days: number; averageBalancePaise: number }[]
    monthEnd: { month: string; balancePaise: number }[]
    monthEndTrend: { label: 'rising' | 'falling' | 'stable' | 'insufficient_data'; changePerMonthPaise: number | null; points: number }
  }
  bounces: {
    chequeBounces: CountAmount
    mandateBounces: CountAmount
    emiBounces: CountAmount
    returnCharges: CountAmount
    minimumBalanceCharges: CountAmount
    penaltyCharges: CountAmount
    interestCredits: CountAmount
    chequeEntries: { count: number }
  }
  cash: {
    deposits: CountAmount
    withdrawals: CountAmount
    depositShareOfCredits: number | null
    withdrawalShareOfDebits: number | null
  }
  largeTransactions: { thresholdPaise: number; thresholdSource: 'organisation_setting' | 'methodology_default'; count: number; items: TxnRef[]; truncated: boolean }
  unusualTransactions: { rule: string; count: number; items: (TxnRef & { robustZ: number | null; multipleOfMedian: number })[]; truncated: boolean }
  categories: { category: string; direction: 'credit' | 'debit'; count: number; totalPaise: number }[]
  assumptions: Assumption[]
  completeness: Completeness
}

/** No personal data: counts, shares and month labels. Also stored in its own (queryable) column. */
export interface Completeness {
  monthsCovered: number
  fullMonths: number
  partialMonths: string[]
  rows: number
  unclassifiedShare: number
  needsReviewShare: number
  aiLabelledShare: number
  aiLabelledRows: number
  balanceRowsShare: number
  parseConfidence: number | null
}

// ---- small helpers ----------------------------------------------------------------------------

const DAY = 86_400_000
const dayNo = (iso: string) => Math.floor(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / DAY)
const isoOf = (n: number) => new Date(n * DAY).toISOString().slice(0, 10)
const daysInMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()
const label = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`
const r3 = (n: number) => Math.round(n * 1000) / 1000
const r4 = (n: number) => Math.round(n * 10000) / 10000
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length) }
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const rupees = (paise: number) => `Rs ${(Math.round(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`

function isoWeek(day: number): string {
  // ISO 8601: the week belongs to the year of its Thursday
  const d = new Date(day * DAY)
  const dow = (d.getUTCDay() + 6) % 7
  const thursday = new Date(d.getTime() + (3 - dow) * DAY)
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1)
  const week = Math.floor((thursday.getTime() - yearStart) / DAY / 7) + 1
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

const evidence = (ids: string[]): Evidence => ({ transactionIds: ids.slice(0, M.evidenceCap), truncated: ids.length > M.evidenceCap })
const emptyCount = (): CountAmount => ({ count: 0, totalPaise: 0, evidence: evidence([]) })

// ---- the engine -------------------------------------------------------------------------------

interface Row extends AnalysisRow {
  dir: 'credit' | 'debit'
  amount: number
  month: string
  monthIdx: number
  aiLabelled: boolean
  /** 'certain': the narration says it is the holder's own account; 'possible': a matching round trip */
  own: 'certain' | 'possible' | null
  income: IncomeKind | 'unverified_candidate' | null
  obligation: ObligationType | null
}

const SALARY_CATEGORIES = new Set(['SALARY'])
const hasFlag = (r: AnalysisRow, f: string) => r.flags.includes(f)

function classifyIncome(r: Row, countPossible: boolean): Row['income'] {
  if (r.dir !== 'credit' || r.own === 'certain') return null
  if (r.own === 'possible') return countPossible ? 'possible_own_transfer' : null
  const cat = r.category ?? ''
  const group = r.categoryGroup
  // AI-labelled, or not settled by the rules/map (below the acceptance threshold): a candidate, never verified
  if ((r.aiLabelled || r.needsReview) && (group === 'revenue') && cat !== 'OTHER_INCOME' && cat !== 'REFUNDS') return 'unverified_candidate'
  if (r.aiLabelled && group === 'transfer') return 'unverified_candidate'
  if (r.needsReview) return null
  if (SALARY_CATEGORIES.has(cat)) return 'salary'
  if (cat === 'BUSINESS_INCOME') return 'business'
  if (cat === 'REFUNDS') return 'refund'
  if (cat === 'INVESTMENT_RETURN') {
    if (r.subcategory === 'Dividend') return 'dividend'
    if (r.subcategory === 'Rent received') return 'rent_received'
    return 'interest'
  }
  if (hasFlag(r, 'interest_credit')) return 'interest'
  if (hasFlag(r, 'rent_hint') && cat !== 'REFUNDS') return 'rent_received'
  if (cat === 'OTHER_INCOME') return 'other_income'
  return null
}

function classifyObligation(r: Row): ObligationType | null {
  if (r.dir !== 'debit' || r.own === 'certain' || r.needsReview) return null
  const cat = r.category ?? ''
  if (cat === 'EMI') return 'emi'
  if (cat === 'INSURANCE') return 'insurance'
  if (cat === 'RENT') return 'rent'
  if (cat === 'INVESTMENTS' && (hasFlag(r, 'sip_hint') || (r.mode === 'NACH' && r.subcategory === 'Mutual funds'))) return 'sip'
  if (cat === 'TRANSFERS' && r.subcategory === 'Credit card bill') return 'credit_card'
  if (hasFlag(r, 'rent_hint') && (cat === 'TRANSFERS' || cat === 'OTHER_EXPENSE')) return 'rent'
  return null
}

/** Pair transfer-category credits and debits of equal amount within a few days: possible round trips between the holder's own accounts. */
function markPossibleOwnTransfers(rows: Row[]): void {
  const candidates = rows.filter(r => r.own === null && r.categoryGroup === 'transfer' && r.subcategory !== 'Credit card bill')
  const debits = candidates.filter(r => r.dir === 'debit')
  const used = new Set<string>()
  for (const c of candidates.filter(r => r.dir === 'credit')) {
    const d = debits.find(x => !used.has(x.id) && x.amount === c.amount && Math.abs(dayNo(x.date) - dayNo(c.date)) <= M.ownTransfers.possibleWindowDays)
    if (d) { used.add(d.id); c.own = 'possible'; d.own = 'possible' }
  }
}

export function analyseStatement(input: AnalysisInput): StatementAnalysis {
  const assumptions: Assumption[] = []
  const assume = (code: string, text: string) => assumptions.push({ code, text })
  const settings = input.settings

  // -- rows in chronological order (rows of one day: by position, newest-first statements reversed)
  const rows: Row[] = input.rows
    .filter(r => (r.debitPaise ?? 0) > 0 !== (r.creditPaise ?? 0) > 0)
    .map((r, i) => ({ r, seq: input.order === 'newest_first' ? -i : i }))
    .sort((a, b) => (a.r.date < b.r.date ? -1 : a.r.date > b.r.date ? 1 : a.seq - b.seq))
    .map(({ r }): Row => {
      const dir = r.creditPaise ? 'credit' : 'debit'
      return {
        ...r, dir, amount: (dir === 'credit' ? r.creditPaise : r.debitPaise)!, month: monthOf(r.date), monthIdx: monthIndex(monthOf(r.date)),
        aiLabelled: r.classifiedBy === 'ai', own: null, income: null, obligation: null,
      }
    })

  // -- own-account transfers
  for (const r of rows) if (hasFlag(r, 'own_transfer') || (r.category === 'TRANSFERS' && r.subcategory === 'Self')) r.own = 'certain'
  markPossibleOwnTransfers(rows)
  for (const r of rows) { r.income = classifyIncome(r, settings.countPossibleOwnTransfersAsIncome); r.obligation = classifyObligation(r) }

  // -- months and coverage
  const first = rows[0]?.date ?? null
  const last = rows[rows.length - 1]?.date ?? null
  const covStart = [input.periodStart, first].filter((x): x is string => !!x).sort()[0] ?? null
  const covEnd = [input.periodEnd, last].filter((x): x is string => !!x).sort().reverse()[0] ?? null
  const months: MonthSummary[] = []
  if (covStart && covEnd) {
    for (let i = monthIndex(monthOf(covStart)); i <= monthIndex(monthOf(covEnd)); i++) {
      const m = label(i)
      const dim = daysInMonth(m)
      const from = Math.max(dayNo(covStart), dayNo(`${m}-01`))
      const to = Math.min(dayNo(covEnd), dayNo(`${m}-${String(dim).padStart(2, '0')}`))
      const covered = Math.max(0, to - from + 1)
      months.push({
        month: m, partial: covered / dim < M.minFullMonthCoverage, coveredDays: covered, daysInMonth: dim, transactions: 0, creditsPaise: 0, debitsPaise: 0,
        ownTransferCreditsPaise: 0, ownTransferDebitsPaise: 0, verifiedIncomePaise: 0, closingBalancePaise: null,
      })
    }
  }
  const byMonth = new Map(months.map(m => [m.month, m]))
  const fullMonths = months.filter(m => !m.partial)
  const includedMonths = fullMonths.length ? fullMonths : months
  const nIncluded = includedMonths.length
  const includedSet = new Set(includedMonths.map(m => m.month))
  if (!months.length) assume('NO_TRANSACTIONS', 'The statement has no readable transactions, so nothing could be measured.')
  else if (!fullMonths.length) assume('NO_FULL_MONTH', `No calendar month is covered for at least ${M.minFullMonthCoverage * 100}% of its days, so averages use all ${months.length} partial month(s) and understate or overstate a full month.`)
  else assume('MONTHS_USED', `Averages use ${fullMonths.length} full month(s): ${fullMonths.map(m => m.month).join(', ')}.${months.length > fullMonths.length ? ` Partial month(s) left out of averages: ${months.filter(m => m.partial).map(m => m.month).join(', ')}.` : ''}`)

  // -- monthly totals
  for (const r of rows) {
    const m = byMonth.get(r.month)!
    m.transactions++
    if (r.dir === 'credit') m.creditsPaise += r.amount; else m.debitsPaise += r.amount
    const excludedAsOwn = r.own === 'certain' || (r.own === 'possible' && !(r.dir === 'credit' && settings.countPossibleOwnTransfersAsIncome))
    if (excludedAsOwn) { if (r.dir === 'credit') m.ownTransferCreditsPaise += r.amount; else m.ownTransferDebitsPaise += r.amount }
  }

  // -- daily balance, by carrying the last reported balance forward
  const withBalance = rows.filter(r => r.balancePaise !== null)
  const balanceRowsShare = rows.length ? r4(withBalance.length / rows.length) : 0
  const daily = new Map<number, number>()                         // day number -> balance at the end of the day
  let minimum: StatementAnalysis['balance']['minimum'] = null
  const noteMin = (bal: number, date: string, id: string | null) => { if (!minimum || bal < minimum.balancePaise) minimum = { balancePaise: bal, date, transactionId: id } }
  let balanceReason: string | null = null
  const balanceMethod = 'Daily balance = the last balance printed on or before the day, carried forward through days without transactions. The start is the statement\'s opening balance, or the first printed balance reversed through its transaction. Rows without a printed balance do not change it.'
  if (covStart && covEnd && withBalance.length) {
    let known: number | null = input.openingBalancePaise
    if (known === null) {
      const f = rows.find(r => r.balancePaise !== null)!
      known = f.balancePaise! + (f.dir === 'debit' ? f.amount : -f.amount)
    }
    if (known !== null) noteMin(known, covStart, null)
    const byDay = new Map<number, Row[]>()
    for (const r of rows) { const d = dayNo(r.date); const l = byDay.get(d); if (l) l.push(r); else byDay.set(d, [r]) }
    for (let d = dayNo(covStart); d <= dayNo(covEnd); d++) {
      for (const r of byDay.get(d) ?? []) {
        if (r.balancePaise !== null) { known = r.balancePaise; noteMin(known, r.date, r.id) }
      }
      if (known !== null) daily.set(d, known)
    }
  } else if (!withBalance.length) balanceReason = 'BALANCE_NOT_AVAILABLE'
  const lowThreshold = settings.lowBalanceThresholdPaise ?? M.balance.defaultLowBalancePaise
  const weekly: { week: string; days: number; averageBalancePaise: number }[] = []
  const weekMap = new Map<string, number[]>()
  let daysBelow = 0
  for (const [d, b] of [...daily].sort((a, b) => a[0] - b[0])) {
    const wk = isoWeek(d)
    const l = weekMap.get(wk); if (l) l.push(b); else weekMap.set(wk, [b])
    if (b < lowThreshold) daysBelow++
    const m = byMonth.get(monthOf(isoOf(d)))
    if (m) m.closingBalancePaise = b
  }
  for (const [week, bs] of weekMap) weekly.push({ week, days: bs.length, averageBalancePaise: Math.round(mean(bs)) })
  const monthEnd = months.filter(m => m.closingBalancePaise !== null).map(m => ({ month: m.month, balancePaise: m.closingBalancePaise! }))
  let trend: StatementAnalysis['balance']['monthEndTrend'] = { label: 'insufficient_data', changePerMonthPaise: null, points: monthEnd.length }
  if (monthEnd.length >= M.balance.trendMinPoints) {
    const xs = monthEnd.map((_, i) => i)
    const mx = mean(xs)
    const ys = monthEnd.map(p => p.balancePaise)
    const my = mean(ys)
    const slope = sum(xs.map((x, i) => (x - mx) * (ys[i] - my))) / sum(xs.map(x => (x - mx) ** 2))
    const change = slope * (monthEnd.length - 1)
    const scale = Math.max(1, Math.abs(my))
    trend = { label: Math.abs(change) >= M.balance.trendShare * scale ? (slope > 0 ? 'rising' : 'falling') : 'stable', changePerMonthPaise: Math.round(slope), points: monthEnd.length }
  }
  if (balanceReason === null && !daily.size) balanceReason = 'BALANCE_NOT_AVAILABLE'
  if (balanceReason === null) assume('BALANCE_METHOD', balanceMethod)

  // -- income, salary
  const monthsWithRows = (pred: (r: Row) => boolean) => rows.filter(pred)
  const stmtMonthsForCoverage = Math.max(1, nIncluded)
  const salaryRows = monthsWithRows(r => r.income === 'salary')
  const salarySources: SalarySource[] = []
  const countedSalaryIds = new Set<string>()
  for (const [key, items] of groupByCounterparty(salaryRows, r => ({ date: r.date, direction: 'credit', amount: r.amount, counterparty: r.counterpartyHash ?? 'unknown' }))) {
    const perMonth = new Map<number, { total: number; day: number }>()
    for (const r of items) {
      const e = perMonth.get(r.monthIdx)
      if (e) e.total += r.amount; else perMonth.set(r.monthIdx, { total: r.amount, day: Number(r.date.slice(8, 10)) })
    }
    const idx = [...perMonth.keys()].sort((a, b) => a - b)
    const totals = idx.map(i => perMonth.get(i)!.total)
    const days = idx.map(i => perMonth.get(i)!.day)
    let run = 1, longest = 1
    for (let i = 1; i < idx.length; i++) { run = idx[i] === idx[i - 1] + 1 ? run + 1 : 1; longest = Math.max(longest, run) }
    const assessable = idx.length >= 2
    const mu = mean(totals)
    const cv = assessable && mu > 0 ? sd(totals) / mu : null
    const daySd = assessable ? sd(days) : null
    const comp = {
      amountRegularity: cv === null ? 0 : Math.max(0, 1 - cv / M.salary.cvZero),
      dayRegularity: daySd === null ? 0 : Math.max(0, 1 - daySd / M.salary.dayZero),
      consecutiveShare: longest / (idx[idx.length - 1] - idx[0] + 1),
      coverageShare: Math.min(1, idx.filter(i => includedSet.has(label(i))).length / stmtMonthsForCoverage),
    }
    const conf = M.salary.weights.amount * comp.amountRegularity + M.salary.weights.day * comp.dayRegularity + M.salary.weights.consecutive * comp.consecutiveShare + M.salary.weights.coverage * comp.coverageShare
    const counted = idx.length >= M.salary.minMonths && conf >= M.salary.minConfidence
    if (counted) for (const r of items) countedSalaryIds.add(r.id)
    salarySources.push({
      payerRef: key.slice(key.indexOf('|') + 1).slice(0, 12),
      monthsWithCredit: idx.length, medianMonthlyPaise: Math.round(median(totals)),
      amountCv: cv === null ? null : r3(cv), dayOfMonthSd: daySd === null ? null : r3(daySd), longestConsecutiveMonths: longest,
      confidence: r3(conf), confidenceBand: conf >= M.salary.bands.high ? 'high' : conf >= M.salary.bands.medium ? 'medium' : 'low',
      components: { amountRegularity: r3(comp.amountRegularity), dayRegularity: r3(comp.dayRegularity), consecutiveShare: r3(comp.consecutiveShare), coverageShare: r3(comp.coverageShare) },
      countedAsVerified: counted,
      notCountedReason: counted ? null : idx.length < M.salary.minMonths ? 'SINGLE_MONTH_ONLY' : 'IRREGULAR_PATTERN',
      evidence: evidence(items.map(r => r.id)),
    })
  }
  salarySources.sort((a, b) => b.medianMonthlyPaise * b.monthsWithCredit - a.medianMonthlyPaise * a.monthsWithCredit)

  // verified income per month
  const verifiedIncomeOf = (r: Row): IncomeKind | null => {
    if (r.income === 'salary') return countedSalaryIds.has(r.id) ? 'salary' : null
    if (r.income === 'business' || r.income === 'rent_received' || r.income === 'possible_own_transfer') return r.income
    return null
  }
  for (const r of rows) { const k = verifiedIncomeOf(r); if (k) byMonth.get(r.month)!.verifiedIncomePaise += r.amount }
  const kinds: IncomeKind[] = ['salary', 'business', 'rent_received', 'interest', 'dividend', 'refund', 'other_income', 'possible_own_transfer']
  const byKindMonthly = Object.fromEntries(kinds.map(k => [k, Math.round(nIncluded
    ? sum(rows.filter(r => includedSet.has(r.month) && (k === 'salary' ? r.income === 'salary' && countedSalaryIds.has(r.id) : r.income === k)).map(r => r.amount)) / nIncluded : 0)])) as Record<IncomeKind, number>
  const verifiedTotal = sum(includedMonths.map(m => m.verifiedIncomePaise))
  // No verified income at all is null (not 0): there is nothing to divide by, and nothing is guessed
  const verifiedMonthly = nIncluded && verifiedTotal > 0 ? Math.round(verifiedTotal / nIncluded) : null
  const candidates = rows.filter(r => r.income === 'unverified_candidate')
  const possibleOwn = rows.filter(r => r.own === 'possible' && r.dir === 'credit')
  const counted = salarySources.filter(s => s.countedAsVerified)
  const detected = counted.length > 0
  const salaryMonthly = detected ? Math.round(sum(includedMonths.map(m => sum(rows.filter(r => r.month === m.month && countedSalaryIds.has(r.id)).map(r => r.amount)))) / nIncluded) : null
  const primary = counted[0]

  assume('VERIFIED_INCOME', 'Verified monthly income = salary credits from a payer that repeats in at least 2 months with confidence of at least 0.5, plus business credits and rent received, averaged over the months used. Interest, dividends, refunds, other or unclassified credits, credits labelled by AI or below the classifier\'s acceptance threshold, and own-account transfers are not counted.')
  if (candidates.length) assume('UNVERIFIED_INCOME_CANDIDATES', `${candidates.length} credit(s) totalling ${rupees(sum(candidates.map(r => r.amount)))} were labelled by AI or below the classifier's acceptance threshold. They are shown as unverified income candidates and are not counted as verified income until a reviewer confirms them.`)
  if (possibleOwn.length) assume('POSSIBLE_OWN_TRANSFERS', settings.countPossibleOwnTransfersAsIncome
    ? `${possibleOwn.length} credit(s) totalling ${rupees(sum(possibleOwn.map(r => r.amount)))} look like possible own-account transfers (a matching debit of the same amount within ${M.ownTransfers.possibleWindowDays} days). The organisation setting count_possible_own_transfers_as_income is true, so they are counted as income.`
    : `${possibleOwn.length} credit(s) totalling ${rupees(sum(possibleOwn.map(r => r.amount)))} look like possible own-account transfers (a matching debit of the same amount within ${M.ownTransfers.possibleWindowDays} days). They are excluded from income (organisation setting count_possible_own_transfers_as_income is false).`)
  if (salarySources.some(s => !s.countedAsVerified)) assume('SALARY_NOT_COUNTED', 'Some salary-labelled credits were not counted: a payer seen in a single month, or an irregular pattern (confidence below 0.5).')

  // -- obligations
  const obligationRows = rows.filter(r => r.obligation)
  const coveredMonthCount = months.length
  const minMonths = Math.max(2, Math.min(M.obligations.recurrenceMonths, coveredMonthCount))
  const items: ObligationItem[] = []
  const recurringGroups = findRecurringGroups(obligationRows, r => ({ date: r.date, direction: 'debit', amount: r.amount, counterparty: `${r.obligation}:${r.counterpartyHash ?? '-'}` }), { minMonths })
  const lastMonthIdx = covEnd ? monthIndex(monthOf(covEnd)) : 0
  const recurringIds = new Set<string>()
  for (const g of recurringGroups) {
    const type = g.items[0].obligation!
    for (const r of g.items) recurringIds.add(r.id)
    const catConf = mean(g.items.map(r => Math.min((r.confidence ?? 0) / 100, r.aiLabelled ? M.obligations.aiConfidenceCap : 1)))
    const expected = g.frequency === 'monthly' ? Math.max(1, coveredMonthCount) : Math.max(1, Math.ceil(coveredMonthCount / 3))
    const recShare = Math.min(1, g.months.length / expected)
    const amounts = g.items.map(r => r.amount)
    const cv = mean(amounts) > 0 ? sd(amounts) / mean(amounts) : 0
    const stab = Math.max(0, 1 - cv / M.obligations.cvZero)
    const conf = M.obligations.weights.category * catConf + M.obligations.weights.recurrence * recShare + M.obligations.weights.stability * stab
    const active = lastMonthIdx - monthIndex(monthOf(g.lastSeen)) <= (g.frequency === 'monthly' ? 1 : 3)
    const include = conf >= M.obligations.minConfidence && active
    items.push({
      type, counterpartyRef: g.counterparty.split(':')[1] === '-' ? null : g.counterparty.split(':')[1].slice(0, 12),
      frequency: g.frequency, estimatedMonthlyPaise: Math.round(g.frequency === 'monthly' ? g.typicalAmount : g.typicalAmount / 3), typicalAmountPaise: Math.round(g.typicalAmount),
      monthsPresent: g.months.length, occurrences: g.items.length, lastSeen: g.lastSeen, active, confidence: r3(conf),
      components: { categoryConfidence: r3(catConf), recurrenceShare: r3(recShare), amountStability: r3(stab) },
      aiLabelled: g.items.some(r => r.aiLabelled), countedInFoir: include,
      notCountedReason: include ? null : !active ? 'NO_LONGER_ACTIVE' : 'LOW_CONFIDENCE', evidence: evidence(g.items.map(r => r.id)),
    })
  }
  // Labelled as an obligation by the classifier but not repeating: listed, not counted
  const loose = obligationRows.filter(r => !recurringIds.has(r.id))
  for (const [key, g] of groupByCounterparty(loose, r => ({ date: r.date, direction: 'debit', amount: r.amount, counterparty: `${r.obligation}:${r.counterpartyHash ?? '-'}` }))) {
    const typical = median(g.map(r => r.amount))
    items.push({
      type: g[0].obligation!, counterpartyRef: key.split(':')[1] === '-' ? null : key.split(':')[1].slice(0, 12), frequency: 'monthly', estimatedMonthlyPaise: Math.round(typical), typicalAmountPaise: Math.round(typical),
      monthsPresent: new Set(g.map(r => r.month)).size, occurrences: g.length, lastSeen: g[g.length - 1].date, active: true, confidence: 0,
      components: { categoryConfidence: r3(mean(g.map(r => (r.confidence ?? 0) / 100))), recurrenceShare: 0, amountStability: 0 }, aiLabelled: g.some(r => r.aiLabelled),
      countedInFoir: false, notCountedReason: 'NOT_RECURRING', evidence: evidence(g.map(r => r.id)),
    })
  }
  items.sort((a, b) => Number(b.countedInFoir) - Number(a.countedInFoir) || b.estimatedMonthlyPaise - a.estimatedMonthlyPaise)
  const countedItems = items.filter(i => i.countedInFoir)
  const byType: Record<ObligationType, number> = { emi: 0, credit_card: 0, rent: 0, insurance: 0, sip: 0 }
  for (const i of countedItems) byType[i.type] += i.estimatedMonthlyPaise
  const obligationsTotal = sum(countedItems.map(i => i.estimatedMonthlyPaise))
  assume('OBLIGATIONS', `Obligations are EMIs, credit-card payments, rent, insurance premiums and SIPs that repeat in at least ${minMonths} months (monthly or quarterly, amounts within 20%), taken from the classifier's labels and from recurrence, and counted only when their confidence is at least ${M.obligations.minConfidence} and they were still active in the last month. Only this account is seen: obligations paid from other accounts or in cash are not detected. ${countedItems.length} item(s) counted, ${items.length - countedItems.length} listed but not counted.${items.some(i => i.countedInFoir && i.aiLabelled) ? ' Some counted obligations were labelled by AI.' : ''}`)

  // -- FOIR
  let foirValue: number | null = null
  let foirReason: string | null = null
  if (!months.length) foirReason = 'NO_TRANSACTIONS'
  else if (verifiedMonthly === null || verifiedMonthly <= 0) {
    foirReason = 'NO_VERIFIED_INCOME'
    assume('FOIR_NOT_COMPUTED', 'No verified monthly income could be established from this statement, so the fixed-obligation ratio is not computed and no income figure is guessed.')
  } else {
    foirValue = r4(obligationsTotal / verifiedMonthly)
    assume('FOIR', 'Fixed-obligation-to-income ratio = detected monthly obligations (counted items only) divided by verified monthly income. Surplus = verified monthly income minus those obligations; living costs are not deducted.')
  }

  // -- bounces, charges, cash
  const flagged = (flag: string, dir?: 'credit' | 'debit'): CountAmount => {
    const xs = rows.filter(r => hasFlag(r, flag) && (!dir || r.dir === dir))
    return xs.length ? { count: xs.length, totalPaise: sum(xs.map(r => r.amount)), evidence: evidence(xs.map(r => r.id)) } : emptyCount()
  }
  const cashW = rows.filter(r => r.dir === 'debit' && r.own !== 'certain' && (hasFlag(r, 'cash_withdrawal') || r.category === 'ATM'))
  const cashD = rows.filter(r => r.dir === 'credit' && hasFlag(r, 'cash_deposit'))
  const nonOwn = (r: Row) => r.own !== 'certain'
  const totalCredits = sum(rows.filter(r => r.dir === 'credit' && nonOwn(r)).map(r => r.amount))
  const totalDebits = sum(rows.filter(r => r.dir === 'debit' && nonOwn(r)).map(r => r.amount))
  const cashWithdrawals: CountAmount = cashW.length ? { count: cashW.length, totalPaise: sum(cashW.map(r => r.amount)), evidence: evidence(cashW.map(r => r.id)) } : emptyCount()
  const cashDeposits: CountAmount = cashD.length ? { count: cashD.length, totalPaise: sum(cashD.map(r => r.amount)), evidence: evidence(cashD.map(r => r.id)) } : emptyCount()

  // -- large and unusual
  const largeThreshold = settings.largeTxnThresholdPaise ?? M.largeTransaction.defaultPaise
  const ref = (r: Row): TxnRef => ({ transactionId: r.id, date: r.date, amountPaise: r.amount, direction: r.dir, category: r.category })
  const large = rows.filter(r => r.amount >= largeThreshold)
  const unusual: (TxnRef & { robustZ: number | null; multipleOfMedian: number })[] = []
  for (const dir of ['credit', 'debit'] as const) {
    const xs = rows.filter(r => r.dir === dir && r.own !== 'certain')
    if (xs.length < M.unusualTransaction.minSample) continue
    const amounts = xs.map(r => r.amount)
    const med = median(amounts)
    const mad = median(amounts.map(a => Math.abs(a - med)))
    const scale = mad > 0 ? 1.4826 * mad : 0.1 * med
    for (const r of xs) {
      const z = scale > 0 ? (r.amount - med) / scale : null
      const mult = med > 0 ? r.amount / med : 0
      if (z !== null && z >= M.unusualTransaction.robustZ && mult >= M.unusualTransaction.multipleOfMedian && r.amount >= M.unusualTransaction.floorPaise) unusual.push({ ...ref(r), robustZ: r3(z), multipleOfMedian: r3(mult) })
    }
  }

  // -- categories (own-account transfers left out)
  const cat = new Map<string, { category: string; direction: 'credit' | 'debit'; count: number; totalPaise: number }>()
  for (const r of rows.filter(nonOwn)) {
    const k = `${r.dir}|${r.category ?? 'UNCLASSIFIED'}`
    const e = cat.get(k) ?? { category: r.category ?? 'UNCLASSIFIED', direction: r.dir, count: 0, totalPaise: 0 }
    e.count++; e.totalPaise += r.amount
    cat.set(k, e)
  }

  // -- completeness
  const nRows = rows.length
  const unclassified = rows.filter(r => r.classifiedBy === 'fallback' || r.category === null || r.category === 'OTHER_EXPENSE' || r.category === 'OTHER_INCOME').length
  const completeness: Completeness = {
    monthsCovered: months.length, fullMonths: fullMonths.length, partialMonths: months.filter(m => m.partial).map(m => m.month), rows: nRows,
    unclassifiedShare: nRows ? r4(unclassified / nRows) : 0, needsReviewShare: nRows ? r4(rows.filter(r => r.needsReview).length / nRows) : 0,
    aiLabelledShare: nRows ? r4(rows.filter(r => r.aiLabelled).length / nRows) : 0, aiLabelledRows: rows.filter(r => r.aiLabelled).length,
    balanceRowsShare, parseConfidence: input.parseConfidence,
  }

  const avg = (f: (m: MonthSummary) => number) => (nIncluded ? Math.round(sum(includedMonths.map(f)) / nIncluded) : null)
  const monthEndIncluded = includedMonths.filter(m => m.closingBalancePaise !== null).map(m => m.closingBalancePaise!)
  const noBalance = balanceReason !== null
  return {
    methodology: { id: M.id, version: M.version },
    period: { start: input.periodStart ?? first, end: input.periodEnd ?? last },
    months,
    monthsUsed: { included: includedMonths.map(m => m.month), partial: months.filter(m => m.partial).map(m => m.month), includedAreFullMonths: fullMonths.length > 0 },
    averages: {
      monthlyCreditsPaise: avg(m => m.creditsPaise), monthlyDebitsPaise: avg(m => m.debitsPaise),
      monthlyCreditsExcludingOwnTransfersPaise: avg(m => m.creditsPaise - m.ownTransferCreditsPaise), monthlyDebitsExcludingOwnTransfersPaise: avg(m => m.debitsPaise - m.ownTransferDebitsPaise),
      averageMonthEndBalancePaise: monthEndIncluded.length ? Math.round(mean(monthEndIncluded)) : null,
    },
    salary: {
      detected, verifiedMonthlyPaise: salaryMonthly, confidence: primary ? primary.confidence : null,
      sources: salarySources.slice(0, M.listCap),
      method: `confidence = ${M.salary.weights.amount} x amount regularity (1 - CV / ${M.salary.cvZero}) + ${M.salary.weights.day} x day-of-month regularity (1 - sd / ${M.salary.dayZero} days) + ${M.salary.weights.consecutive} x longest run of consecutive months / months spanned + ${M.salary.weights.coverage} x months with a credit / months used; each part clamped to 0..1.`,
    },
    income: {
      verifiedMonthlyPaise: verifiedMonthly, byKindMonthlyPaise: byKindMonthly,
      unverifiedCandidates: {
        count: candidates.length, totalPaise: sum(candidates.map(r => r.amount)),
        monthlyAveragePaise: nIncluded ? Math.round(sum(candidates.filter(r => includedSet.has(r.month)).map(r => r.amount)) / nIncluded) : 0,
        reason: 'Labelled by AI or below the classifier\'s acceptance threshold: counted only after a reviewer confirms them.', evidence: evidence(candidates.map(r => r.id)),
      },
      possibleOwnTransfers: { count: possibleOwn.length, totalPaise: sum(possibleOwn.map(r => r.amount)), countedAsIncome: settings.countPossibleOwnTransfersAsIncome, evidence: evidence(possibleOwn.map(r => r.id)) },
    },
    obligations: { items: items.slice(0, M.obligations.maxListed), totalMonthlyPaise: obligationsTotal, byTypeMonthlyPaise: byType, notCounted: items.length - countedItems.length },
    foir: {
      value: foirValue, obligationsMonthlyPaise: obligationsTotal, verifiedIncomeMonthlyPaise: verifiedMonthly,
      surplusMonthlyPaise: verifiedMonthly !== null && verifiedMonthly > 0 ? verifiedMonthly - obligationsTotal : null, reason: foirReason,
    },
    balance: {
      available: !noBalance, reason: balanceReason, method: balanceMethod, lowBalanceThresholdPaise: lowThreshold,
      minimum: noBalance ? null : minimum, daysAssessed: daily.size, daysBelowThreshold: daysBelow, weekly, monthEnd, monthEndTrend: trend,
    },
    bounces: {
      chequeBounces: flagged('cheque_bounce'), mandateBounces: flagged('mandate_bounce'), emiBounces: flagged('emi_bounce'),
      returnCharges: flagged('return_charge', 'debit'), minimumBalanceCharges: flagged('min_balance_charge', 'debit'), penaltyCharges: flagged('penalty_charge', 'debit'),
      interestCredits: flagged('interest_credit', 'credit'), chequeEntries: { count: rows.filter(r => hasFlag(r, 'cheque')).length },
    },
    cash: {
      deposits: cashDeposits, withdrawals: cashWithdrawals,
      depositShareOfCredits: totalCredits > 0 ? r4(cashDeposits.totalPaise / totalCredits) : null,
      withdrawalShareOfDebits: totalDebits > 0 ? r4(cashWithdrawals.totalPaise / totalDebits) : null,
    },
    largeTransactions: {
      thresholdPaise: largeThreshold, thresholdSource: settings.largeTxnThresholdPaise === null ? 'methodology_default' : 'organisation_setting',
      count: large.length, items: large.slice(0, M.listCap).map(ref), truncated: large.length > M.listCap,
    },
    unusualTransactions: {
      rule: `Within credits or debits separately (own-account transfers left out, at least ${M.unusualTransaction.minSample} transactions): robust z-score (median and MAD) of at least ${M.unusualTransaction.robustZ}, amount at least ${M.unusualTransaction.multipleOfMedian} x the median and at least ${rupees(M.unusualTransaction.floorPaise)}.`,
      count: unusual.length, items: unusual.slice(0, M.listCap), truncated: unusual.length > M.listCap,
    },
    categories: [...cat.values()].sort((a, b) => b.totalPaise - a.totalPaise).slice(0, M.listCap),
    assumptions,
    completeness,
  }
}
