// Downloads a parcel's land document from DigiLocker (Setu's pull API, see services/digilocker.ts).
// DigiLocker cannot list what a user holds, so the user picks the issuer's document type for the
// parcel's state and gives the issuer's lookup details (prefilled from the parcel where the issuer
// asks for district / tahasil / village / survey / khasra). The consent is the one stored by
// legacy/digilockerConnect.ts. After a successful pull the choice is saved, encrypted, on the parcel
// (through accounts) so the next download is one click. Nothing here logs a parameter value.
import { pool } from '../db/connection'
import { encryptPII, decryptPII } from '../utils/encryption'
import { auditLogger } from '../services/auditLogger'
import { listLandParcelRefs, markLandDigilockerDocs, type LandParcelRef } from '../platform/accountsClient'
import * as digilocker from '../services/digilocker'
import type { CatalogDocument } from '../services/digilocker'

export class LandDocumentError extends Error {
  constructor(readonly kind: 'parcel_not_found' | 'unknown_document' | 'invalid_parameters' | digilocker.DigilockerErrorKind, message: string) {
    super(message)
    this.name = 'LandDocumentError'
  }
}

export interface LandDocumentOption {
  docType: string
  orgId: string
  orgName: string
  description: string
  parameters: Array<{ name: string; description: string; value: string | null }>
}

export interface LandDocumentOptions {
  /** Whether the user has a stored DigiLocker consent (it may still have expired at Setu) */
  connected: boolean
  /** The parcel's state, by name */
  state: string | null
  /** Whether the options are the issuers of the parcel's state (false: none matched, all land issuers shown) */
  stateMatched: boolean
  options: LandDocumentOption[]
  /** The document last downloaded for this parcel, if it is still in the catalog */
  saved: { docType: string; orgId: string } | null
}

export interface PullRequest {
  docType: string
  orgId: string
  parameters: Array<{ name: string; value: string }>
}

const MAX_PARAMETERS = 6
const MAX_VALUE_LENGTH = 100

// Land and property documents in Setu's catalog: records of rights and their regional names,
// mutation, encumbrance, property cards / certificates, registered deeds, survey sketches and maps.
const LAND_DOC_RE = /\b(land|record of rights?|records of rights|ror|7\/12|khasra|khatauni|jamabandi|pahani|adangal|patta|pattadar|chitta|khatian|fard|mutation|encumbrance|property (card|certificate)|registered deed|survey|village map|plot)\b/i
const NOT_LAND_RE = /\blandless\b/i

export function isLandCatalogDocument(d: CatalogDocument): boolean {
  return (!d.formats.length || d.formats.includes('pdf')) && LAND_DOC_RE.test(d.description) && !NOT_LAND_RE.test(d.description)
}

// Some land sources store the state as its code (KA); Setu's catalog names it (Karnataka)
const STATE_NAMES: Record<string, string> = {
  AN: 'Andaman & Nicobar', AP: 'Andhra Pradesh', AR: 'Arunachal Pradesh', AS: 'Assam', BR: 'Bihar', CG: 'Chhattisgarh',
  CT: 'Chhattisgarh', CH: 'Chandigarh', DL: 'Delhi', DN: 'Dadra and Nagar Haveli and Daman and Diu', DD: 'Dadra and Nagar Haveli and Daman and Diu',
  GA: 'Goa', GJ: 'Gujarat', HR: 'Haryana', HP: 'Himachal Pradesh', JK: 'Jammu and Kashmir', JH: 'Jharkhand', KA: 'Karnataka',
  KL: 'Kerala', LA: 'Ladakh', LD: 'Lakshadweep', MP: 'Madhya Pradesh', MH: 'Maharashtra', MN: 'Manipur', ML: 'Meghalaya',
  MZ: 'Mizoram', NL: 'Nagaland', OD: 'Odisha', OR: 'Odisha', PB: 'Punjab', PY: 'Puducherry', RJ: 'Rajasthan', SK: 'Sikkim',
  TN: 'Tamil Nadu', TS: 'Telangana', TG: 'Telangana', TR: 'Tripura', UP: 'Uttar Pradesh', UK: 'Uttarakhand', UT: 'Uttarakhand',
  WB: 'West Bengal',
}

