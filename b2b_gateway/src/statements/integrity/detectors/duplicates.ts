import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { cap } from './util.js'

export const duplicateRows = defineDetector({
  id: 'duplicate_rows', version: '1.0.0', group: 'data',
  summary: 'Runs of rows repeated later in the statement, rows identical even in their balance, and near-duplicates.',
  requires: 'At least 2 rows.',
  signals: {
    DUPLICATE_ROW_RUN: {
      title: 'A run of consecutive rows appears twice',
      check: 'Compare the two runs named in the evidence on the source document: a page may have been repeated.',
      benign: ['Genuinely repeated standing transactions (rare for runs of this length).', 'The same page was exported twice by the bank\'s tool.'],
      severity_rule: `medium for ${M.duplicates.runMinRows} to 9 rows, high for 10 or more.`,
    },
    DUPLICATE_ROW_EXACT: {
      title: 'Rows are identical, including the balance after the transaction',
      check: 'Look at the rows named in the evidence: a repeated balance with a non-zero amount cannot both be genuine.',
      benign: ['The parser read one row twice (a row split across a page break).'],
      severity_rule: `medium for 1 to ${M.duplicates.exactMediumMax} groups, high above.`,
    },
    NEAR_DUPLICATE_ROWS: {
      title: 'Several transactions repeat the same date, direction, amount and counterparty',
      check: 'Check whether each repetition is a separate real transaction.',
      benign: ['Repeated purchases at the same place on the same day (fares, cash withdrawals).', 'Instalment or standing payments split into equal parts.'],
      severity_rule: 'low.',
    },
  },
  run(input, emit) {
    const rows = input.rows
    if (rows.length < 2) return 'TOO_FEW_ROWS'
    const key = rows.map(r => `${r.date}|${r.debitPaise ?? ''}|${r.creditPaise ?? ''}|${r.counterpartyHash ?? ''}`)
    const positions = new Map<string, number[]>()
    key.forEach((k, i) => { const p = positions.get(k); if (p) p.push(i); else positions.set(k, [i]) })

    // Runs: key sequences that repeat later, not overlapping
    const inRun = new Set<number>()
    const runs: { a: number; b: number; len: number }[] = []
    for (let j = 0; j < rows.length; j++) {
      if (inRun.has(j)) continue
      let best: { a: number; len: number } | null = null
      for (const i of (positions.get(key[j]) ?? []).filter(i => i < j).slice(-20)) {
        let len = 0
        while (j + len < rows.length && i + len < j && key[i + len] === key[j + len]) len++
        if (len >= M.duplicates.runMinRows && (!best || len > best.len)) best = { a: i, len }
      }
      if (best) { runs.push({ a: best.a, b: j, len: best.len }); for (let t = 0; t < best.len; t++) { inRun.add(j + t); inRun.add(best.a + t) } }
    }
    if (runs.length) {
      const longest = runs.reduce((m, r) => (r.len > m.len ? r : m), runs[0])
      emit('DUPLICATE_ROW_RUN', longest.len >= 10 ? 'high' : 'medium', {
        runs: runs.length, longest_run_rows: longest.len,
        first_run: { start_row_id: rows[longest.a].id, end_row_id: rows[longest.a + longest.len - 1].id, start_page_no: rows[longest.a].pageNo },
        repeated_run: { start_row_id: rows[longest.b].id, end_row_id: rows[longest.b + longest.len - 1].id, start_page_no: rows[longest.b].pageNo },
        balances_also_repeat: rows[longest.a].balancePaise !== null && rows[longest.a].balancePaise === rows[longest.b].balancePaise,
      }, `${longest.len} consecutive rows appear a second time later in the statement.`)
    }

    // Exact duplicates (balance included), outside runs
    const exact = new Map<string, number[]>()
    rows.forEach((r, i) => {
      if (inRun.has(i) || r.balancePaise === null || ((r.debitPaise ?? 0) === 0 && (r.creditPaise ?? 0) === 0)) return
      const k = `${key[i]}|${r.balancePaise}`
      const g = exact.get(k)
      if (g) g.push(i); else exact.set(k, [i])
    })
    const dupGroups = [...exact.values()].filter(g => g.length > 1)
    if (dupGroups.length) {
      emit('DUPLICATE_ROW_EXACT', dupGroups.length <= M.duplicates.exactMediumMax ? 'medium' : 'high', {
        groups: dupGroups.length, row_ids: cap(dupGroups.flatMap(g => g.map(i => rows[i].id))),
      }, `${dupGroups.length} group${dupGroups.length === 1 ? '' : 's'} of rows are identical in date, amount and balance.`)
    }

    // Near duplicates: same date, direction, amount and counterparty, different balance, outside runs and exact groups
    const exactIdx = new Set(dupGroups.flat())
    const near = [...positions.values()].map(g => g.filter(i => !inRun.has(i) && !exactIdx.has(i))).filter(g => g.length > 1)
    if (near.length >= M.duplicates.nearMinPairs) {
      emit('NEAR_DUPLICATE_ROWS', 'low', { groups: near.length, row_ids: cap(near.flatMap(g => g.map(i => rows[i].id))) },
        `${near.length} groups of rows repeat the same date, direction, amount and counterparty.`)
    }
  },
})
