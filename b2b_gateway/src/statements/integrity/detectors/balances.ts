import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { cap } from './util.js'

/** Running balance, row by row: previous balance + credit - debit must equal the next balance (within a paise tolerance). */
export const balanceContinuity = defineDetector({
  id: 'balance_continuity', version: '1.0.0', group: 'data',
  summary: 'Previous balance + credit - debit must equal the next balance, row by row.',
  requires: 'At least 3 pairs of consecutive rows that both print a balance.',
  signals: {
    BALANCE_CONTINUITY_BREAK: {
      title: 'The running balance does not follow from the amounts',
      check: 'Compare the balance of the first affected row with the previous balance and the row\'s own amount, on the source document.',
      benign: ['The export or the parser read an amount or a balance wrongly (check the row on the source page).', 'Two rows of the same day are listed in a different order than the bank applied them.', 'A row (a fee, a reversal) is missing from this file but present at the bank.'],
      severity_rule: 'medium for 1 to 2 breaks, high for 3 or more.',
    },
  },
  run(input, emit) {
    const rows = input.rows
    let pairs = 0
    const breaks: { id: string; page: number; row: number; expected: number; actual: number }[] = []
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1]
      const cur = rows[i]
      if (prev.balancePaise === null || cur.balancePaise === null) continue
      pairs++
      const expected = prev.balancePaise + (cur.creditPaise ?? 0) - (cur.debitPaise ?? 0)
      if (Math.abs(expected - cur.balancePaise) > M.balance.tolerancePaise) breaks.push({ id: cur.id, page: cur.pageNo, row: cur.rowNo, expected, actual: cur.balancePaise })
    }
    if (pairs < M.balance.minPairs) return 'TOO_FEW_BALANCES'
    if (!breaks.length) return
    const first = breaks[0]
    emit('BALANCE_CONTINUITY_BREAK', breaks.length <= M.balance.mediumMaxBreaks ? 'medium' : 'high', {
      pairs_checked: pairs, break_count: breaks.length,
      first_break: { row_id: first.id, page_no: first.page, row_no: first.row, expected_balance_paise: first.expected, actual_balance_paise: first.actual, difference_paise: first.actual - first.expected },
      break_row_ids: cap(breaks.map(b => b.id)),
    }, `The balance printed on ${breaks.length === 1 ? 'one row' : `${breaks.length} rows`} does not equal the previous balance plus the row's credit minus its debit. The first such row is on page ${first.page}.`)
  },
})

/** Opening balance + credits - debits against the closing balance. */
export const balanceReconciliation = defineDetector({
  id: 'balance_reconciliation', version: '1.0.0', group: 'data',
  summary: 'Opening balance plus the sum of credits minus the sum of debits must equal the closing balance.',
  requires: 'An opening and a closing balance, and at least one row.',
  signals: {
    TOTALS_MISMATCH: {
      title: 'Opening balance and movements do not add up to the closing balance',
      check: 'Check the opening and closing balances and whether every page of the period is present.',
      benign: ['A page or a block of rows is missing from the file.', 'The opening or closing balance was read from a different place than the bank intended (for example a line that is not a balance).', 'Rows the parser could not read were not counted.'],
      severity_rule: `medium below ${M.balance.totalsHighPaise} paise of difference, high at or above.`,
    },
  },
  run(input, emit) {
    if (input.openingBalancePaise === null || input.closingBalancePaise === null) return 'BALANCES_NOT_AVAILABLE'
    if (!input.rows.length) return 'NO_ROWS'
    let credits = 0
    let debits = 0
    for (const r of input.rows) { credits += r.creditPaise ?? 0; debits += r.debitPaise ?? 0 }
    const expected = input.openingBalancePaise + credits - debits
    const diff = input.closingBalancePaise - expected
    if (Math.abs(diff) <= M.balance.tolerancePaise) return
    emit('TOTALS_MISMATCH', Math.abs(diff) >= M.balance.totalsHighPaise ? 'high' : 'medium', {
      opening_paise: input.openingBalancePaise, closing_paise: input.closingBalancePaise, credits_paise: credits, debits_paise: debits,
      expected_closing_paise: expected, difference_paise: diff, rows: input.rows.length, unreadable_rows: input.rejections.length,
    }, 'The opening balance plus the credits minus the debits does not equal the closing balance.')
  },
})

