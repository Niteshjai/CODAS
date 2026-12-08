import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import type { IntegrityRow } from '../types.js'
import { cap, dayNo, hasFlag, isCredit, isDebit, r2, sum } from './util.js'

const excluded = (r: IntegrityRow): boolean => hasFlag(r, 'own_transfer') || hasFlag(r, 'recurring') || hasFlag(r, 'emi') || r.category === 'SALARY'

export const roundTrip = defineDetector({
  id: 'round_trip', version: '1.0.0', group: 'data',
  summary: 'A credit followed within days by a debit of almost the same amount.',
  requires: 'At least one credit and one debit above the minimum amount. Own-account transfers, salary and recurring items are left out.',
  signals: {
    ROUND_TRIP_PAIR: {
      title: 'A credit is followed shortly by a debit of almost the same amount',
      check: 'Look at the pairs named in the evidence: is the money passing through the account, and to whom does it go?',
      benign: ['A transfer between the holder\'s own accounts under different wording.', 'Money collected on behalf of someone and passed on (a deposit, shared expenses, a reimbursement).', 'A refund and a re-payment.'],
      severity_rule: `low when the pair has no common counterparty; medium when it does; high at ${M.roundTrip.highMinPairs} or more such pairs.`,
    },
  },
  run(input, emit) {
    const rows = input.rows
    const used = new Set<number>()
    const pairs: { c: IntegrityRow; d: IntegrityRow; same: boolean; days: number }[] = []
    let candidates = 0
    rows.forEach((c, i) => {
      if (!isCredit(c) || c.creditPaise! < M.roundTrip.minAmountPaise || excluded(c)) return
      candidates++
      for (let j = i + 1; j < rows.length; j++) {
        const d = rows[j]
        const days = dayNo(d.date) - dayNo(c.date)
        if (days > M.roundTrip.windowDays) break
        if (used.has(j) || !isDebit(d) || excluded(d)) continue
        if (Math.abs(d.debitPaise! - c.creditPaise!) <= M.roundTrip.amountTolerance * c.creditPaise!) {
          used.add(j)
          pairs.push({ c, d, same: c.counterpartyHash !== null && c.counterpartyHash === d.counterpartyHash, days })
          break
        }
      }
    })
    if (!candidates) return 'NO_CREDITS_ABOVE_MINIMUM'
    if (!pairs.length) return
    const same = pairs.filter(p => p.same)
    const sev = same.length >= M.roundTrip.highMinPairs ? 'high' : same.length ? 'medium' : 'low'
    emit('ROUND_TRIP_PAIR', sev, {
      pairs: pairs.length, same_counterparty_pairs: same.length, window_days: M.roundTrip.windowDays,
      examples: cap(pairs.map(p => ({ credit_row_id: p.c.id, debit_row_id: p.d.id, credit_paise: p.c.creditPaise, debit_paise: p.d.debitPaise, days_apart: p.days, same_counterparty: p.same }))).slice(0, 10),
    }, `${pairs.length} credit${pairs.length === 1 ? ' is' : 's are'} followed within ${M.roundTrip.windowDays} days by a debit of almost the same amount.`)
  },
})

export const circularFlow = defineDetector({
  id: 'circular_flow', version: '1.0.0', group: 'data',
  summary: 'A small set of counterparties that both send and receive similar total amounts, alternating over time.',
  requires: 'Counterparty hashes on the rows (Phase 2 classification).',
  signals: {
    CIRCULAR_FLOW: {
      title: 'Money goes back and forth with a small set of counterparties',
      check: 'Look at the counterparties named in the evidence (by reference): what is the relationship, and is the movement explained?',
      benign: ['A family member or a business partner who pays and is paid regularly.', 'A joint household or a shared-expenses arrangement.', 'A wallet or a payment app that is credited and debited as an intermediary.'],
      severity_rule: 'medium; high when the circular amounts are at least 30% of all credits.',
    },
  },
  run(input, emit) {
    const rows = input.rows.filter(r => r.counterpartyHash && !excluded(r))
    if (!rows.length) return 'NO_COUNTERPARTIES'
    const by = new Map<string, { credits: IntegrityRow[]; debits: IntegrityRow[] }>()
    for (const r of rows) {
      const g = by.get(r.counterpartyHash!) ?? { credits: [], debits: [] }
      if (isCredit(r)) g.credits.push(r); else if (isDebit(r)) g.debits.push(r)
      by.set(r.counterpartyHash!, g)
    }
    const twoWay = [...by.entries()].filter(([, g]) => g.credits.length >= 1 && g.debits.length >= 1)
    if (twoWay.length < M.circular.minSet || twoWay.length > M.circular.maxSet) return
    const credits = twoWay.flatMap(([, g]) => g.credits)
    const debits = twoWay.flatMap(([, g]) => g.debits)
    if (credits.length < M.circular.minEachWay || debits.length < M.circular.minEachWay) return
    const cSum = sum(credits.map(r => r.creditPaise!))
    const dSum = sum(debits.map(r => r.debitPaise!))
    if (Math.min(cSum, dSum) < M.circular.minTotalPaise || Math.abs(cSum - dSum) / Math.max(cSum, dSum) > M.circular.balanceTolerance) return
    const ordered = [...credits, ...debits].sort((a, b) => dayNo(a.date) - dayNo(b.date))
    let switches = 0
    for (let i = 1; i < ordered.length; i++) if (isCredit(ordered[i]) !== isCredit(ordered[i - 1])) switches++
    if (switches < 3) return
    const allCredits = sum(input.rows.filter(isCredit).map(r => r.creditPaise!))
    const share = allCredits ? cSum / allCredits : 0
    emit('CIRCULAR_FLOW', share >= 0.3 ? 'high' : 'medium', {
      counterparties: twoWay.length, counterparty_refs: twoWay.map(([h]) => h.slice(0, 8)), credits: credits.length, debits: debits.length, credits_paise: cSum, debits_paise: dSum,
      direction_switches: switches, share_of_all_credits: r2(share), row_ids: cap(ordered.map(r => r.id)),
    }, `${twoWay.length} counterpart${twoWay.length === 1 ? 'y' : 'ies'} both send and receive similar total amounts, alternating over time.`)
  },
})