/** The state's name, whether the parcel holds a name or a code */
export function stateName(state: string | null): string | null {
  const s = state?.trim()
  if (!s) return null
  return STATE_NAMES[s.toUpperCase()] ?? s
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^a-z]/g, '')

/** The state an issuer belongs to: Setu's orgName ends with ", <State>". */
export function issuerState(orgName: string): string {
  const parts = orgName.split(',')
  return parts.length > 1 ? parts[parts.length - 1].trim() : ''
}

interface ParcelFields {
  surveyNumber: string | null
  khasraNumber: string | null
  village: string | null
  taluka: string | null
  district: string | null
}

/** Prefills an issuer's parameter from the parcel when the parameter plainly asks for something we hold. */
export function prefill(param: { name: string; description: string }, p: ParcelFields): string | null {
  const t = `${param.name} ${param.description}`.toLowerCase()
  if (/district/.test(t)) return p.district
  if (/village/.test(t)) return p.village
  if (/tah?a?sil|tehsil|taluk|mandal/.test(t)) return p.taluka
  if (/khasra/.test(t)) return p.khasraNumber
  if (/survey/.test(t)) return p.surveyNumber ?? p.khasraNumber
  return null
}

const filled = (o: LandDocumentOption) => o.parameters.filter(p => p.value).length / Math.max(1, o.parameters.length)

/** The land documents to offer for a parcel: its state's issuers, or every land issuer when none match. */
export function landOptionsFor(catalog: CatalogDocument[], state: string | null, fields: ParcelFields): { stateMatched: boolean; options: LandDocumentOption[] } {
  const land = catalog.filter(isLandCatalogDocument)
  state = stateName(state)
  const inState = state ? land.filter(d => norm(issuerState(d.orgName)) === norm(state)) : []
  const chosen = inState.length ? inState : land
  const options = chosen
    .map(d => ({
      docType: d.docType, orgId: d.orgId, orgName: d.orgName, description: d.description,
      parameters: d.parameters.map(p => ({ ...p, value: prefill(p, fields) })),
    }))
    // The documents we can fill in most of come first, then by name
    .sort((a, b) => filled(b) - filled(a) || a.description.localeCompare(b.description) || a.orgName.localeCompare(b.orgName))
  return { stateMatched: inState.length > 0, options }
}

const decrypt = (v: string | null): string | null => {
  if (!v) return null
  try { return decryptPII(v) } catch { return null }
}

/** A saved pull is stored as encrypted JSON in the parcel's DigiLocker URI (connect-time matches are dl:// URIs). */
function savedPull(ref: LandParcelRef): PullRequest | null {
  const raw = decrypt(ref.digilockerDocUriEnc)
  if (!raw || !raw.startsWith('{')) return null
  try {
    const v = JSON.parse(raw)
    if (v?.v === 1 && typeof v.docType === 'string' && typeof v.orgId === 'string' && Array.isArray(v.parameters)) {
      return { docType: v.docType, orgId: v.orgId, parameters: v.parameters }
    }
  } catch { /* not a saved pull */ }
  return null
}

async function parcelFor(userId: string, parcelId: string): Promise<{ ref: LandParcelRef; fields: ParcelFields }> {
  const refs = await listLandParcelRefs(userId, { as: 'legacy' })
  const ref = refs.find(r => r.id === parcelId)
  if (!ref) throw new LandDocumentError('parcel_not_found', 'Property not found')
  return {
    ref,
    fields: {
      surveyNumber: decrypt(ref.surveyNumberEnc), khasraNumber: decrypt(ref.khasraNumberEnc),
      village: ref.village, taluka: ref.taluka, district: ref.district,
    },
  }
}

