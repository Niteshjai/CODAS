import { createHash } from 'node:crypto'
import type { IntegritySignal } from '../integrity/types.js'

// A stable key per integrity signal INSTANCE (Phase 5): a hash of detector + signal code + the row ids in
// its evidence (any UUID found in it, sorted). Signals without row ids (page and document level) hash the
// whole evidence instead, which is deterministic. The key survives a recomputation of the same statement
// (rows keep their ids), so a reviewer's outcome stays attached to the signal it was given for. Pure: no I/O.
// The stored integrity result is NOT changed: keys are derived on read, so the methodology version stays.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function collectIds(v: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6) return
  if (typeof v === 'string') { if (UUID.test(v)) out.add(v.toLowerCase()); return }
  if (Array.isArray(v)) { for (const x of v) collectIds(x, out, depth + 1); return }
  if (v && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) collectIds(x, out, depth + 1)
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${k}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v)
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)

export function baseSignalKey(s: Pick<IntegritySignal, 'detector' | 'signal_code' | 'evidence'>): string {
  const ids = new Set<string>()
  collectIds(s.evidence, ids)
  const basis = ids.size ? [...ids].sort().join(',') : canonical(s.evidence)
  return hash(`${s.detector}|${s.signal_code}|${basis}`)
}

/** Keys for every signal of a result, in order; two signals that would share a key get an ordinal so keys stay unique. */
export function signalKeys(signals: Pick<IntegritySignal, 'detector' | 'signal_code' | 'evidence'>[]): string[] {
  const seen = new Map<string, number>()
  return signals.map(s => {
    const base = baseSignalKey(s)
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    return n === 0 ? base : hash(`${base}#${n}`)
  })
}