/** Where on a page boundary the balance jumps, a page may be missing. */
export const periodGaps = defineDetector({
  id: 'period_gaps', version: '1.0.0', group: 'data',
  summary: 'Long gaps between transactions, a period that starts or ends away from the rows, a balance that jumps between pages, pages without rows in the middle.',
  requires: 'At least 3 rows. Page checks need a PDF.',
  signals: {
    TRANSACTION_GAP: {
      title: 'A long stretch of the period has no transaction',
      check: 'Check whether the account was really quiet, or whether a page or a block of rows is missing.',
      benign: ['A quiet account (a savings account used rarely).', 'A holiday period.'],
      severity_rule: 'low.',
    },
    PERIOD_EDGE_GAP: {
      title: 'The stated period starts or ends well away from the first or last transaction',
      check: 'Check the stated period against the first and last rows, and whether the first or last page is missing.',
      benign: ['A quiet account at the start or end of the period.', 'The period was read from a header that states a wider range (e.g. a financial year).'],
      severity_rule: 'low.',
    },
    BALANCE_JUMP_AT_PAGE_BOUNDARY: {
      title: 'The balance jumps exactly where one page ends and the next begins',
      check: 'Check whether a page between the two pages named in the evidence is missing.',
      benign: ['The parser read the last row of a page wrongly.', 'A page was split differently in the source.'],
      severity_rule: 'medium.',
    },
    PAGE_NUMBER_GAP: {
      title: 'Pages with transactions are not consecutive',
      check: 'Check whether the pages named in the evidence are missing from the file.',
      benign: ['A page in the middle has no transactions (a notice page).', 'The file was assembled from separately generated parts.'],
      severity_rule: 'medium.',
    },
  },
  run(input, emit) {
    const rows = input.rows
    if (rows.length < 3) return 'TOO_FEW_ROWS'
    const dn = (iso: string) => Math.floor(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 86_400_000)
    // Gaps between consecutive rows (the largest one)
    // Gap from the latest date seen so far, so a single out-of-order row does not read as a gap
    let widest: { from: string; to: string; days: number; toId: string } | null = null
    let latest = rows[0].date
    for (let i = 1; i < rows.length; i++) {
      const days = dn(rows[i].date) - dn(latest)
      if (days > M.gaps.quietDays && (!widest || days > widest.days)) widest = { from: latest, to: rows[i].date, days, toId: rows[i].id }
      if (rows[i].date > latest) latest = rows[i].date
    }
    if (widest) emit('TRANSACTION_GAP', 'low', { gap_days: widest.days, from_date: widest.from, to_date: widest.to, next_row_id: widest.toId }, `No transaction is listed for ${widest.days} days between two dates inside the statement.`)
    // Period edges
    const first = rows[0]
    const last = rows[rows.length - 1]
    const startGap = input.periodStart ? dn(first.date) - dn(input.periodStart) : 0
    const endGap = input.periodEnd ? dn(input.periodEnd) - dn(last.date) : 0
    if (startGap > M.gaps.edgeDays || endGap > M.gaps.edgeDays) {
      emit('PERIOD_EDGE_GAP', 'low', { period_start: input.periodStart, period_end: input.periodEnd, first_row_date: first.date, last_row_date: last.date, start_gap_days: Math.max(0, startGap), end_gap_days: Math.max(0, endGap) },
        'The stated statement period begins or ends well away from the first or last transaction.')
    }
    // Page checks (PDF: page numbers are real)
    if (input.inputKind === 'digital_pdf' || input.inputKind === 'scanned_pdf') {
      for (let i = 1; i < rows.length; i++) {
        const prev = rows[i - 1]
        const cur = rows[i]
        if (cur.pageNo === prev.pageNo || prev.balancePaise === null || cur.balancePaise === null) continue
        const expected = prev.balancePaise + (cur.creditPaise ?? 0) - (cur.debitPaise ?? 0)
        if (Math.abs(expected - cur.balancePaise) > M.balance.tolerancePaise) {
          emit('BALANCE_JUMP_AT_PAGE_BOUNDARY', 'medium', { after_page_no: prev.pageNo, before_page_no: cur.pageNo, row_id: cur.id, expected_balance_paise: expected, actual_balance_paise: cur.balancePaise, difference_paise: cur.balancePaise - expected },
            `The balance does not continue from page ${prev.pageNo} to page ${cur.pageNo}.`)
          break
        }
      }
      const pages = [...new Set(rows.map(r => r.pageNo))].sort((a, b) => a - b)
      const missing: number[] = []
      for (let i = 1; i < pages.length; i++) for (let p = pages[i - 1] + 1; p < pages[i]; p++) missing.push(p)
      if (missing.length) emit('PAGE_NUMBER_GAP', 'medium', { pages_without_rows: cap(missing), missing_page_count: missing.length, pages_with_rows: pages.length }, `${missing.length} page${missing.length === 1 ? '' : 's'} between pages that have transactions have none.`)
    }
  },
})