async function sessionFor(userId: string): Promise<string | null> {
  const r = await pool.query('SELECT session_id_enc FROM digilocker_connections WHERE user_id = $1', [userId])
  return r.rows[0] ? decrypt(r.rows[0].session_id_enc) : null
}

export async function getLandDocumentOptions(userId: string, parcelId: string): Promise<LandDocumentOptions> {
  const { ref, fields } = await parcelFor(userId, parcelId)
  const connected = (await sessionFor(userId)) !== null
  const { stateMatched, options } = landOptionsFor(await digilocker.getDocumentCatalog(), ref.state, fields)

  // The last download's details replace the prefill, so a repeat download is one click
  const saved = savedPull(ref)
  const savedOption = saved ? options.find(o => o.docType === saved.docType && o.orgId === saved.orgId) : undefined
  if (saved && savedOption) {
    for (const p of savedOption.parameters) {
      const v = saved.parameters.find(x => x?.name === p.name)?.value
      if (typeof v === 'string' && v) p.value = v
    }
  }
  return { connected, state: stateName(ref.state), stateMatched, options, saved: savedOption ? { docType: savedOption.docType, orgId: savedOption.orgId } : null }
}

/** Checks the request names a land document in the catalog and gives exactly its parameters. */
export function validatePull(catalog: CatalogDocument[], req: PullRequest): { doc: CatalogDocument; parameters: Array<{ name: string; value: string }> } {
  const doc = catalog.find(d => d.docType === req.docType && d.orgId === req.orgId)
  if (!doc || !isLandCatalogDocument(doc)) throw new LandDocumentError('unknown_document', 'This document is not available from DigiLocker')
  const given = new Map<string, string>()
  for (const p of req.parameters) given.set(p.name, p.value.trim())
  const parameters = doc.parameters.map(p => ({ name: p.name, value: given.get(p.name) ?? '' }))
  const missing = doc.parameters.filter(p => !given.get(p.name))
  if (missing.length) {
    throw new LandDocumentError('invalid_parameters', `Fill in: ${missing.map(p => p.description).join(', ')}`)
  }
  if (given.size !== doc.parameters.length || parameters.length > MAX_PARAMETERS || parameters.some(p => p.value.length > MAX_VALUE_LENGTH)) {
    throw new LandDocumentError('invalid_parameters', 'These details do not match what the issuer asks for')
  }
  return { doc, parameters }
}

export async function pullLandDocument(
  userId: string, parcelId: string, req: PullRequest, opts: { ipAddress?: string; userAgent?: string } = {},
): Promise<{ content: Buffer; sample: boolean; fileName: string }> {
  const { ref } = await parcelFor(userId, parcelId)
  const sessionId = await sessionFor(userId)
  if (!sessionId) throw new LandDocumentError('reconnect', 'Connect DigiLocker first.')

  const { doc, parameters } = validatePull(await digilocker.getDocumentCatalog(), req)
  const place = [ref.village, ref.district, ref.state].filter(Boolean).join(', ')
  let pulled: digilocker.PulledDocument
  try {
    pulled = await digilocker.pullDocument(sessionId, doc, parameters, { place })
  } catch (e: any) {
    if (e instanceof digilocker.DigilockerError) throw new LandDocumentError(e.kind, e.message)
    throw e
  }

  await markLandDigilockerDocs(userId, [{
    landRecordId: ref.id,
    uriEnc: encryptPII(JSON.stringify({ v: 1, docType: doc.docType, orgId: doc.orgId, parameters })),
  }], { as: 'legacy' })
  await auditLogger.log(userId, 'DOCUMENT_DOWNLOADED', 'land_records', ref.id, opts.ipAddress, opts.userAgent, {
    provider: 'digilocker', docType: doc.docType, orgId: doc.orgId, sample: pulled.sample,
  })

  const slug = doc.description.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'land-record'
  return { content: pulled.content, sample: pulled.sample, fileName: `${pulled.sample ? 'sample-' : ''}${slug}.pdf` }
}
