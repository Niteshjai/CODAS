import { createHash } from 'node:crypto'
import type pg from 'pg'
import { canonicalJson } from '../audit/auditLog.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import type { Consent } from './consents.js'
import { DATA_SCOPE_LABELS, PURPOSE_LABELS } from './vocabulary.js'
import { textPdf, type PdfLine } from './pdf.js'

// A downloadable receipt for each consent, as JSON and as PDF. It states what the institution
// recorded: purpose, data covered, validity, how it was collected, and the current status. The
// sha256 covers every field except issuedAt, so two downloads of an unchanged consent carry the
// same hash, and any change (a revocation) gives a different one.
//
// Wording is factual only. The institution is the data fiduciary and holds the evidence of
// consent; AssetMap processes on its instructions. No certification or compliance claims.

const COLLECTED_BY_LABELS: Record<Consent['collectedBy'], string> = {
  institution_digital: 'By the organisation, digitally',
  institution_assisted: 'By the organisation, assisted (in branch or by an agent)',
  account_aggregator: 'Through an Account Aggregator',
}

export interface ConsentReceipt {
  receiptVersion: 1
  consentId: string
  customerId: string
  organisation: { id: string; name: string }
  processor: string
  purpose: { code: string; description: string }
  dataScopes: { code: string; description: string }[]
  grantedAt: string
  expiresAt: string
  status: Consent['status']
  revokedAt: string | null
  revocationReason: string | null
  collectedBy: { code: string; description: string }
  artifactId: string | null
  evidenceRef: string | null
  recordedAt: string
  sha256: string
  issuedAt: string
}

export async function buildReceipt(client: pg.PoolClient, ctx: TenantContext, consent: Consent, now = new Date()): Promise<ConsentReceipt> {
  const org = (await tenantRows(client, ctx, `SELECT id, legal_name, display_name FROM b2b.organizations WHERE id = $1`, [ctx.orgId]))[0]
  const body = {
    receiptVersion: 1 as const,
    consentId: consent.id,
    customerId: consent.customerId,
    organisation: { id: ctx.orgId, name: String(org?.legal_name ?? '') },
    processor: 'AssetMap (technology service provider, processing on the organisation\'s instructions)',
    purpose: { code: consent.purpose, description: PURPOSE_LABELS[consent.purpose] },
    dataScopes: consent.dataScopes.map(s => ({ code: s, description: DATA_SCOPE_LABELS[s] })),
    grantedAt: consent.grantedAt,
    expiresAt: consent.expiresAt,
    status: consent.status,
    revokedAt: consent.revokedAt,
    revocationReason: consent.revocationReason,
    collectedBy: { code: consent.collectedBy, description: COLLECTED_BY_LABELS[consent.collectedBy] },
    artifactId: consent.artifactId,
    evidenceRef: consent.evidenceRef,
    recordedAt: consent.recordedAt,
  }
  return { ...body, sha256: createHash('sha256').update(canonicalJson(body)).digest('hex'), issuedAt: now.toISOString() }
}

const IST = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
const when = (iso: string | null) => (iso ? `${IST.format(new Date(iso))} IST (${iso})` : '-')

export function receiptPdf(r: ConsentReceipt): Buffer {
  const lines: PdfLine[] = [
    { text: 'Consent receipt', size: 18, bold: true, gap: 8 },
    { text: `Organisation (data fiduciary): ${r.organisation.name}`, bold: true },
    { text: `Processor: ${r.processor}`, gap: 10 },
    { text: 'Consent', size: 12, bold: true },
    { text: `Consent ID: ${r.consentId}` },
    { text: `Customer reference (pseudonymous): ${r.customerId}` },
    { text: `Organisation's consent artefact ID: ${r.artifactId ?? '-'}` },
    { text: `Status: ${r.status.toUpperCase()}`, bold: true, gap: 10 },
    { text: 'Purpose', size: 12, bold: true },
    { text: `${r.purpose.description} (${r.purpose.code})`, gap: 10 },
    { text: 'Data covered', size: 12, bold: true },
    ...r.dataScopes.map(s => ({ text: `- ${s.description} (${s.code})` })),
    { text: '', gap: 4 },
    { text: 'Validity', size: 12, bold: true },
    { text: `Granted: ${when(r.grantedAt)}` },
    { text: `Expires: ${when(r.expiresAt)}` },
    ...(r.revokedAt ? [{ text: `Revoked: ${when(r.revokedAt)}, reason: ${r.revocationReason}` }] : []),
    { text: '', gap: 4 },
    { text: 'Collection', size: 12, bold: true },
    { text: `Collected: ${r.collectedBy.description}` },
    { text: `Evidence reference held by the organisation: ${r.evidenceRef ?? '-'}` },
    { text: `Recorded with AssetMap: ${when(r.recordedAt)}`, gap: 14 },
    { text: `Receipt data SHA-256: ${r.sha256}`, size: 8 },
    { text: `Issued: ${when(r.issuedAt)}`, size: 8, gap: 10 },
    { text: 'This receipt records the consent as reported by the organisation, which holds the evidence of consent.', size: 8 },
    { text: 'To withdraw consent, or for questions about how your data is used, contact the organisation.', size: 8 },
    { text: 'When a consent is withdrawn or expires, AssetMap stops providing the data and deletes data it no longer covers.', size: 8 },
  ]
  return textPdf(lines, { title: `Consent receipt ${r.consentId}`, creationDate: new Date(r.issuedAt) })
}
