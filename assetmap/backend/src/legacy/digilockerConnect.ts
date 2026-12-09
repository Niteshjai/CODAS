// Completes a DigiLocker consent (Setu Document Gateway): fetches the user's issued documents,
// stores the connection (legacy.digilocker_connections, migration 068) and marks the land parcels a
// land-record document was found for. Parcels belong to accounts: their survey/khasra numbers come
// encrypted from its internal API, are decrypted here in memory only, and the matches go back
// through it. Nothing here logs a document, number or session id.
import { pool } from '../db/connection'
import { encryptPII, decryptPII } from '../utils/encryption'
import { auditLogger } from '../services/auditLogger'
import { listLandParcelRefs, markLandDigilockerDocs } from '../platform/accountsClient'
import * as digilocker from '../services/digilocker'
import { matchLandDocuments, isLandDocument, type ParcelKeys } from './digilockerMatch'

export interface DigilockerConnectResult {
  documents: Array<{ docType: string; name: string; issuer: string }>
  landDocuments: number
  /** Parcels marked as having a DigiLocker document by this connection */
  matchedParcelIds: string[]
  /** For the parcel the user started from: whether it now has a DigiLocker document (null when none was given) */
  parcelHasDocument: boolean | null
}

const decrypt = (v: string | null): string | null => {
  if (!v) return null
  try { return decryptPII(v) } catch { return null }
}

export async function connectDigilocker(
  userId: string, sessionId: string, opts: { parcelId?: string; ipAddress?: string; userAgent?: string } = {},
): Promise<DigilockerConnectResult> {
  const refs = await listLandParcelRefs(userId, { as: 'legacy' })
  const parcels: ParcelKeys[] = refs.map((r) => ({
    id: r.id, surveyNumber: decrypt(r.surveyNumberEnc), khasraNumber: decrypt(r.khasraNumberEnc), village: r.village,
  }))

  // Development mock only (fetchDocuments ignores it in production): DigiLocker "issues" a land
  // record for the parcel the user connected from, so the whole flow can be tried end to end.
  const start = opts.parcelId ? refs.find((r) => r.id === opts.parcelId) : undefined
  const startKeys = start ? parcels.find((p) => p.id === start.id) : undefined
  const startNumber = startKeys?.surveyNumber ?? startKeys?.khasraNumber
  const mockLand = start && startNumber
    ? [{ surveyNumber: startNumber, village: start.village, district: start.district, state: start.state }]
    : []

  const docs = await digilocker.fetchDocuments(await digilocker.exchangeToken(sessionId), undefined, { mockLand })

  await pool.query(
    `INSERT INTO digilocker_connections (user_id, session_id_enc, documents, connected_at, updated_at)
     VALUES ($1, $2, $3::jsonb, NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET session_id_enc = EXCLUDED.session_id_enc, documents = EXCLUDED.documents,
           connected_at = NOW(), updated_at = NOW()`,
    [userId, encryptPII(sessionId), JSON.stringify(docs.map((d) => ({
      docType: d.docType, name: d.name, issuer: d.issuer, issuedDate: d.issuedDate, uriEnc: encryptPII(d.uri),
    })))],
  )

  const matches = matchLandDocuments(docs, parcels)
  if (matches.length) {
    await markLandDigilockerDocs(userId, matches.map((m) => ({ landRecordId: m.landRecordId, uriEnc: encryptPII(m.doc.uri) })), { as: 'legacy' })
  }
  const matchedParcelIds = matches.map((m) => m.landRecordId)
  const landDocuments = docs.filter(isLandDocument).length

  await auditLogger.log(userId, 'CONSENT_APPROVED', 'digilocker_connections', userId, opts.ipAddress, opts.userAgent, {
    provider: 'digilocker', documents: docs.length, landDocuments, matchedParcels: matchedParcelIds.length,
  })

  return {
    documents: docs.map((d) => ({ docType: d.docType, name: d.name, issuer: d.issuer })),
    landDocuments,
    matchedParcelIds,
    parcelHasDocument: start ? (start.digilockerDocAvailable || matchedParcelIds.includes(start.id)) : null,
  }
}
