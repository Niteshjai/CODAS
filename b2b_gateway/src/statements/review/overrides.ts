import type { ClassifiedTransaction } from '../store.js'

// Reviewer overrides (Phase 5), applied as INPUTS to the analysis: the stored classification of a row is never
// changed, so the original is always visible and an override can be reverted. Pure: no I/O, no clock.
//
//   reclassify      a new category (subcategory, group) for the row
//   non_income      a credit is not income (excluded from every income measure)
//   confirm_income  a credit labelled by the AI tier or left unsettled is confirmed as income: the Phase 2
//                   rule that such credits are never verified income without a reviewer is satisfied
//   own_transfer    the row is a transfer between the holder's own accounts
//   revert          withdraws the row's earlier override
// Per row the LATEST override wins; a revert leaves no active override.

export const OVERRIDE_KINDS = ['reclassify', 'non_income', 'confirm_income', 'own_transfer', 'revert'] as const
export type OverrideKind = typeof OVERRIDE_KINDS[number]

export interface OverrideRecord {
  id: string
  transactionId: string
  kind: OverrideKind
  category: string | null
  subcategory: string | null
  categoryGroup: 'expense' | 'revenue' | 'transfer' | 'ignore' | null
  createdAt: string
}

/** The effective override per row from the append-only history (oldest first). */
export function activeOverrides(history: OverrideRecord[]): Map<string, OverrideRecord> {
  const latest = new Map<string, OverrideRecord>()
  for (const o of history) latest.set(o.transactionId, o)
  for (const [k, o] of latest) if (o.kind === 'revert') latest.delete(k)
  return latest
}

export const NON_INCOME_CATEGORY = 'NON_INCOME'
const INCOME_FLAGS = new Set(['interest_credit', 'rent_hint'])

export function applyOverrides<T extends ClassifiedTransaction>(rows: T[], active: Map<string, OverrideRecord>): T[] {
  if (!active.size) return rows
  return rows.map(r => {
    const o = active.get(r.id)
    if (!o) return r
    const base = { ...r, classifiedBy: 'reviewer' as const, needsReview: false, confidence: 100 }
    switch (o.kind) {
      case 'reclassify':
      case 'confirm_income':
        return { ...base, category: o.category, subcategory: o.subcategory ?? '', categoryGroup: o.categoryGroup }
      case 'non_income':
        return { ...base, category: NON_INCOME_CATEGORY, subcategory: 'Marked as not income', categoryGroup: 'ignore' as const, flags: r.flags.filter(f => !INCOME_FLAGS.has(f)) }
      case 'own_transfer':
        return { ...base, flags: r.flags.includes('own_transfer') ? r.flags : [...r.flags, 'own_transfer'] }
      default:
        return r
    }
  })
}
