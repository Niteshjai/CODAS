import type { AnalysisRow } from '../analysis/engine.js'
import type { IntegrityResult, OverallLevel, Severity } from '../integrity/types.js'
import { INTEGRITY_DISCLAIMER } from '../report/disclaimer.js'
import { STATEMENT_SET_METHODOLOGY as M } from './methodology.js'

// Combining a customer's statements (ADR 0014, Phase 4). Pure: no I/O, no clock, no narration.
//
//   1. rows of the same account in overlapping periods are matched (date, direction, amount, balance, and the
//      payment-reference hash when both rows have one) and the later copy is dropped,
//   2. across different accounts, a debit and a credit of the same amount close in time become the two legs of an
//      own-account transfer (the own_transfer flag; the analysis then leaves them out of income and spending),
//   3. the members' integrity summaries are aggregated (never recomputed on merged rows).

export interface SetRow extends AnalysisRow {
  /** Keyed hash of the payment reference, when the row has one */
  referenceHash: string | null
}

export interface SetMember {
  statementId: string
  /** Keyed hash of the account number; null when it could not be read */
  accountHash: string | null
  accountMasked: string | null
  bankDetected: string | null
  periodStart: string | null
  periodEnd: string | null
  openingBalancePaise: number | null
  closingBalancePaise: number | null
  parseConfidence: number | null
  /** Rows in chronological order (oldest first), whatever order the statement lists them in */
  rows: SetRow[]
}

export interface MemberStats { statementId: string; position: number; rowsRead: number; duplicatesRemoved: number; rowsKept: number }
export interface OverlapStats { earlierStatementId: string; laterStatementId: string; periodOverlap: { start: string; end: string }; duplicatesRemoved: number }

export interface CombineResult {
  /** Surviving rows, chronological, own_transfer-flagged where a pair was found */
  rows: SetRow[]
  members: MemberStats[]
  dedupe: { rowsBefore: number; rowsAfter: number; duplicatesRemoved: number; overlaps: OverlapStats[] }
  ownTransfers: { pairs: number; windowDays: number; rowIds: string[] }
  accounts: { distinct: number; unknown: number; allSameAccount: boolean }
  periodStart: string | null
  periodEnd: string | null
  openingBalancePaise: number | null
  closingBalancePaise: number | null
  parseConfidence: number | null
}

const DAY = 86_400_000
const dayNo = (iso: string) => Math.floor(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / DAY)
const dirOf = (r: AnalysisRow): 'credit' | 'debit' => (r.creditPaise ? 'credit' : 'debit')
const amountOf = (r: AnalysisRow) => (r.creditPaise ?? r.debitPaise ?? 0)
const baseKey = (r: AnalysisRow) => `${r.date}|${dirOf(r)}|${amountOf(r)}|${r.balancePaise ?? ''}`
const bounds = (m: SetMember): { from: string; to: string } | null => {
  const dates = m.rows.map(r => r.date)
  const from = m.periodStart ?? dates[0] ?? null
  const to = m.periodEnd ?? dates[dates.length - 1] ?? null
  return from && to ? { from, to } : null
}

