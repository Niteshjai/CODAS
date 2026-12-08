import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { cap, dayNo, hasFlag, isCredit, saturdayNumber, weekday } from './util.js'

export const dateOrder = defineDetector({
  id: 'date_order', version: '1.0.0', group: 'data',
  summary: 'Transaction dates must not go backwards from one row to the next.',
  requires: 'At least 2 rows.',
  signals: {
    DATE_ORDER_VIOLATION: {
      title: 'Rows are not in date order',
      check: 'Look at the rows named in the evidence and the rows around them on the source document.',
      benign: ['The bank lists rows by posting order while the transaction date can be earlier.', 'Several statements were joined in one file.'],
      severity_rule: `low for ${M.dates.orderLowMax} row, medium up to ${M.dates.orderMediumMax} rows, high above.`,
    },
  },
  run(input, emit) {
    const rows = input.rows
    if (rows.length < 2) return 'TOO_FEW_ROWS'
    const bad: { id: string; days: number }[] = []
    for (let i = 1; i < rows.length; i++) {
      const back = dayNo(rows[i - 1].date) - dayNo(rows[i].date)
      if (back > M.dates.orderToleranceDays) bad.push({ id: rows[i].id, days: back })
    }
    if (!bad.length) return
    const sev = bad.length <= M.dates.orderLowMax ? 'low' : bad.length <= M.dates.orderMediumMax ? 'medium' : 'high'
    emit('DATE_ORDER_VIOLATION', sev, { out_of_order_rows: bad.length, row_ids: cap(bad.map(b => b.id)), largest_step_back_days: Math.max(...bad.map(b => b.days)) },
      `${bad.length} row${bad.length === 1 ? ' is' : 's are'} dated earlier than the row before ${bad.length === 1 ? 'it' : 'them'}.`)
  },
})

export const dateValidity = defineDetector({
  id: 'date_validity', version: '1.1.0', group: 'data',
  summary: 'Dates later than the reference date (the application date, or the upload time), dates that do not exist, dates outside the stated period.',
  requires: 'At least 1 row or 1 unreadable row.',
  signals: {
    DATE_AFTER_UPLOAD: {
      title: 'A transaction is dated after the statement was uploaded',
      check: 'Check the dates of the rows named in the evidence against the reference date (evidence.reference_kind) and the period.',
      benign: ['A date was read in the wrong format (day and month swapped).', 'The upload clock or the statement\'s date is wrong by a day.', 'A scheduled, future-dated entry the bank prints.'],
      severity_rule: 'medium for 1 to 2 rows, high for 3 or more.',
    },
    DATE_IMPOSSIBLE: {
      title: 'A row has a date that does not exist or is out of range',
      check: 'Check the rows at the positions named in the evidence on the source document.',
      benign: ['The date text was damaged by the export or by text extraction.', 'A two-digit year was read in the wrong century.'],
      severity_rule: 'medium.',
    },
    DATE_OUTSIDE_PERIOD: {
      title: 'Transactions are dated outside the stated statement period',
      check: 'Compare the stated period with the dates of the rows named in the evidence.',
      benign: ['The statement lists back-valued or carried-forward entries.', 'The period was read from a header that states a different range.'],
      severity_rule: 'low.',
    },
  },
  run(input, emit) {
    const rows = input.rows
    const impossible = input.rejections.filter(r => r.code === 'INVALID_DATE' || r.code === 'DATE_OUT_OF_RANGE')
    if (!rows.length && !impossible.length) return 'NO_ROWS'
    const ref = dayNo(input.referenceTime.slice(0, 10))
    const future = rows.filter(r => dayNo(r.date) - ref > M.dates.futureToleranceDays)
    if (future.length) {
      emit('DATE_AFTER_UPLOAD', future.length <= 2 ? 'medium' : 'high', {
        reference_kind: input.referenceKind ?? 'upload_time', reference_date: input.referenceTime.slice(0, 10), rows: future.length, row_ids: cap(future.map(r => r.id)),
        latest_date: future.reduce((m, r) => (r.date > m ? r.date : m), future[0].date), days_after_upload_max: Math.max(...future.map(r => dayNo(r.date) - ref)),
      }, `${future.length} row${future.length === 1 ? ' is' : 's are'} dated after ${input.referenceKind === 'application_date' ? 'the application date' : 'the day the statement was uploaded'}.`)
    }
    if (impossible.length) {
      emit('DATE_IMPOSSIBLE', 'medium', {
        rows: impossible.length, invalid_date_rows: impossible.filter(r => r.code === 'INVALID_DATE').length, out_of_range_rows: impossible.filter(r => r.code === 'DATE_OUT_OF_RANGE').length,
        positions: cap(impossible.map(r => ({ page_no: r.pageNo, row_no: r.rowNo }))),
      }, `${impossible.length} row${impossible.length === 1 ? ' has' : 's have'} a date that does not exist or lies outside the accepted range, and could not be read.`)
    }
    if (input.periodStart && input.periodEnd) {
      const lo = dayNo(input.periodStart) - M.dates.outsidePeriodToleranceDays
      const hi = dayNo(input.periodEnd) + M.dates.outsidePeriodToleranceDays
      const out = rows.filter(r => dayNo(r.date) < lo || dayNo(r.date) > hi)
      if (out.length) emit('DATE_OUTSIDE_PERIOD', 'low', { period_start: input.periodStart, period_end: input.periodEnd, rows: out.length, row_ids: cap(out.map(r => r.id)) },
        `${out.length} row${out.length === 1 ? ' is' : 's are'} dated outside the stated statement period.`)
    }
  },
})

