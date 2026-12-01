import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantContext, withPlatformTenant } from '../tenancy/context.js'
import type { Statement } from './statement.js'

// GST invoice HOOK. AssetMap's accounting system issues the actual tax invoices (numbering series,
// e-invoicing / IRN where applicable, filing). This module only prepares a DRAFT from a statement
// and the institution's billing profile, through a replaceable InvoiceGenerator, so an accounting
// integration can be plugged in later.
//
// TODO(verify with a chartered accountant) before any invoice is issued: the SAC code for these
// services, the GST rate, place-of-supply rules, whether e-invoicing applies, invoice numbering,
// and the mandatory fields. Nothing here is tax advice. The supplier's details come from the
// environment (B2B_SUPPLIER_LEGAL_NAME, B2B_SUPPLIER_GSTIN, B2B_SUPPLIER_STATE_CODE,
// B2B_GST_SAC_CODE, B2B_GST_RATE_BPS); missing ones are listed on the draft instead of guessed.

export const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/

export interface BillingProfile { legalName: string; gstin: string | null; stateCode: string; address: string | null }
export interface SupplierDetails { legalName: string | null; gstin: string | null; stateCode: string | null; sacCode: string | null; gstRateBps: number | null }

export function supplierFromEnv(env = process.env): SupplierDetails {
  const rate = env.B2B_GST_RATE_BPS ? Number(env.B2B_GST_RATE_BPS) : null
  return {
    legalName: env.B2B_SUPPLIER_LEGAL_NAME?.trim() || null,
    gstin: env.B2B_SUPPLIER_GSTIN?.trim() || null,
    stateCode: env.B2B_SUPPLIER_STATE_CODE?.trim() || null,
    sacCode: env.B2B_GST_SAC_CODE?.trim() || null,
    gstRateBps: rate !== null && Number.isInteger(rate) && rate >= 0 && rate <= 2800 ? rate : null,
  }
}

export interface InvoiceDraft {
  status: 'draft_for_review' | 'incomplete'
  disclaimer: string
  missingFields: string[]
  supplier: SupplierDetails
  recipient: BillingProfile | null
  placeOfSupplyStateCode: string | null
  supplyType: 'intra_state' | 'inter_state' | null
  period: string
  lines: { description: string; sacCode: string | null; taxableValuePaise: number }[]
  taxableValuePaise: number
  taxes: { type: 'CGST' | 'SGST' | 'IGST'; rateBps: number; amountPaise: number }[]
  totalPaise: number
}

export interface InvoiceGenerator {
  readonly name: string
  generate(input: { statement: Statement; recipient: BillingProfile | null; supplier: SupplierDetails }): Promise<InvoiceDraft>
}

export const draftGstInvoice: InvoiceGenerator = {
  name: 'draft',
  async generate({ statement, recipient, supplier }) {
    const missing: string[] = []
    if (!supplier.legalName) missing.push('supplier.legalName (B2B_SUPPLIER_LEGAL_NAME)')
    if (!supplier.gstin) missing.push('supplier.gstin (B2B_SUPPLIER_GSTIN)')
    if (!supplier.stateCode) missing.push('supplier.stateCode (B2B_SUPPLIER_STATE_CODE)')
    if (!supplier.sacCode) missing.push('sacCode (B2B_GST_SAC_CODE)')
    if (supplier.gstRateBps === null) missing.push('gstRate (B2B_GST_RATE_BPS)')
    if (!recipient) missing.push('recipient billing profile (npm run org -- set-billing-profile)')
    if (statement.environment !== 'production') missing.push('a production statement (sandbox usage is not billed)')

    const lines = statement.lines.filter(l => l.amountPaise > 0).map(l => ({ description: `${l.description} (${statement.month})`, sacCode: supplier.sacCode, taxableValuePaise: l.amountPaise }))
    const taxable = lines.reduce((s, l) => s + l.taxableValuePaise, 0)
    // Place of supply: the recipient's state for a registered recipient (TODO verify with a CA)
    const place = recipient?.stateCode ?? null
    const supplyType = supplier.stateCode && place ? (supplier.stateCode === place ? 'intra_state' : 'inter_state') : null
    const taxes: InvoiceDraft['taxes'] = []
    if (supplier.gstRateBps !== null && supplyType) {
      if (supplyType === 'intra_state') {
        const half = supplier.gstRateBps / 2
        taxes.push({ type: 'CGST', rateBps: half, amountPaise: Math.round((taxable * half) / 10_000) })
        taxes.push({ type: 'SGST', rateBps: half, amountPaise: Math.round((taxable * half) / 10_000) })
      } else {
        taxes.push({ type: 'IGST', rateBps: supplier.gstRateBps, amountPaise: Math.round((taxable * supplier.gstRateBps) / 10_000) })
      }
    }
    return {
      status: missing.length ? 'incomplete' : 'draft_for_review',
      disclaimer: 'Draft prepared from metered usage for review by a chartered accountant. It is NOT a tax invoice: the invoice number, date, SAC, rates, place of supply and any e-invoicing must be confirmed and the invoice issued from the accounting system.',
      missingFields: missing, supplier, recipient, placeOfSupplyStateCode: place, supplyType, period: statement.month,
      lines, taxableValuePaise: taxable, taxes, totalPaise: taxable + taxes.reduce((s, t) => s + t.amountPaise, 0),
    }
  },
}

let generator: InvoiceGenerator = draftGstInvoice
export function setInvoiceGenerator(g: InvoiceGenerator | null): void { generator = g ?? draftGstInvoice }
export const invoiceGenerator = (): InvoiceGenerator => generator

// ---- billing profiles (org-level; set by AssetMap from the institution's details) ----------------

export async function getBillingProfile(client: pg.PoolClient, orgId: string): Promise<BillingProfile | null> {
  const r = (await client.query(`SELECT * FROM b2b.billing_profiles WHERE org_id = $1`, [orgId])).rows[0]
  return r ? { legalName: r.legal_name, gstin: r.gstin, stateCode: r.state_code, address: r.address } : null
}

export async function setBillingProfile(orgId: string, input: BillingProfile, opts: { operator: string }): Promise<BillingProfile> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const gstin = input.gstin?.trim().toUpperCase() || null
  if (gstin && !GSTIN.test(gstin)) throw new ApiError(400, 'VALIDATION_ERROR', 'gstin is not a valid GSTIN format')
  if (!/^[0-9]{2}$/.test(input.stateCode)) throw new ApiError(400, 'VALIDATION_ERROR', 'stateCode must be the two-digit GST state code')
  if (gstin && gstin.slice(0, 2) !== input.stateCode) throw new ApiError(400, 'VALIDATION_ERROR', 'The GSTIN does not belong to the given state code')
  return withPlatformTenant(tenantContext(orgId, 'production'), async client => {
    await client.query(`
      INSERT INTO b2b.billing_profiles (org_id, legal_name, gstin, state_code, address, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (org_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, gstin = EXCLUDED.gstin, state_code = EXCLUDED.state_code,
        address = EXCLUDED.address, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [orgId, input.legalName.trim(), gstin, input.stateCode, input.address?.trim() || null, opts.operator])
    // The audit log records that the profile changed, not its contents
    await appendAuditEvent(client, orgId, { action: 'billing_profile.updated', actorType: 'platform_operator', actorId: opts.operator, resourceType: 'billing_profile', resourceId: orgId, metadata: { gstin: gstin !== null } })
    return (await getBillingProfile(client, orgId))!
  })
}