export function combineStatements(members: SetMember[]): CombineResult {
  // Accounts: an unreadable account number is its own account (nothing can be matched across it)
  const accountKey = (m: SetMember) => m.accountHash ?? `unknown:${m.statementId}`
  const order = [...members].sort((a, b) => (bounds(a)?.from ?? '9999') < (bounds(b)?.from ?? '9999') ? -1 : (bounds(a)?.from ?? '9999') > (bounds(b)?.from ?? '9999') ? 1 : a.statementId.localeCompare(b.statementId))
  const stats = new Map<string, MemberStats>(members.map((m, i) => [m.statementId, { statementId: m.statementId, position: i, rowsRead: m.rows.length, duplicatesRemoved: 0, rowsKept: m.rows.length }]))
  const overlaps: OverlapStats[] = []

  // 1. duplicates inside each account
  const kept = new Map<string, SetRow[]>()
  const byAccount = new Map<string, SetMember[]>()
  for (const m of order) { const l = byAccount.get(accountKey(m)); if (l) l.push(m); else byAccount.set(accountKey(m), [m]) }
  for (const group of byAccount.values()) {
    const earlier: { m: SetMember; from: string; to: string; pool: Map<string, { row: SetRow; used: boolean }[]> }[] = []
    for (const m of group) {
      const keep: SetRow[] = []
      const dropsFrom = new Map<string, number>()
      for (const r of m.rows) {
        let matched = false
        for (const e of earlier) {
          if (r.date < e.from || r.date > e.to) continue
          const cand = e.pool.get(baseKey(r))?.find(x => !x.used && !(x.row.referenceHash && r.referenceHash && x.row.referenceHash !== r.referenceHash))
          if (cand) { cand.used = true; matched = true; dropsFrom.set(e.m.statementId, (dropsFrom.get(e.m.statementId) ?? 0) + 1); break }
        }
        if (!matched) keep.push(r)
      }
      const dropped = m.rows.length - keep.length
      const st = stats.get(m.statementId)!
      st.duplicatesRemoved = dropped; st.rowsKept = keep.length
      for (const [earlierId, n] of dropsFrom) {
        const e = earlier.find(x => x.m.statementId === earlierId)!
        const b = bounds(m)!
        overlaps.push({ earlierStatementId: earlierId, laterStatementId: m.statementId, periodOverlap: { start: b.from > e.from ? b.from : e.from, end: b.to < e.to ? b.to : e.to }, duplicatesRemoved: n })
      }
      kept.set(m.statementId, keep)
      const b = bounds(m)
      if (b) {
        const pool = new Map<string, { row: SetRow; used: boolean }[]>()
        for (const r of m.rows) { const k = baseKey(r); const l = pool.get(k); const e = { row: r, used: false }; if (l) l.push(e); else pool.set(k, [e]) }
        earlier.push({ m, from: b.from, to: b.to, pool })
      }
    }
  }

  // Surviving rows, chronological; rows of one day stay in statement order then source order
  const memberIndex = new Map(order.map((m, i) => [m.statementId, i]))
  const all: (SetRow & { _m: number; _i: number; _acct: string })[] = []
  for (const m of order) kept.get(m.statementId)!.forEach((r, i) => all.push({ ...r, _m: memberIndex.get(m.statementId)!, _i: i, _acct: accountKey(m) }))
  all.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a._m - b._m || a._i - b._i))

  // 2. own-account transfers across different accounts
  const pairedIds: string[] = []
  const used = new Set<string>()
  const debits = all.filter(r => dirOf(r) === 'debit')
  let pairs = 0
  for (const c of all.filter(r => dirOf(r) === 'credit')) {
    let best: (typeof all)[number] | null = null
    let bestGap = Infinity
    for (const d of debits) {
      if (used.has(d.id) || d._acct === c._acct || amountOf(d) !== amountOf(c)) continue
      const gap = Math.abs(dayNo(d.date) - dayNo(c.date))
      if (gap <= M.ownTransfers.pairWindowDays && gap < bestGap) { best = d; bestGap = gap }
    }
    if (best && !used.has(c.id)) {
      used.add(c.id); used.add(best.id); pairs++
      pairedIds.push(c.id, best.id)
      for (const r of [c, best]) if (!r.flags.includes('own_transfer')) r.flags = [...r.flags, 'own_transfer']
    }
  }

  const rows: SetRow[] = all.map(({ _m, _i, _acct, ...r }) => r)
  const distinctAccounts = new Set(order.map(accountKey))
  const unknown = order.filter(m => m.accountHash === null).length
  const starts = order.map(m => bounds(m)?.from).filter((x): x is string => !!x)
  const ends = order.map(m => bounds(m)?.to).filter((x): x is string => !!x)
  const first = order[0]
  const lastByEnd = [...order].sort((a, b) => ((bounds(b)?.to ?? '') < (bounds(a)?.to ?? '') ? -1 : 1))[0]
  const confs = members.map(m => m.parseConfidence).filter((x): x is number => x !== null)
  const same = distinctAccounts.size === 1 && unknown === 0
  return {
    rows, members: members.map(m => stats.get(m.statementId)!), 
    dedupe: { rowsBefore: members.reduce((s, m) => s + m.rows.length, 0), rowsAfter: rows.length, duplicatesRemoved: members.reduce((s, m) => s + stats.get(m.statementId)!.duplicatesRemoved, 0), overlaps },
    ownTransfers: { pairs, windowDays: M.ownTransfers.pairWindowDays, rowIds: pairedIds },
    accounts: { distinct: distinctAccounts.size, unknown, allSameAccount: same },
    periodStart: starts.length ? [...starts].sort()[0] : null, periodEnd: ends.length ? [...ends].sort().reverse()[0] : null,
    openingBalancePaise: same ? (first?.openingBalancePaise ?? null) : null, closingBalancePaise: same ? (lastByEnd?.closingBalancePaise ?? null) : null,
    parseConfidence: confs.length ? Math.min(...confs) : null,
  }
}

