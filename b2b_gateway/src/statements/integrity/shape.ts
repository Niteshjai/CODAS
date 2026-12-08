import { createHash } from 'node:crypto'
import type { NarrationShape } from './types.js'

// The shape of a narration: its delimiter, how many delimited segments it has, whether the last
// segment is numeric, alphabetic or mixed, and whether it starts with its mode word and the
// delimiter. Computed from the narration in memory and dropped: only the structure and a short hash
// of it survive. No word, name or number of the narration is part of a shape.

const DELIMS = ['-', '/', '*', '|', ':', '.', '~', '_']

export function narrationShape(narration: string, mode: string | null): NarrationShape | null {
  const n = narration.trim()
  if (!n) return null
  let delimiter = ' '
  let best = 0
  for (const d of DELIMS) {
    const count = n.split(d).length - 1
    if (count > best) { best = count; delimiter = d }
  }
  const parts = delimiter === ' ' ? n.split(/\s+/) : n.split(delimiter).map(s => s.trim()).filter(Boolean)
  const last = parts[parts.length - 1] ?? ''
  const tail: NarrationShape['tail'] = /^\d+$/.test(last) ? 'N' : /\d/.test(last) ? 'M' : 'W'
  const modePrefixed = Boolean(mode) && mode !== 'OTHER' && delimiter !== ' ' && n.toUpperCase().startsWith(`${mode}${delimiter}`)
  const segments = Math.min(parts.length, 9)
  const raw = `${delimiter === ' ' ? 'sp' : delimiter}|${segments}|${tail}|${modePrefixed ? 'p' : 'n'}`
  return { key: createHash('sha256').update(raw).digest('hex').slice(0, 8), delimiter: delimiter === ' ' ? 'space' : delimiter, segments, tail, modePrefixed }
}
