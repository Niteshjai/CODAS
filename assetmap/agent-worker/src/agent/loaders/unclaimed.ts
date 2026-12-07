import { createHash } from 'crypto'
import { internalGet } from '../../internal/client'
import { decryptOptional } from '../../utils/encryption'
import { toNumber } from '../../utils/sanitize'

// ─────────────────────────────────────────────
// Unclaimed-assets loader (source key `iepf_epfo`)
//
// The backend owns the IEPF / EPFO / IRDAI searches (unclaimedAssets.runSearch,
// plan-gated) and stores each hit (legacy service, unclaimed_assets_found). The worker reads them
// through legacy's internal API (/internal/legacy/users/:id/unclaimed-assets, folio still encrypted). Every search
// inserts fresh rows, so the same holding appears once per search; this loader
// keeps the newest row per (source, company, folio). Claimed rows are left out
// (no longer unclaimed), as are the "check your PF balance manually" placeholders
// (amount 0, no folio).
// Output shape: { iepf: { records }, epfo: { accounts, pension }, irdai: { records } }
// for unclaimedNormaliser.
// ─────────────────────────────────────────────

/** Wire shape of legacy's /unclaimed-assets rows (newest first). */
interface UnclaimedRow {
  id:             string
  source:         string
  assetType:      string | null
  companyName:    string | null
  folioNumberEnc: string | null
  amountPaise:    string | null
  claimUrl:       string | null
  isClaimed:      boolean
  createdAt:      string
}

export interface UnclaimedLoadResult {
  success:  boolean
  error?:   string
  iepf:     { records: any[] }
  epfo:     { accounts: any[]; pension: any[] }
  irdai:    { records: any[] }
  metadata: { rows: number; kept: number; undecryptable: number }
}

async function defaultFetchRows(userId: string): Promise<UnclaimedRow[]> {
  const r = await internalGet<{ rows: UnclaimedRow[] }>('legacy', `users/${encodeURIComponent(userId)}/unclaimed-assets`, { onBehalfOf: userId })
  return r.rows
}

/** Opaque, stable per-holding reference (no folio/member id in plaintext columns). */
function stableRef(source: string, company: string, folio: string): string {
  return createHash('sha256').update(`${source}|${company.trim().toLowerCase()}|${folio.trim()}`).digest('hex').slice(0, 24)
}

export async function loadUnclaimed(
  _db: unknown, userId: string,
  fetchRows: (userId: string) => Promise<UnclaimedRow[]> = defaultFetchRows,
): Promise<UnclaimedLoadResult> {
  let rows: UnclaimedRow[]
  try {
    rows = await fetchRows(userId)
  } catch (err: any) {
    // Legacy unreachable or not configured: this source fails, the run ends 'partial' (nothing is deactivated)
    return {
      success: false, error: `Unclaimed findings unavailable: ${err?.message ?? 'unknown error'}`,
      iepf: { records: [] }, epfo: { accounts: [], pension: [] }, irdai: { records: [] },
      metadata: { rows: 0, kept: 0, undecryptable: 0 },
    }
  }
  const res = { rows }

  const out: UnclaimedLoadResult = {
    success: true,
    iepf:  { records: [] },
    epfo:  { accounts: [], pension: [] },
    irdai: { records: [] },
    metadata: { rows: res.rows.length, kept: 0, undecryptable: 0 },
  }

  const seen = new Set<string>()
  for (const row of res.rows) {
    let folio: string
    try {
      folio = decryptOptional(row.folioNumberEnc) ?? ''
    } catch {
      out.metadata.undecryptable++
      continue
    }

    const source  = String(row.source ?? '').toLowerCase()
    const company = row.companyName ?? ''
    const ref     = stableRef(source, company, folio)
    // Newest first, so the first row seen per holding wins (a later claim marks it claimed)
    if (seen.has(ref)) continue
    seen.add(ref)
    if (row.isClaimed) continue

    const amount = (toNumber(row.amountPaise) ?? 0) / 100
    if (amount <= 0 && !folio) continue // manual-check placeholder, not an asset

    const common = {
      source_ref:   ref,
      company_name: company || undefined,
      amount,
      asset_type:   row.assetType ?? undefined,
      claim_url:    row.claimUrl ?? undefined,
      found_at:     row.createdAt,
    }

    if (source === 'iepf') {
      out.iepf.records.push({ ...common, type: 'UNCLAIMED_DIVIDEND', reference_number: ref, folio_number: folio || undefined })
    } else if (source === 'epfo') {
      out.epfo.accounts.push({
        ...common,
        establishment_name: company || undefined,
        total_balance:      amount,
        uan:                folio || undefined,
        account_type:       'unclaimed_pf',
      })
    } else if (source.startsWith('irdai')) {
      out.irdai.records.push({ ...common, policy_number: folio || undefined })
    } else {
      continue
    }
    out.metadata.kept++
  }

  if (out.metadata.undecryptable > 0) {
    out.success = false
    out.error   = `${out.metadata.undecryptable} of ${res.rows.length} unclaimed rows could not be decrypted`
  }
  return out
}
