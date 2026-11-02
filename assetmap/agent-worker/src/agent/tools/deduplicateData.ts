import type { Queryable } from '../../db/types'
import { CanonicalAsset, withComputedGainLoss } from '../schemas/canonicalAsset'
import { opaqueRef } from '../../utils/sanitize'

export async function deduplicateDataTool(
  db: Queryable,
  userId: string,
  assets: CanonicalAsset[],
  runId: string
): Promise<CanonicalAsset[]> {

  const seen    = new Map<string, CanonicalAsset>()
  const noHash: CanonicalAsset[] = []

  for (const asset of assets) {
    const hash = asset.dedupHash
    if (!hash) { noHash.push(asset); continue }

    const existing = seen.get(hash)
    if (!existing) {
      seen.set(hash, asset)
      continue
    }

    const sameSource = existing.primarySource === asset.primarySource
    seen.set(hash, mergeAssets(existing, asset))

    await db.query(`
      INSERT INTO asset_dedup_log (
        run_id, user_id, duplicate_source,
        duplicate_ref, merge_strategy, merged_fields
      ) VALUES ($1,$2,$3,$4,$5,$6)
    `, [
      runId, userId,
      asset.primarySource,
      duplicateRef(userId, asset),
      sameSource ? 'merge_keep_newest' : 'merge_keep_higher_value',
      sameSource ? ['sourceRecordIds'] : ['currentValuePaise', 'investedValuePaise', 'secondarySources'],
    ])
  }

  return [...seen.values(), ...noHash]
}

/**
 * duplicate_ref is a plaintext column: use the record's own source id, which the
 * normalisers make opaque (sha-based for setu_aa / iepf / epfo / irdai, row uuid for
 * land), or a hash when there is none. Never an account, folio or policy number.
 */
function duplicateRef(userId: string, asset: CanonicalAsset): string {
  const id = asset.sourceRecordIds?.[asset.primarySource]
  return id ? String(id).slice(0, 200) : opaqueRef(userId, asset.primarySource, asset.dedupHash ?? 'unknown')
}

function mergeAssets(
  primary: CanonicalAsset,
  secondary: CanonicalAsset
): CanonicalAsset {
  // Same source twice (e.g. one account under two AA consents): loaders return the
  // newest record first, so keep the first record's valuation — a higher value from an
  // older, no-longer-refreshed record is stale. Across different sources, keep the
  // valuation from whichever record reports the higher value, and take its
  // invested/gain figures with it so gain/loss stays consistent.
  const valueFrom = primary.primarySource === secondary.primarySource
    ? primary
    : secondary.currentValuePaise > primary.currentValuePaise ? secondary : primary

  const secondarySources = [...new Set([
    ...primary.secondarySources,
    secondary.primarySource,
    ...secondary.secondarySources,
  ])].filter(s => s !== primary.primarySource)

  return withComputedGainLoss({
    ...primary,
    currentValuePaise:  valueFrom.currentValuePaise,
    investedValuePaise: valueFrom.investedValuePaise,
    gainLossPaise:      valueFrom.gainLossPaise,
    gainLossPct:        valueFrom.gainLossPct,
    valuationDate:      valueFrom.valuationDate ?? primary.valuationDate,

    secondarySources,
    sourceRecordIds: {
      ...secondary.sourceRecordIds,
      ...primary.sourceRecordIds,
    },

    // Prefer non-null fields from either record
    institutionName: primary.institutionName ?? secondary.institutionName,
    accountRef:      primary.accountRef ?? secondary.accountRef,
    policyNumber:    primary.policyNumber ?? secondary.policyNumber,
    folioNumber:     primary.folioNumber ?? secondary.folioNumber,
    hasNominee:      primary.hasNominee ?? secondary.hasNominee,
    nomineeName:     primary.nomineeName ?? secondary.nomineeName,
    maturityDate:    primary.maturityDate ?? secondary.maturityDate,
    openedDate:      primary.openedDate ?? secondary.openedDate,
    lastTransactionDate: primary.lastTransactionDate ?? secondary.lastTransactionDate,
    documentAvailable:
      primary.documentAvailable || secondary.documentAvailable,
    digilockerUri:   primary.digilockerUri ?? secondary.digilockerUri,
  })
}
