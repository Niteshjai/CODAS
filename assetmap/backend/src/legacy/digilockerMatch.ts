// Matches DigiLocker land-record documents to the user's land parcels. Pure: no I/O.
//
// DigiLocker has no parcel id, and land-record document types differ by state, so a document is
// taken as a land record by its type, name or issuer, and matched to a parcel only when its text
// carries the parcel's survey or khasra number as a whole token. When a number fits several parcels
// the village decides; if that still leaves more than one, the document is not matched (a wrong
// match would show someone else's record as the user's).

export interface DigilockerDoc {
  docType: string
  name: string
  issuer: string
  uri: string
  description?: string
}

export interface ParcelKeys {
  id: string
  surveyNumber: string | null
  khasraNumber: string | null
  village: string | null
}

export interface LandMatch { landRecordId: string; doc: DigilockerDoc }

const LAND_WORDS =
  /\b(land|ror|record of rights|7\s*\/\s*12|satbara|sat-?bara|khasra|khatauni|khata|jamabandi|pahani|adangal|patta|chitta|bhulekh|bhunaksha|mutation|survey no)\b/i

/** Whether a DigiLocker document is a land record. */
export function isLandDocument(d: DigilockerDoc): boolean {
  if (/^LAND/i.test(d.docType)) return true
  return LAND_WORDS.test(`${d.name} ${d.description ?? ''}`) || /\b(revenue|land records?)\b/i.test(d.issuer)
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A regex for a survey/khasra number as a whole token, tolerant of '-', '/' and spaces between its parts. */
function numberPattern(raw: string): RegExp | null {
  const parts = raw.toUpperCase().split(/[\s/-]+/).filter(Boolean)
  if (!parts.length || parts.join('').replace(/[^A-Z0-9]/g, '').length < 2) return null
  return new RegExp(`(^|[^A-Z0-9])${parts.map(escape).join('[\\s/-]*')}(?![A-Z0-9])`)
}

function mentions(text: string, p: ParcelKeys): boolean {
  return [p.surveyNumber, p.khasraNumber].some((n) => {
    const re = n ? numberPattern(n) : null
    return !!re && re.test(text)
  })
}

/** One match per parcel and per document; ambiguous documents are left unmatched. */
export function matchLandDocuments(docs: DigilockerDoc[], parcels: ParcelKeys[]): LandMatch[] {
  const out: LandMatch[] = []
  const taken = new Set<string>()
  for (const doc of docs) {
    if (!isLandDocument(doc)) continue
    const text = `${doc.name} ${doc.description ?? ''}`.toUpperCase()
    let hits = parcels.filter((p) => !taken.has(p.id) && mentions(text, p))
    if (hits.length > 1) hits = hits.filter((p) => p.village && text.includes(p.village.toUpperCase()))
    if (hits.length !== 1) continue
    taken.add(hits[0].id)
    out.push({ landRecordId: hits[0].id, doc })
  }
  return out
}
