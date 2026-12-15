// Accounts' asset reads and writes for the legacy and family services (nominee updates, recovery
// documents, ancestral land): the queries those services used to run on canonical_assets
// themselves. Encrypted columns (account/folio references, nominee names, DigiLocker URIs) are
// returned exactly as stored, never decrypted here; the routes restrict them to the legacy
// service. Nothing in this file logs values.
import type { Pool } from 'pg'
import { createHash } from 'crypto'
import { encryptPII } from '../utils/encryption'

/** The asset classes a nominee can be registered on. */
export const NOMINEE_CLASSES: readonly string[] = [
  'BANK_ACCOUNT', 'FIXED_DEPOSIT', 'MUTUAL_FUND', 'EQUITY', 'NPS',
  'INSURANCE_LIFE', 'INSURANCE_HEALTH', 'EPF', 'PPF',
]

export interface NomineeCandidate {
  id: string
  asset_class: string
  institution_name: string | null
  has_nominee: boolean | null
  current_value_paise: string | null
  last_synced_at: string | null
  /** Encrypted columns: present only when `encrypted` was requested (legacy callers) */
  account_ref_enc?: string | null
  folio_number_enc?: string | null
  nominee_name_enc?: string | null
}

/**
 * Active assets of the nominee classes whose nominee is confirmed missing (has_nominee = false) or
 * unverified (NULL), optionally restricted to `assetIds`. `order` is 'value' (largest first) or
 * 'class' (asset class, then institution).
 */
export async function listNomineeCandidates(pool: Pool, userId: string, opts: {
  assetIds?: string[]; encrypted?: boolean; order?: 'value' | 'class'
}): Promise<NomineeCandidate[]> {
  const params: unknown[] = [userId, [...NOMINEE_CLASSES]]
  let where = 'user_id = $1 AND is_active = true AND asset_class = ANY($2) AND (has_nominee = false OR has_nominee IS NULL)'
  if (opts.assetIds && opts.assetIds.length) { params.push(opts.assetIds); where += ` AND id = ANY($${params.length})` }
  const secrets = opts.encrypted ? ', account_ref_enc, folio_number_enc, nominee_name_enc' : ''
  const order = opts.order === 'class' ? 'asset_class, institution_name' : 'current_value_paise DESC NULLS LAST'
  const r = await pool.query(`
    SELECT id, asset_class, institution_name, has_nominee, current_value_paise, last_synced_at${secrets}
      FROM canonical_assets
     WHERE ${where}
     ORDER BY ${order}, id
  `, params)
  return r.rows
}

export interface NomineeState { id: string; userId: string; hasNominee: boolean | null; nomineeNameEnc: string | null }

/** Nominee flag and (encrypted) name for the given assets, across users (the verification cron). */
export async function getNomineeStates(pool: Pool, assetIds: string[]): Promise<NomineeState[]> {
  if (!assetIds.length) return []
  const r = await pool.query(
    'SELECT id, user_id, has_nominee, nominee_name_enc FROM canonical_assets WHERE id = ANY($1::uuid[])',
    [assetIds],
  )
  return r.rows.map((x: any) => ({
    id: x.id, userId: x.user_id, hasNominee: x.has_nominee ?? null, nomineeNameEnc: x.nominee_name_enc ?? null,
  }))
}

/** The encrypted DigiLocker URI of the user's document of that subtype, or null. */
export async function getDigilockerUriEnc(pool: Pool, userId: string, subtype: string): Promise<string | null> {
  const r = await pool.query(`
    SELECT digilocker_uri_enc FROM canonical_assets
     WHERE user_id = $1 AND primary_source = 'digilocker' AND asset_subtype = $2
       AND digilocker_uri_enc IS NOT NULL
     LIMIT 1
  `, [userId, subtype])
  return r.rows[0]?.digilocker_uri_enc ?? null
}

export interface AncestralLandInput {
  resultId: string
  village: string
  district: string
  state: string
  surveyNumber: string | null
  ownerName: string | null
  landAreaAcres: number | null
  confidence: number | null
  portalUrl: string | null
  searchId: string | null
}

/**
 * Adds a confirmed ancestral-search lead as an AGRICULTURAL_LAND_MANUAL asset (the user still has
 * to verify it legally: a lead, not proof). Idempotent per (user, resultId): a repeat returns the
 * existing asset id with created = false.
 */
