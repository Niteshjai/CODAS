import axios from 'axios';
import PDFDocument from 'pdfkit';
import { kvStore } from '../db/connection';
import { logger } from '../utils/logger';

// ═══════════════════════════════════════════════════════════════
// DigiLocker Service (Setu DigiLocker API, https://docs.setu.co/data/digilocker)
//
// Setu's model is "pull": after the user consents (POST /api/digilocker -> consent page -> redirect
// back with ?id=<request id>), a document is fetched by naming it — issuer (orgId), document type and
// the issuer's own lookup parameters — with POST /api/digilocker/:id/document. There is no endpoint
// that lists the documents a user already holds; the catalog of what can be pulled is
// GET /api/digilocker/documents.
// ═══════════════════════════════════════════════════════════════

const isProduction = () => process.env.NODE_ENV === 'production';
const baseUrl = () => (isProduction() ? 'https://dg.setu.co' : 'https://dg-sandbox.setu.co');

export interface DigiLockerDocument {
  docType: string;
  name: string;
  issuer: string;
  issuedDate: string;
  uri: string;
  /** Free text from the issuer (land records carry the survey / khasra number here) */
  description?: string;
}

/** A parcel to put in the development mock as an issued land record (never used in production). */
export interface MockLandParcel {
  surveyNumber: string;
  village: string | null;
  district: string | null;
  state: string | null;
}

/** A document type an issuer offers through DigiLocker (one entry of Setu's catalog). */
export interface CatalogDocument {
  docType: string;
  orgId: string;
  orgName: string;
  description: string;
  formats: string[];
  parameters: Array<{ name: string; description: string }>;
}

export interface PulledDocument {
  /** PDF bytes */
  content: Buffer;
  /** True for the labelled sample served outside production instead of a real document */
  sample: boolean;
}

export type DigilockerErrorKind =
  | 'reconnect'   // the consent is missing, expired or revoked: ask for DigiLocker consent again
  | 'not_found'   // the issuer has no document for these details
  | 'bad_request' // the details are not in the form the issuer expects
  | 'unavailable'; // Setu, DigiLocker or the issuer failed

export class DigilockerError extends Error {
  constructor(readonly kind: DigilockerErrorKind, message: string) {
    super(message);
    this.name = 'DigilockerError';
  }
}

const RECONNECT_CODES = new Set([
  'request_not_found', 'token_revoked', 'invalid_token', 'invalid_grant', 'user_consent_not_given',
  'token_expired', 'consent_expired', 'request_expired',
]);
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const CATALOG_CACHE_KEY = 'digilocker:catalog:v1';
const CATALOG_TTL_SECONDS = 24 * 60 * 60;

const frontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');

/**
 * Where Setu sends the browser after consent: the frontend page that completes the connection
 * (it calls POST /api/recovery/digilocker/complete). Not a backend URL: the session cookies are
 * SameSite=Strict, so a redirect from Setu's site would reach the backend without them.
 */
export function redirectUrl(): string {
  return process.env.DIGILOCKER_REDIRECT_URI || `${frontendUrl()}/digilocker/callback`;
}

function getSetuHeaders() {
  return {
    'x-client-id': process.env.DIGILOCKER_CLIENT_ID,
    'x-client-secret': process.env.DIGILOCKER_CLIENT_SECRET,
    'x-product-instance-id': process.env.DIGILOCKER_PRODUCT_INSTANCE_ID,
    'Content-Type': 'application/json'
  };
}

/** Setu's error envelope is { error: { code, detail, traceId } }; only the code and trace id are logged. */
function setuError(err: any): { status?: number; code?: string; traceId?: string } {
  const e = err?.response?.data?.error;
  return { status: err?.response?.status, code: typeof e?.code === 'string' ? e.code : undefined, traceId: e?.traceId };
}

function classify(err: any): DigilockerError {
  if (err instanceof DigilockerError) return err;
  const { status, code } = setuError(err);
  if (code && RECONNECT_CODES.has(code)) {
    return new DigilockerError('reconnect', 'Your DigiLocker consent has expired. Please connect DigiLocker again.');
  }
  if (status === 401 || status === 403) {
    return new DigilockerError('reconnect', 'Your DigiLocker consent has expired. Please connect DigiLocker again.');
  }
  if (status === 404) {
    return new DigilockerError('not_found', 'DigiLocker has no document from this issuer for these details. Check them and try again.');
  }
  if (status === 400 || status === 422) {
    return new DigilockerError('bad_request', 'The issuer did not accept these details. Check them and try again.');
  }
  return new DigilockerError('unavailable', 'DigiLocker is not responding right now. Please try again in a few minutes.');
}

/**
 * Generate Setu DigiLocker authorization URL via API.
 */
