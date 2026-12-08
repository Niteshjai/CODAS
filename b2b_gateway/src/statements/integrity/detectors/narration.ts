import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { FICTIONAL_BANK_IDS, FICTIONAL_NARRATION_EXPECTATION } from '../expectations.js'
import type { IntegrityRow } from '../types.js'
import { cap, r2 } from './util.js'

const NAMES: Record<string, string> = { '-': 'hyphen', '/': 'slash', '*': 'asterisk', '|': 'pipe', ':': 'colon', '.': 'dot', '~': 'tilde', '_': 'underscore', space: 'space' }
const formatOf = (r: IntegrityRow): string => `${NAMES[r.shape!.delimiter] ?? 'other'}${r.shape!.modePrefixed ? '_prefixed' : ''}`

/** Longest runs of consecutive rows (in one mode) whose format differs from the baseline. */
function deviantRun(seq: IntegrityRow[], baselineOk: (f: string) => boolean): { rows: IntegrityRow[]; count: number } {
  let best: IntegrityRow[] = []
  let cur: IntegrityRow[] = []
  let curFormat = ''
  for (const r of seq) {
    const f = formatOf(r)
    if (baselineOk(f)) { cur = []; curFormat = ''; continue }
    if (f !== curFormat) { cur = []; curFormat = f }
    cur.push(r)
    if (cur.length > best.length) best = [...cur]
  }
  return { rows: best, count: seq.filter(r => !baselineOk(formatOf(r))).length }
}

export const narrationFormat = defineDetector({
  id: 'narration_format', version: '1.0.0', group: 'data',
  summary: 'The format of narrations of one mode (delimiter, mode prefix) changes within the statement, or differs from the fictional template\'s expectation.',
  requires: `Narration shapes (computed from the stored narrations) and at least ${M.narration.minRowsPerMode} rows of one mode. Shapes are compared, never narration text.`,
  signals: {
    NARRATION_FORMAT_SHIFT: {
      title: 'Narrations of one mode change format within the statement',
      check: 'Look at the rows named in the evidence next to rows of the same mode before and after them: is the wording structure the same?',
      benign: ['The bank changed its narration format during the period (a system migration).', 'Different channels of the same mode format narrations differently (UPI collect vs pay).', 'The statement joins two accounts or two exports.'],
      severity_rule: 'medium when the differing rows are at least 25% of the mode\'s rows, otherwise low.',
    },
  },
  run(input, emit) {
    const withShape = input.rows.filter(r => r.shape && r.mode !== 'OTHER')
    if (!withShape.length) return 'NARRATION_SHAPES_UNAVAILABLE'
    const fictional = input.bankId !== null && FICTIONAL_BANK_IDS.includes(input.bankId)
    const modes = [...new Set(withShape.map(r => r.mode))]
    let evaluated = 0
    const hits: { mode: string; basis: string; run: IntegrityRow[]; count: number; total: number; dominant: string | null }[] = []
    for (const mode of modes) {
      const seq = withShape.filter(r => r.mode === mode)
      if (seq.length < M.narration.minRowsPerMode) continue
      evaluated++
      const expected = fictional ? FICTIONAL_NARRATION_EXPECTATION[mode] : undefined
      let ok: (f: string) => boolean
      let dominant: string | null = null
      let basis = 'template_expectation'
      if (expected) {
        const want = `${NAMES[expected.delimiter] ?? 'other'}${expected.prefixed ? '_prefixed' : ''}`
        ok = f => f === want
        dominant = want
      } else {
        basis = 'within_statement'
        const counts = new Map<string, number>()
        for (const r of seq) counts.set(formatOf(r), (counts.get(formatOf(r)) ?? 0) + 1)
        const [top, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
        if (n / seq.length < M.narration.dominantShare) continue
        ok = f => f === top
        dominant = top
      }
      const { rows: run, count } = deviantRun(seq, ok)
      const minRun = expected ? M.narration.expectedMinMismatches : M.narration.minDeviants
      if (run.length >= minRun && run.length / seq.length >= (expected ? M.narration.expectedMismatchShare : M.narration.rareShare * 0.75)) hits.push({ mode, basis, run, count, total: seq.length, dominant })
    }
    if (!evaluated) return 'TOO_FEW_ROWS_PER_MODE'
    for (const h of hits) {
      const share = h.run.length / h.total
      emit('NARRATION_FORMAT_SHIFT', share >= 0.25 ? 'medium' : 'low', {
        mode: h.mode, basis: h.basis, expected_format: h.dominant, differing_format: h.run[0].shape ? `${NAMES[h.run[0].shape.delimiter] ?? 'other'}${h.run[0].shape.modePrefixed ? '_prefixed' : ''}` : null,
        run_rows: h.run.length, differing_rows: h.count, mode_rows: h.total, share: r2(share), row_ids: cap(h.run.map(r => r.id)),
      }, `${h.run.length} consecutive ${h.mode} rows are formatted differently from the other ${h.mode} rows.`)
    }
  },
})