export const chequeHoliday = defineDetector({
  id: 'cheque_clearing_day', version: '1.0.0', group: 'data',
  summary: 'Cheque credits dated on a Sunday, on the 2nd or 4th Saturday, or on a configured non-banking day.',
  requires: 'At least 1 row. Only what can be verified offline is checked: any other holiday list is an input that starts empty.',
  signals: {
    CHEQUE_CLEARING_NON_BANKING_DAY: {
      title: 'A cheque is shown as credited on a day banks do not normally clear cheques',
      check: 'Check the date of the cheque credit against the bank\'s own record of that day.',
      benign: ['The bank dates the entry by value date or by the next business day.', 'A special clearing arrangement or an in-house cheque.', 'The date was read wrongly.'],
      severity_rule: `medium for 1 to ${M.holidays.mediumMaxRows} rows, high above.`,
    },
  },
  run(input, emit) {
    if (!input.rows.length) return 'NO_ROWS'
    const listed = new Set(input.extraHolidays)
    const hits: { id: string; date: string; reason: string }[] = []
    for (const r of input.rows) {
      if (!isCredit(r) || !(hasFlag(r, 'cheque') || r.mode === 'CHEQUE')) continue
      const wd = weekday(r.date)
      const reason = wd === 0 ? 'sunday' : wd === 6 && (M.holidays.nonBankingSaturdays as readonly number[]).includes(saturdayNumber(r.date)) ? `saturday_${saturdayNumber(r.date)}` : listed.has(r.date) ? 'listed_holiday' : null
      if (reason) hits.push({ id: r.id, date: r.date, reason })
    }
    if (!hits.length) return
    emit('CHEQUE_CLEARING_NON_BANKING_DAY', hits.length <= M.holidays.mediumMaxRows ? 'medium' : 'high', {
      rows: hits.length, row_ids: cap(hits.map(h => h.id)), dates: cap(hits.map(h => h.date)), reasons: cap(hits.map(h => h.reason)), configured_holidays: listed.size,
    }, `${hits.length} cheque credit${hits.length === 1 ? ' is' : 's are'} dated on a Sunday, a 2nd or 4th Saturday or a configured non-banking day.`)
  },
})