export async function getAuthorizationUrl(state: string): Promise<string> {
  try {
    const response = await axios.post(
      `${baseUrl()}/api/digilocker`,
      { redirectUrl: redirectUrl() },
      { headers: getSetuHeaders(), timeout: 15000 }
    );
    // Setu returns an 'id' (the request id used for every later call) and 'url' (the consent page)
    return response.data.url;
  } catch (error: any) {
    logger.error('Failed to create Setu DigiLocker request', setuError(error));

    // Fallback for local testing if Setu API keys are invalid/missing
    if (!isProduction()) {
      return `${redirectUrl()}?success=true&id=mock`;
    }
    throw new Error('Failed to initiate DigiLocker session with Setu');
  }
}

/**
 * Setu redirects back with ?id=<request id>; that id is what every later call uses.
 */
export async function exchangeToken(id: string): Promise<string> {
  return id;
}

/**
 * The documents a new DigiLocker connection already identifies. Setu has no "list the user's
 * documents" endpoint, so in production this is empty: documents are pulled one at a time with
 * pullDocument(). Outside production a mock list is returned (including a land record for
 * opts.mockLand) so the matching flow can be tried end to end.
 */
export async function fetchDocuments(
  sessionId: string,
  _docType?: string,
  opts: { mockLand?: MockLandParcel[] } = {}
): Promise<DigiLockerDocument[]> {
  // In production a "mock" session is refused, or anyone could mark parcels as having a document.
  if (isProduction()) {
    if (sessionId === 'mock') throw new Error('Mock DigiLocker sessions are not accepted in production');
    return [];
  }
  const land: DigiLockerDocument[] = (opts.mockLand ?? []).map((p, i) => ({
    docType: 'LAND_RECORD',
    name: 'Record of Rights (land record extract)',
    issuer: `Revenue Department${p.state ? `, ${p.state}` : ''}`,
    issuedDate: '2021-03-15',
    uri: `dl://LAND_RECORD/mock-${i + 1}`,
    description: `Survey No. ${p.surveyNumber}${p.village ? `, ${p.village}` : ''}${p.district ? `, ${p.district}` : ''}`,
  }));
  return [
    ...land,
    { docType: 'PANCR', name: 'PAN Card', issuer: 'Income Tax Department', issuedDate: '2015-01-10', uri: 'dl://PANCR/mock-uri' },
    { docType: 'ADHAR', name: 'Aadhaar Card', issuer: 'UIDAI', issuedDate: '2016-05-20', uri: 'dl://ADHAR/mock-uri' },
  ];
}

const decodeEntities = (s: string) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const clean = (s: unknown) => decodeEntities(String(s ?? '')).replace(/\s+/g, ' ').trim();

/** Normalises one catalog entry from Setu; entries without a type, issuer or parameters are dropped. */
export function normaliseCatalogEntry(d: any): CatalogDocument | null {
  const docType = clean(d?.docType);
  const orgId = clean(d?.orgId);
  if (!docType || !orgId || !Array.isArray(d?.parameters)) return null;
  return {
    docType, orgId,
    orgName: clean(d.orgName),
    description: clean(d.description) || docType,
    formats: Array.isArray(d.availableFormats) ? d.availableFormats.map((f: unknown) => clean(f).toLowerCase()) : [],
    parameters: d.parameters
      .map((p: any) => ({ name: clean(p?.name), description: clean(p?.description) || clean(p?.name) }))
      .filter((p: { name: string }) => p.name),
  };
}

/** Outside production, when the sandbox catalog can't be read: a small stand-in so the flow still works. */
function mockCatalog(): CatalogDocument[] {
  const states = ['Karnataka', 'Maharashtra', 'Odisha', 'Uttar Pradesh', 'Gujarat', 'Rajasthan', 'Tamil Nadu', 'Telangana', 'Madhya Pradesh', 'Bihar', 'Punjab', 'Haryana'];
  return [
    { docType: 'ROR1B', orgId: '001940', orgName: 'Revenue Department, Odisha', description: 'Records of Rights', formats: ['pdf'],
      parameters: [{ name: 'level1', description: 'District' }, { name: 'level2', description: 'Tahasil' }, { name: 'level3', description: 'Village' }, { name: 'khatano', description: 'Khata No.' }] },
    ...states.filter(s => s !== 'Odisha').map((s, i) => ({
      docType: 'PRCER', orgId: `MOCK${String(i + 1).padStart(2, '0')}`, orgName: `Revenue Department (sample), ${s}`,
      description: 'Property Certificate', formats: ['pdf'],
      parameters: [{ name: 'propertyId', description: 'Property ID / Survey No.' }],
    })),
  ];
}