// ---- integrity aggregation -----------------------------------------------------------------------------------

const LEVEL_RANK: Record<OverallLevel, number> = { clear: 0, review_suggested: 1, review_strongly_suggested: 2 }
const SEV_RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3 }

export interface AggregatedIntegrity {
  status: 'completed' | 'not_computed'
  overallLevel: OverallLevel | 'not_computed'
  rule: string
  countsBySeverity: Record<Severity, number>
  signalCount: number
  members: { statementId: string; overallLevel: OverallLevel | 'not_computed'; countsBySeverity: Record<Severity, number> }[]
  topSignalCodes: { signalCode: string; highestSeverity: Severity; memberCount: number; occurrences: number }[]
  membersWithoutResult: number
  note: string
  notice: string
}

export function aggregateIntegrity(members: { statementId: string; result: IntegrityResult | null }[]): AggregatedIntegrity {
  const counts: Record<Severity, number> = { low: 0, medium: 0, high: 0 }
  const codes = new Map<string, { sev: Severity; members: Set<string>; n: number }>()
  let level: OverallLevel | null = null
  for (const m of members) {
    if (!m.result) continue
    const s = m.result.integrity_summary
    if (level === null || LEVEL_RANK[s.overall_level] > LEVEL_RANK[level]) level = s.overall_level
    for (const k of ['low', 'medium', 'high'] as const) counts[k] += s.counts_by_severity[k]
    for (const sig of m.result.signals) {
      const e = codes.get(sig.signal_code) ?? { sev: sig.severity, members: new Set<string>(), n: 0 }
      if (SEV_RANK[sig.severity] > SEV_RANK[e.sev]) e.sev = sig.severity
      e.members.add(m.statementId); e.n++
      codes.set(sig.signal_code, e)
    }
  }
  return {
    status: level === null ? 'not_computed' : 'completed', overallLevel: level ?? 'not_computed',
    rule: 'The overall level of the set is the highest overall level among its statements. Counts are summed over the statements.',
    countsBySeverity: counts, signalCount: counts.low + counts.medium + counts.high,
    members: members.map(m => ({ statementId: m.statementId, overallLevel: m.result ? m.result.integrity_summary.overall_level : 'not_computed', countsBySeverity: m.result ? m.result.integrity_summary.counts_by_severity : { low: 0, medium: 0, high: 0 } })),
    topSignalCodes: [...codes].map(([signalCode, e]) => ({ signalCode, highestSeverity: e.sev, memberCount: e.members.size, occurrences: e.n }))
      .sort((a, b) => SEV_RANK[b.highestSeverity] - SEV_RANK[a.highestSeverity] || b.occurrences - a.occurrences || a.signalCode.localeCompare(b.signalCode)).slice(0, M.topSignalCodes),
    membersWithoutResult: members.filter(m => !m.result).length,
    note: 'Integrity signals are computed per statement and are not recomputed on the combined rows, so a signal on an overlapping period can be counted once for each statement that shows it.',
    notice: INTEGRITY_DISCLAIMER,
  }
}
