// The accounts-owned part of the DPDP "Download my data" export: consents, assets, land records
// and alerts. Identity assembles the full export from this plus its own profile data.
import type { Pool } from 'pg'
import { decryptPII } from '../utils/encryption'

function safeDecrypt(v: string | null | undefined): string | null {
  if (!v) return null
  try { return decryptPII(v) } catch { return null }
}

export async function buildAccountsExport(pool: Pool, userId: string) {
  // Fail the whole export rather than silently hand back a partial copy
  const q = async (sql: string) => (await pool.query(sql, [userId])).rows

  return {
    consents: await q(`
      SELECT consent_id, status, fi_types, purpose, date_range_start, date_range_end, created_at, revoked_at
        FROM consents WHERE user_id = $1 ORDER BY created_at DESC`),
    assets: (await q(`
      SELECT asset_class, asset_name, institution_name, account_ref_enc, folio_number_enc, policy_number_enc,
             current_value_paise, has_nominee, nominee_name_enc,
             COALESCE(primary_source, source) AS source, is_active, last_synced_at
        FROM canonical_assets WHERE user_id = $1 ORDER BY asset_class, institution_name`))
      .map((a: any) => ({
        assetClass: a.asset_class, assetName: a.asset_name ?? null, institution: a.institution_name,
        accountReference: safeDecrypt(a.account_ref_enc),
        folioNumber: safeDecrypt(a.folio_number_enc),
        policyNumber: safeDecrypt(a.policy_number_enc),
        currentValueRupees: a.current_value_paise == null ? null : Number(a.current_value_paise) / 100,
        // null = the source didn't say whether a nominee is registered
        hasNominee: a.has_nominee, nomineeName: safeDecrypt(a.nominee_name_enc),
        source: a.source, active: a.is_active, lastSyncedAt: a.last_synced_at,
      })),
    landRecords: (await q(`
      SELECT state, district, taluka, village, survey_number_enc, khasra_number_enc, area_value, area_unit,
             land_type, ownership_type, estimated_value_paise, source, created_at
        FROM land_records WHERE user_id = $1 ORDER BY created_at DESC`))
      .map((l: any) => ({
        state: l.state, district: l.district, taluka: l.taluka, village: l.village,
        surveyNumber: safeDecrypt(l.survey_number_enc), khasraNumber: safeDecrypt(l.khasra_number_enc),
        area: l.area_value == null ? null : `${l.area_value} ${l.area_unit ?? ''}`.trim(),
        landType: l.land_type, ownershipType: l.ownership_type,
        estimatedValueRupees: l.estimated_value_paise == null ? null : Number(l.estimated_value_paise) / 100,
        source: l.source, addedAt: l.created_at,
      })),
    alerts: await q(`
      SELECT alert_type, severity, title, body, is_read, created_at
        FROM user_alerts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500`),
  }
}