export async function addAncestralLandAsset(
  pool: Pool, userId: string, i: AncestralLandInput,
): Promise<{ assetId: string; created: boolean }> {
  const dedupHash = createHash('sha256').update(`ancestral:${userId}:${i.resultId}`).digest('hex').slice(0, 32)
  const inserted = await pool.query(`
    INSERT INTO canonical_assets (
      user_id, asset_class, primary_source,
      institution_name, asset_name, asset_subtype,
      current_value_paise, currency,
      quantity, unit,
      is_active,
      ai_category_label, ai_risk_level, ai_liquidity_score,
      ai_summary,
      raw_data_enc, dedup_hash,
      last_synced_at
    ) VALUES (
      $1,'AGRICULTURAL_LAND_MANUAL','ancestral_search',
      $2,$3,'ancestral_land',
      0,'INR',
      $4,'acres',
      true,
      $5,'medium',15,
      $6,
      $7,$8,NOW()
    )
    ON CONFLICT (dedup_hash) DO NOTHING
    RETURNING id
  `, [
    userId,
    `${i.village}, ${i.district} (Ancestral)`,
    `${i.ownerName} — ${i.village}`,
    i.landAreaAcres,
    `Ancestral land — ${i.village}, ${i.district}, ${i.state}`,
    `Possible ancestral property (${i.confidence}% confidence). Survey: ${i.surveyNumber}. Verify ownership before claiming.`,
    encryptPII(JSON.stringify({
      surveyNumber: i.surveyNumber, ownerName: i.ownerName, village: i.village, district: i.district,
      state: i.state, confidence: i.confidence, portalUrl: i.portalUrl, needsVerification: true,
      ancestralSearchId: i.searchId,
    })),
    dedupHash,
  ])
  if (inserted.rows[0]) return { assetId: inserted.rows[0].id, created: true }
  const existing = await pool.query('SELECT id FROM canonical_assets WHERE dedup_hash = $1 AND user_id = $2', [dedupHash, userId])
  return { assetId: existing.rows[0]?.id ?? '', created: false }
}

/** A land parcel as legacy needs it to match DigiLocker land documents. Identifiers stay encrypted. */
export interface LandParcelRef {
  id: string
  surveyNumberEnc: string | null
  khasraNumberEnc: string | null
  village: string | null
  taluka: string | null
  district: string | null
  state: string | null
  digilockerDocAvailable: boolean
  /** Encrypted: the DigiLocker document last matched or pulled for the parcel */
  digilockerDocUriEnc: string | null
}

/** The user's land parcels, survey and khasra numbers encrypted as stored (legacy callers only). */
export async function listLandParcelRefs(pool: Pool, userId: string): Promise<LandParcelRef[]> {
  const r = await pool.query(
    `SELECT id, survey_number_enc, khasra_number_enc, village, taluka, district, state,
            digilocker_doc_available, digilocker_doc_uri_enc
       FROM land_records WHERE user_id = $1 ORDER BY created_at, id`, [userId])
  return r.rows.map((x: any) => ({
    id: x.id, surveyNumberEnc: x.survey_number_enc ?? null, khasraNumberEnc: x.khasra_number_enc ?? null,
    village: x.village ?? null, taluka: x.taluka ?? null, district: x.district ?? null, state: x.state ?? null,
    digilockerDocAvailable: x.digilocker_doc_available === true,
    digilockerDocUriEnc: x.digilocker_doc_uri_enc ?? null,
  }))
}

/**
 * Marks the user's parcels that a DigiLocker document was found for, with that document's
 * encrypted URI. Parcels of other users are never touched. Returns how many parcels changed.
 */
export async function markLandDigilockerDocs(
  pool: Pool, userId: string, matches: Array<{ landRecordId: string; uriEnc: string }>,
): Promise<number> {
  if (!matches.length) return 0
  const r = await pool.query(
    `UPDATE land_records l
        SET digilocker_doc_available = true, digilocker_doc_uri_enc = m.uri_enc
       FROM unnest($2::uuid[], $3::text[]) AS m(id, uri_enc)
      WHERE l.id = m.id AND l.user_id = $1
        AND (l.digilocker_doc_available IS DISTINCT FROM true OR l.digilocker_doc_uri_enc IS DISTINCT FROM m.uri_enc)`,
    [userId, matches.map(m => m.landRecordId), matches.map(m => m.uriEnc)])
  return r.rowCount ?? 0
}