/** Setu's catalog of pullable documents, cached for a day. */
export async function getDocumentCatalog(): Promise<CatalogDocument[]> {
  try {
    const cached = await kvStore.get(CATALOG_CACHE_KEY);
    if (cached) return JSON.parse(cached) as CatalogDocument[];
  } catch { /* a cache miss is fine */ }
  try {
    const r = await axios.get(`${baseUrl()}/api/digilocker/documents`, { headers: getSetuHeaders(), timeout: 20000 });
    const docs = (Array.isArray(r.data?.documents) ? r.data.documents : [])
      .map(normaliseCatalogEntry).filter((d: CatalogDocument | null): d is CatalogDocument => d !== null);
    if (!docs.length) throw new Error('empty catalog');
    try { await kvStore.setex(CATALOG_CACHE_KEY, CATALOG_TTL_SECONDS, JSON.stringify(docs)); } catch { /* serve uncached */ }
    return docs;
  } catch (error: any) {
    logger.error('Setu DigiLocker catalog fetch failed', setuError(error));
    if (!isProduction()) return mockCatalog();
    throw new DigilockerError('unavailable', 'DigiLocker is not responding right now. Please try again in a few minutes.');
  }
}

/** Downloads the file Setu points to (a short-lived link) and checks it is a PDF of sane size. */
async function downloadFile(fileUrl: string): Promise<Buffer> {
  let url: URL;
  try { url = new URL(fileUrl); } catch { throw new DigilockerError('unavailable', 'DigiLocker returned an invalid file link.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !isProduction())) {
    throw new DigilockerError('unavailable', 'DigiLocker returned an invalid file link.');
  }
  const r = await axios.get(url.toString(), {
    responseType: 'arraybuffer', timeout: 30000, maxContentLength: MAX_FILE_BYTES, maxBodyLength: MAX_FILE_BYTES, maxRedirects: 3,
  });
  const content = Buffer.from(r.data);
  if (content.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new DigilockerError('unavailable', 'DigiLocker did not return a PDF for this document.');
  }
  return content;
}

/** A clearly labelled sample PDF, served outside production instead of a real document. */
export function samplePdf(doc: CatalogDocument, parameters: Array<{ name: string; value: string }>, place: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 56, info: { Title: `SAMPLE - ${doc.description}` } });
    const chunks: Buffer[] = [];
    const stream = pdf as unknown as NodeJS.ReadableStream;
    stream.on('data', (c: Buffer | Uint8Array) => chunks.push(Buffer.from(c)));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    pdf.fontSize(10).fillColor('#b91c1c').text('SAMPLE DOCUMENT - DigiLocker sandbox / development mode. Not a government record.', { align: 'center' });
    pdf.moveDown(1.5).fillColor('#111827').fontSize(18).text(doc.description);
    pdf.moveDown(0.3).fontSize(11).fillColor('#4b5563').text(doc.orgName);
    pdf.moveDown(1.2).fillColor('#111827').fontSize(11);
    if (place) pdf.text(`Property: ${place}`).moveDown(0.4);
    for (const p of parameters) {
      const label = doc.parameters.find(x => x.name === p.name)?.description ?? p.name;
      pdf.text(`${label}: ${p.value}`).moveDown(0.2);
    }
    pdf.moveDown(1.2).fontSize(9).fillColor('#6b7280')
      .text(`Document type ${doc.docType}, issuer ${doc.orgId}. In production this is the issuer's signed PDF, pulled from DigiLocker through Setu.`);
    pdf.end();
  });
}

/**
 * Pulls one document from DigiLocker for a consented request id and returns the PDF.
 * Outside production a "mock" session (no Setu credentials) gets a labelled sample, and so does a
 * sandbox pull that fails for any reason other than the consent (the sandbox has no real issuers).
 */
export async function pullDocument(
  sessionId: string,
  doc: CatalogDocument,
  parameters: Array<{ name: string; value: string }>,
  opts: { place?: string } = {},
): Promise<PulledDocument> {
  if (sessionId === 'mock') {
    if (isProduction()) throw new DigilockerError('reconnect', 'Please connect DigiLocker again.');
    return { content: await samplePdf(doc, parameters, opts.place ?? ''), sample: true };
  }
  try {
    const r = await axios.post(
      `${baseUrl()}/api/digilocker/${encodeURIComponent(sessionId)}/document`,
      { docType: doc.docType, orgId: doc.orgId, format: 'pdf', consent: 'Y', parameters },
      { headers: getSetuHeaders(), timeout: 30000 },
    );
    const fileUrl = r.data?.fileUrl;
    if (typeof fileUrl !== 'string' || !fileUrl) throw new DigilockerError('unavailable', 'DigiLocker returned no file for this document.');
    return { content: await downloadFile(fileUrl), sample: false };
  } catch (error: any) {
    const e = classify(error);
    logger.error('Setu DigiLocker document pull failed', { kind: e.kind, ...setuError(error) });
    if (!isProduction() && e.kind !== 'reconnect') {
      return { content: await samplePdf(doc, parameters, opts.place ?? ''), sample: true };
    }
    throw e;
  }
}
