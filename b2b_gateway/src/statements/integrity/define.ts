import type { Detector, DetectorOutcome, IntegritySignal, IntegrityInput, Severity, SignalSpec } from './types.js'

// Helpers to define a detector: it declares its signals (with check text and benign causes) once,
// and `emit` builds a complete signal from the declaration, so no signal can be created without
// its benign causes and explanation.

export type Emit = (code: string, severity: Severity, evidence: Record<string, unknown>, explanation: string) => void

export interface DetectorSpec {
  id: string
  version: string
  group: 'pdf' | 'data'
  summary: string
  requires: string
  signals: Record<string, SignalSpec>
  /** Return a string to report "not evaluated" with that reason; otherwise emit signals. */
  run(input: IntegrityInput, emit: Emit): string | void
}

export function defineDetector(spec: DetectorSpec): Detector {
  return {
    id: spec.id, version: spec.version, group: spec.group, summary: spec.summary, requires: spec.requires, signals: spec.signals,
    run(input): DetectorOutcome {
      const signals: IntegritySignal[] = []
      const emit: Emit = (code, severity, evidence, explanation) => {
        const s = spec.signals[code]
        if (!s) throw new Error('UNDECLARED_SIGNAL')
        signals.push({ signal_code: code, severity, evidence, explanation, possible_benign_causes: [...s.benign], detector: spec.id, detector_version: spec.version })
      }
      const reason = spec.run(input, emit)
      return typeof reason === 'string' ? { notEvaluated: reason } : { signals }
    },
  }
}

// ---- evidence rules ---------------------------------------------------------------------------

/** A string in evidence is a single token: an id, a date, a code, a short hash. No spaces, so no sentence or name fits. */
const TOKEN = /^[A-Za-z0-9_.:+\-/]{1,64}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

/** True when `evidence` holds only numbers, booleans, null, single-token strings, and arrays / objects of those. */
export function evidenceIsClean(v: unknown, depth = 0): boolean {
  if (depth > 6) return false
  if (v === null || typeof v === 'boolean') return true
  if (typeof v === 'number') return Number.isFinite(v)
  if (typeof v === 'string') return TOKEN.test(v) || ISO_TIME.test(v)
  if (Array.isArray(v)) return v.length <= 100 && v.every(x => evidenceIsClean(x, depth + 1))
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).every(([k, x]) => /^[a-z][a-z0-9_]{0,40}$/.test(k) && evidenceIsClean(x, depth + 1))
  return false
}
