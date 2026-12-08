import { STATEMENT_INTEGRITY_METHODOLOGY as M } from './methodology.js'
import { SEVERITIES, type Detector, type DetectorRun, type IntegritySignal, type IntegritySummary, type OverallLevel, type Severity } from './types.js'

const RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3 }

export const LEVEL_RULE = `any high signal: review_strongly_suggested; otherwise any medium signal, or ${M.level.lowCountForReview} or more low signals: review_suggested; otherwise clear. ` +
  '"clear" means no signal reached the threshold. It is not a statement that the document is genuine.'

export function overallLevel(counts: Record<Severity, number>): OverallLevel {
  if (counts.high > 0) return 'review_strongly_suggested'
  if (counts.medium > 0 || counts.low >= M.level.lowCountForReview) return 'review_suggested'
  return 'clear'
}

export function summarise(signals: IntegritySignal[], runs: DetectorRun[], detectors: Detector[]): IntegritySummary {
  const counts = Object.fromEntries(SEVERITIES.map(s => [s, 0])) as Record<Severity, number>
  for (const s of signals) counts[s.severity]++
  const order = new Map(detectors.map((d, i) => [d.id, i]))
  const ranked = [...signals].sort((a, b) => RANK[b.severity] - RANK[a.severity] || (order.get(a.detector) ?? 0) - (order.get(b.detector) ?? 0))
  const seen = new Set<string>()
  const checklist: { signal_code: string; check: string }[] = []
  for (const s of ranked) {
    if (seen.has(s.signal_code)) continue
    seen.add(s.signal_code)
    const check = detectors.find(d => d.id === s.detector)?.signals[s.signal_code]?.check
    if (check && checklist.length < M.level.maxChecklist) checklist.push({ signal_code: s.signal_code, check })
  }
  const evaluated = runs.filter(r => r.status === 'evaluated').length
  return {
    overall_level: overallLevel(counts), rule: LEVEL_RULE, counts_by_severity: counts, signal_count: signals.length,
    top_signals: ranked.slice(0, M.level.topSignals).map(s => ({ signal_code: s.signal_code, severity: s.severity, detector: s.detector, explanation: s.explanation })),
    what_to_check_manually: checklist,
    detectors_evaluated: evaluated, detectors_not_evaluated: runs.length - evaluated, limited_coverage: evaluated < runs.length / 2,
    notice: 'These are risk signals for human review, not conclusions. Each signal lists innocent causes that produce the same pattern. No decision is made or implied.',
  }
}
