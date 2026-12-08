import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { cap, dayNo, hasFlag, isCredit, isOtherCredit, median, r2, sum } from './util.js'

export const windowDressing = defineDetector({
  id: 'window_dressing', version: '1.0.0', group: 'data',
  summary: 'Non-salary credits in the last days of the statement far above the earlier weeks.',
  requires: `A statement spanning at least ${M.windowDressing.minSpanDays} days.`,
  signals: {
    INCOME_SPIKE_BEFORE_END: {
      title: 'Credits are concentrated in the last days of the statement',
      check: 'Check the credits named in the evidence: who paid them, and do similar credits appear in earlier months?',
      benign: ['A genuine one-off receipt (a sale, a bonus, a maturity, a refund).', 'A business with a seasonal or month-end billing cycle.'],
      severity_rule: `medium from ${M.windowDressing.multiple} times the median of the earlier weeks, high from ${M.windowDressing.highMultiple} times.`,
    },
  },
  run(input, emit) {
    const rows = input.rows
    if (rows.length < 3) return 'TOO_FEW_ROWS'
    const first = dayNo(rows[0].date)
    const end = dayNo(input.periodEnd ?? rows[rows.length - 1].date)
    if (end - first < M.windowDressing.minSpanDays) return 'PERIOD_TOO_SHORT'
    const W = M.windowDressing.windowDays
    const credits = rows.filter(isOtherCredit)
    const inWindow = credits.filter(r => dayNo(r.date) > end - W && dayNo(r.date) <= end)
    const earlier: number[] = []
    for (let k = 1; earlier.length < 26; k++) {
      const hi = end - k * W
      const lo = hi - W
      if (lo < first - 1) break
      earlier.push(sum(credits.filter(r => dayNo(r.date) > lo && dayNo(r.date) <= hi).map(r => r.creditPaise!)))
    }
    if (earlier.length < 4) return 'TOO_FEW_EARLIER_WEEKS'
    const total = sum(inWindow.map(r => r.creditPaise!))
    const base = median(earlier)
    if (total < M.windowDressing.minAmountPaise || total < M.windowDressing.multiple * base) return
    const floor = M.windowDressing.minAmountPaise / M.windowDressing.multiple
    const ratio = total / Math.max(base, floor)
    emit('INCOME_SPIKE_BEFORE_END', ratio >= M.windowDressing.highMultiple ? 'high' : 'medium', {
      window_days: W, window_start: new Date((end - W + 1) * 86_400_000).toISOString().slice(0, 10), window_end: new Date(end * 86_400_000).toISOString().slice(0, 10),
      credits_in_window: inWindow.length, credits_in_window_paise: total, median_earlier_week_paise: Math.round(base), earlier_weeks_compared: earlier.length, ratio: r2(ratio), row_ids: cap(inWindow.map(r => r.id)),
    }, `Non-salary credits in the last ${W} days are ${r2(ratio)} times the median of the earlier weeks.`)
  },
})

export const cashSurge = defineDetector({
  id: 'cash_surge', version: '1.1.0', group: 'data',
  summary: 'Cash deposits in the 30 days before the reference date far above the earlier months. The reference is the application date when the upload carried one, otherwise the UPLOAD TIME.',
  requires: 'The statement reaches into the 30 days before the reference date (application date, or upload time).',
  signals: {
    CASH_DEPOSIT_SURGE: {
      title: 'Cash deposits surged shortly before the reference date (application date, or upload time)',
      check: 'Check the source of the cash deposits named in the evidence; evidence.reference_kind says whether the reference date is the application date or the upload time.',
      benign: ['Cash from the sale of an asset or a business\'s cash sales.', 'A gift or a family contribution.', 'The statement was uploaded long after it was generated and no application date was sent, so the window is not the time of any application.'],
      severity_rule: 'medium; high when the window holds at least 4 deposits and at least 5 times the earlier monthly average (which is above zero).',
    },
  },
  run(input, emit) {
    const rows = input.rows
    if (!rows.length) return 'NO_ROWS'
    const ref = dayNo(input.referenceTime.slice(0, 10))
    const from = ref - M.cashSurge.windowDays
    if (dayNo(rows[rows.length - 1].date) < from) return 'WINDOW_NOT_COVERED'
    const cash = rows.filter(r => isCredit(r) && hasFlag(r, 'cash_deposit'))
    const inWin = cash.filter(r => dayNo(r.date) >= from && dayNo(r.date) <= ref)
    const earlier = cash.filter(r => dayNo(r.date) < from)
    const spanDays = Math.max(M.cashSurge.windowDays, from - dayNo(rows[0].date))
    const monthlyBase = (sum(earlier.map(r => r.creditPaise!)) / spanDays) * M.cashSurge.windowDays
    const total = sum(inWin.map(r => r.creditPaise!))
    if (inWin.length < M.cashSurge.minDeposits || total < M.cashSurge.minTotalPaise || total < M.cashSurge.multiple * monthlyBase) return
    emit('CASH_DEPOSIT_SURGE', inWin.length >= 4 && monthlyBase > 0 && total >= 5 * monthlyBase ? 'high' : 'medium', {
      reference_kind: input.referenceKind ?? 'upload_time', reference_date: input.referenceTime.slice(0, 10), window_start: new Date(from * 86_400_000).toISOString().slice(0, 10),
      deposits: inWin.length, deposits_paise: total, earlier_monthly_average_paise: Math.round(monthlyBase), row_ids: cap(inWin.map(r => r.id)),
    }, `${inWin.length} cash deposits in the 30 days before the reference date (${input.referenceKind === 'application_date' ? 'the application date' : 'the upload time'}) total much more than the earlier monthly average.`)
  },
})
