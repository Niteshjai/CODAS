import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { cap, isOtherCredit, r2 } from './util.js'

export const templatedAmounts = defineDetector({
  id: 'templated_amounts', version: '1.0.0', group: 'data',
  summary: 'Many non-recurring credits of exactly the same amount from different counterparties, or credits that are almost all round numbers.',
  requires: `At least ${M.templated.roundMinCredits} non-recurring credits (salary, interest, refunds, recurring items and own-account transfers are left out).`,
  signals: {
    REPEATED_AMOUNT_PATTERN: {
      title: 'The same exact credit amount arrives from many different counterparties',
      check: 'Check whether the credits named in the evidence are real, separate receipts.',
      benign: ['A fixed price or fee (a subscription, a ticket, a fixed rent for several flats).', 'A business with a standard invoice amount.'],
      severity_rule: 'low, medium when 8 or more different counterparties share the amount.',
    },
    ROUND_AMOUNT_PATTERN: {
      title: 'Almost all non-recurring credits are round numbers',
      check: 'Check whether the round credits are real receipts; real receipts usually include odd amounts.',
      benign: ['Gifts, family support and rent are often round.', 'A business that quotes in round figures.'],
      severity_rule: 'low.',
    },
  },
  run(input, emit) {
    const credits = input.rows.filter(isOtherCredit)
    if (credits.length < M.templated.roundMinCredits) return 'TOO_FEW_CREDITS'
    const byAmount = new Map<number, typeof credits>()
    for (const c of credits) { const g = byAmount.get(c.creditPaise!); if (g) g.push(c); else byAmount.set(c.creditPaise!, [c]) }
    let widest: { amount: number; rows: typeof credits; cps: number } | null = null
    for (const [amount, g] of byAmount) {
      if (amount < M.templated.repeatedMinAmountPaise || g.length < M.templated.repeatedMinRows) continue
      const cps = new Set(g.map(r => r.counterpartyHash ?? r.id)).size
      if (cps >= M.templated.repeatedMinCounterparties && (!widest || cps > widest.cps)) widest = { amount, rows: g, cps }
    }
    if (widest) {
      emit('REPEATED_AMOUNT_PATTERN', widest.cps >= 8 ? 'medium' : 'low', { amount_paise: widest.amount, rows: widest.rows.length, distinct_counterparties: widest.cps, row_ids: cap(widest.rows.map(r => r.id)) },
        `${widest.rows.length} credits of exactly the same amount arrive from ${widest.cps} different counterparties.`)
    }
    const round = credits.filter(c => c.creditPaise! % M.templated.roundUnitPaise === 0)
    const share = round.length / credits.length
    if (share >= M.templated.roundShare) {
      emit('ROUND_AMOUNT_PATTERN', 'low', { credits_considered: credits.length, round_credits: round.length, round_share: r2(share), round_unit_paise: M.templated.roundUnitPaise, row_ids: cap(round.map(r => r.id)) },
        `${round.length} of ${credits.length} non-recurring credits are exact multiples of a round unit.`)
    }
  },
})
