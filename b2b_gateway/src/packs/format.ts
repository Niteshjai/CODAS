// Shared helpers for pack outputs and LLM facts.

/** Rupees as words-ish text: "Rs 42,300", "Rs 12.5 lakh", "Rs 4.8 crore". Rounded: used in narratives and LLM facts (no long digit runs). */
export function inrText(n: number): string {
  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (abs >= 1e7) return `${sign}Rs ${(abs / 1e7).toFixed(abs >= 1e9 ? 0 : 1)} crore`
  if (abs >= 1e5) return `${sign}Rs ${(abs / 1e5).toFixed(1)} lakh`
  return `${sign}Rs ${Math.round(abs).toLocaleString('en-IN')}`
}

export const pct = (ratio: number) => `${Math.round(ratio * 100)}%`
export const round2 = (n: number) => Math.round(n * 100) / 100

/** Monthly instalment for a loan (reducing balance). */
export function emiFor(principal: number, annualRatePct: number, months: number): number {
  const r = annualRatePct / 1200
  if (r === 0) return principal / months
  return (principal * r * (1 + r) ** months) / ((1 + r) ** months - 1)
}

export interface HoldingLike {
  id: string
  data_scope: string
  asset_type: string
  institution_name: string | null
  masked_ref: string | null
  holding?: string
  nominee_status: 'registered' | 'not_registered' | 'unknown'
  current_value: string | number | null
  value_source: 'reported' | 'self_declared'
  valued_at: string | null
  attributes: Record<string, unknown>
}

export const valueOf = (h: HoldingLike) => (h.current_value === null ? 0 : Number(h.current_value))
export const attrNumber = (h: HoldingLike, k: string) => (typeof h.attributes[k] === 'number' ? (h.attributes[k] as number) : null)
