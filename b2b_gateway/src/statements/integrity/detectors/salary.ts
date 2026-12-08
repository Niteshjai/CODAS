import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { cap, median, r2 } from './util.js'

export const salaryPattern = defineDetector({
  id: 'salary_pattern', version: '1.0.0', group: 'data',
  summary: 'Salary credits (as Phase 2 detected them) that jump out of the payer\'s other months, or that are identical to the paise on the same day of every month.',
  requires: 'The Phase 2 analysis with a detected salary payer that has credits in at least 3 months.',
  signals: {
    SALARY_AMOUNT_SPIKE: {
      title: 'A salary credit is much larger than the same payer\'s other months',
      check: 'Check the credit named in the evidence against the payslip or the employer; ask what it was for.',
      benign: ['A bonus, arrears, a leave encashment or a settlement.', 'A change of salary (a raise or a new job) from that month on.'],
      severity_rule: `medium from ${M.salary.spikeMultiple} times the median of the other months, high from 4 times.`,
    },
    SALARY_TOO_REGULAR: {
      title: 'Salary credits are identical to the paise and arrive on the same day every month',
      check: 'Compare with the payslips: do they show the same fixed amount?',
      benign: ['Many employers pay a fixed amount on a fixed day; this is common.', 'A pension or a retainer.'],
      severity_rule: 'low.',
    },
  },
  run(input, emit) {
    if (!input.salaryGroups) return 'ANALYSIS_UNAVAILABLE'
    if (!input.salaryGroups.length) return 'NO_SALARY_DETECTED'
    const byId = new Map(input.rows.map(r => [r.id, r]))
    let usable = 0
    for (const g of input.salaryGroups) {
      const credits = g.transactionIds.map(id => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r && r.creditPaise))
      const months = new Set(credits.map(r => r.date.slice(0, 7)))
      if (months.size < M.salary.spikeMinMonths) continue
      usable++
      for (const c of credits) {
        const others = credits.filter(o => o.id !== c.id).map(o => o.creditPaise!)
        const med = median(others)
        if (med > 0 && c.creditPaise! >= M.salary.spikeMultiple * med) {
          const ratio = c.creditPaise! / med
          emit('SALARY_AMOUNT_SPIKE', ratio >= 4 ? 'high' : 'medium', { row_id: c.id, date: c.date, amount_paise: c.creditPaise, median_other_months_paise: Math.round(med), ratio: r2(ratio), payer_ref: g.payerRef, months: months.size },
            `A salary credit is ${r2(ratio)} times the median of the same payer's other months.`)
        }
      }
      if (months.size >= M.salary.regularMinMonths) {
        const amounts = new Set(credits.map(r => r.creditPaise))
        const days = new Set(credits.map(r => Number(r.date.slice(8, 10))))
        if (amounts.size === 1 && days.size === 1) {
          emit('SALARY_TOO_REGULAR', 'low', { payer_ref: g.payerRef, months: months.size, amount_paise: credits[0].creditPaise, day_of_month: [...days][0], row_ids: cap(credits.map(r => r.id)) },
            `${months.size} salary credits are identical to the paise and arrive on the same day of the month.`)
        }
      }
    }
    if (!usable) return 'SALARY_PAYER_SEEN_IN_TOO_FEW_MONTHS'
  },
})
