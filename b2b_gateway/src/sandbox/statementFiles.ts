import PDFDocument from 'pdfkit'
import { zipSync, strToU8 } from 'fflate'
import { Rng } from './rng.js'
import { inr } from './bankStyles.js'
import type { TxnMode } from '../statements/types.js'
import { FICTIONAL_BANK_PRODUCERS } from '../statements/integrity/expectations.js'

// Synthetic bank statement FILES for tests and the sandbox: digital PDF (real text layer), CSV, XLSX,
// scanned-style PDF (page images only) and password-protected PDF, with the ground truth (the rows a
// parser must read back) next to each file. Deterministic for a given seed.
//
// Everything is invented: the five fictional banks of bankStyles.ts, made-up narrations and
// employers, an obviously synthetic account number. NO real bank's layout is imitated: these layouts
// exist only so the parser framework has something to be tested against (TODO(verify with real
// sample) applies to every template that reads them).

export type FileKind = 'pdf' | 'csv' | 'xlsx' | 'scanned_pdf' | 'encrypted_pdf'
export type LayoutId = 'saffron' | 'deccan' | 'konkan' | 'indus_coop' | 'zenith'

export interface ExpectedRow {
  date: string; valueDate: string | null; narration: string
  debitPaise: number | null; creditPaise: number | null; balancePaise: number
  mode: TxnMode; reference: string | null
}
export interface GeneratedStatement {
  bytes: Buffer
  filename: string
  contentType: string
  layout: LayoutId
  password: string | null
  expected: { rows: ExpectedRow[]; openingPaise: number; closingPaise: number; periodStart: string; periodEnd: string; accountNumber: string; accountMasked: string; bankName: string }
}

/** A row given explicitly (statement personas, ground-truth tests): the balance is computed. */
export interface ScriptedRow {
  date: string; narration: string; debitPaise?: number; creditPaise?: number; mode: TxnMode; reference?: string | null
  /** Print this balance instead of the computed one (integrity test sets: a broken balance, an edited amount, a copied page) */
  printedBalancePaise?: number
}

/**
 * PDF-level variants for the integrity test set (ADR 0014, Phase 3). Each one changes ONE thing about the
 * file, so the signal it should raise is known. All of it is synthetic: nothing imitates a real bank's file.
 */
export interface PdfVariants {
  /** Producer / Creator written into the PDF info (default: what the fictional bank's engine writes) */
  producer?: string
  creator?: string
  /** PDF CreationDate / ModDate (default: creation two days after the period ends, no ModDate) */
  creationDate?: Date
  modDate?: Date
  /** Append an incremental update (a second cross-reference section) to the file (not with a password) */
  appendRevision?: boolean
  /** Display-order row indexes whose amount cells are drawn in another font */
  mixedFontRows?: number[]
  /** Display-order row indexes whose narration cell gets other text drawn over it */
  overdrawRows?: number[]
  /** Shift every item of this page horizontally by dx points */
  shiftPage?: { page: number; dx: number }
  /** Draw a small image on this page */
  imagePage?: number
  /** This page has another size (Letter) */
  oddSizePage?: number
}

export interface GenerateOptions {
  seed: string
  /** Use these rows (in this order) instead of random ones; `rows` is then ignored */
  script?: { openingPaise: number; rows: ScriptedRow[] }
  layout: LayoutId
  kind: FileKind
  rows?: number
  /** Narrations longer than this wrap onto further lines (PDF) */
  wrapAt?: number
  password?: string
  /** XLSX: write dates as real date serials with a date style instead of text */
  xlsxDateSerials?: boolean
  /** Rows per PDF page before a new page (with the header repeated) */
  rowsPerPage?: number
  /** List the rows newest first */
  newestFirst?: boolean
  /** Drop the Opening / Closing balance rows */
  omitBalanceRows?: boolean
  /** Replace n rows' amount with garbage (unreadable rows a parser must reject) */
  garbleRows?: number
  /** PDF-level variants (kind 'pdf' only) */
  pdf?: PdfVariants
}

const MENU: { narration: (r: Rng) => string; dir: 'debit' | 'credit'; mode: TxnMode; min: number; max: number; ref?: boolean }[] = [
  { narration: r => `UPI-${r.pick(['SWIGGY', 'ZOMATO', 'BIGBASKET', 'CHAI POINT'])}-${r.digits(12)}-PAYMENT`, dir: 'debit', mode: 'UPI', min: 90, max: 2500 },
  { narration: r => `NEFT-${r.pick(['BLUEHILL SYSTEMS PVT LTD', 'NORTHWIND LOGISTICS LTD'])}-SALARY ${r.pick(['APR', 'MAY', 'JUN'])}`, dir: 'credit', mode: 'NEFT', min: 40000, max: 90000 },
  { narration: r => `ATM WDL ${r.pick(['MG ROAD', 'STATION RD', 'CITY CENTRE'])} ${r.digits(4)}`, dir: 'debit', mode: 'ATM', min: 1000, max: 10000 },
  { narration: r => `IMPS-${r.digits(10)}-${r.pick(['RAVI K', 'ANITA S', 'MEERA P'])}-FAMILY SUPPORT`, dir: 'credit', mode: 'IMPS', min: 500, max: 15000 },
  { narration: r => `NACH DR ${r.pick(['HOME LOAN EMI', 'MUTUAL FUND SIP', 'INSURANCE PREMIUM'])} ${r.digits(8)}`, dir: 'debit', mode: 'NACH', min: 2000, max: 30000 },
  { narration: r => `POS ${r.pick(['BLUE MART', 'URBAN STYLE', 'FUEL STOP'])} ${r.digits(6)}`, dir: 'debit', mode: 'POS', min: 150, max: 6000 },
  { narration: r => `CHQ DEP CLG ${r.digits(6)} ${r.pick(['BHARAT TRADERS', 'LAKSHMI STORES'])}`, dir: 'credit', mode: 'CHEQUE', min: 3000, max: 60000, ref: true },
  { narration: r => `BBPS ${r.pick(['ELECTRICITY', 'BROADBAND', 'WATER'])} BILL ${r.digits(8)}`, dir: 'debit', mode: 'BBPS', min: 300, max: 4000 },
  { narration: r => `RTGS-${r.pick(['SUNRISE REALTY LLP', 'DELTA CONSTRUCTIONS'])}-${r.digits(10)}`, dir: 'credit', mode: 'RTGS', min: 200000, max: 500000 },
  { narration: () => 'INT PD SB INTEREST', dir: 'credit', mode: 'OTHER', min: 50, max: 900 },
]

interface Col { role: string; label: string; x: number; w: number; align: 'left' | 'right' }
interface Layout {
  bankName: string
  cols: Col[]
  date(iso: string): string
  /** cell text by role for a row */
  cells(row: ExpectedRow, rng: Rng): Record<string, string>
  balance(paise: number): string
  openingLabel: string
  closingLabel: string
  periodLabel: string
}

const parts = (iso: string) => { const [y, m, d] = iso.split('-'); return { y, m, d, mi: Number(m) - 1 } }
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const rs = (paise: number) => inr(Math.abs(paise) / 100)
const crdr = (paise: number) => `${rs(paise)} ${paise < 0 ? 'Dr' : 'Cr'}`

const LAYOUTS: Record<LayoutId, Layout> = {
  saffron: {
    bankName: 'SAFFRON BANK', openingLabel: 'Opening Balance', closingLabel: 'Closing Balance', periodLabel: 'Statement Period',
    cols: [
      { role: 'date', label: 'Date', x: 36, w: 46, align: 'left' }, { role: 'narration', label: 'Narration', x: 88, w: 150, align: 'left' },
      { role: 'ref', label: 'Chq/Ref No', x: 244, w: 62, align: 'left' }, { role: 'debit', label: 'Withdrawal Amt.', x: 312, w: 62, align: 'right' },
      { role: 'credit', label: 'Deposit Amt.', x: 380, w: 62, align: 'right' }, { role: 'balance', label: 'Closing Balance', x: 448, w: 80, align: 'right' },
    ],
    date: iso => { const p = parts(iso); return `${p.d}/${p.m}/${p.y.slice(2)}` },
    cells: r => ({ debit: r.debitPaise ? rs(r.debitPaise) : '', credit: r.creditPaise ? rs(r.creditPaise) : '', ref: r.reference ?? '' }),
    balance: crdr,
  },
  deccan: {
    bankName: 'DECCAN STATE BANK', openingLabel: 'Opening Balance', closingLabel: 'Closing Balance', periodLabel: 'Period',
    cols: [
      { role: 'date', label: 'Txn Date', x: 36, w: 56, align: 'left' }, { role: 'narration', label: 'Particulars', x: 98, w: 170, align: 'left' },
      { role: 'amount', label: 'Amount', x: 274, w: 70, align: 'right' }, { role: 'type', label: 'Dr/Cr', x: 350, w: 50, align: 'left' },
      { role: 'balance', label: 'Balance', x: 406, w: 90, align: 'right' },
    ],
    date: iso => { const p = parts(iso); return `${p.d} ${MON[p.mi]} ${p.y}` },
    cells: r => ({ amount: rs((r.debitPaise ?? r.creditPaise)!), type: r.debitPaise ? 'Debit' : 'Credit' }),
    balance: p => (p < 0 ? `-${rs(p)}` : rs(p)),
  },
  konkan: {
    bankName: 'KONKAN BANK', openingLabel: 'Opening Balance', closingLabel: 'Closing Balance', periodLabel: 'Statement Period',
    cols: [
      { role: 'date', label: 'Date', x: 36, w: 56, align: 'left' }, { role: 'narration', label: 'Narration', x: 98, w: 160, align: 'left' },
      { role: 'ref', label: 'Chq/Ref No', x: 264, w: 62, align: 'left' }, { role: 'amount', label: 'Amount', x: 332, w: 80, align: 'right' },
      { role: 'balance', label: 'Balance', x: 418, w: 90, align: 'right' },
    ],
    date: iso => { const p = parts(iso); return `${p.d}-${p.m}-${p.y}` },
    cells: r => ({ amount: r.debitPaise ? `-${rs(r.debitPaise)}` : rs(r.creditPaise!), ref: r.reference ?? '' }),
    balance: p => (p < 0 ? `-${rs(p)}` : rs(p)),
  },
  indus_coop: {
    bankName: 'INDUS VALLEY CO-OPERATIVE BANK', openingLabel: 'Opening Balance', closingLabel: 'Closing Balance', periodLabel: 'Statement Period',
    cols: [
      { role: 'date', label: 'Date', x: 36, w: 56, align: 'left' }, { role: 'narration', label: 'Particulars', x: 98, w: 190, align: 'left' },
      { role: 'amount', label: 'Amount', x: 294, w: 80, align: 'right' }, { role: 'balance', label: 'Balance', x: 380, w: 100, align: 'right' },
    ],
    date: iso => { const p = parts(iso); return `${p.d}.${p.m}.${p.y}` },
    cells: r => ({ amount: r.debitPaise ? `(${rs(r.debitPaise)})` : rs(r.creditPaise!) }),
    balance: crdr,
  },
  zenith: {
    bankName: 'ZENITH BANK', openingLabel: 'Opening Balance', closingLabel: 'Closing Balance', periodLabel: 'Statement Period',
    cols: [
      { role: 'date', label: 'Txn Date', x: 36, w: 52, align: 'left' }, { role: 'value_date', label: 'Value Date', x: 92, w: 52, align: 'left' },
      { role: 'narration', label: 'Narration', x: 150, w: 150, align: 'left' }, { role: 'mode', label: 'Mode', x: 312, w: 36, align: 'left' },
      { role: 'amount', label: 'Amount', x: 352, w: 70, align: 'right' }, { role: 'type', label: 'D/C', x: 430, w: 24, align: 'left' },
      { role: 'balance', label: 'Balance', x: 458, w: 86, align: 'right' },
    ],
    date: iso => iso,
    cells: r => ({ amount: `Rs. ${rs((r.debitPaise ?? r.creditPaise)!)}`, type: r.debitPaise ? 'D' : 'C', mode: r.mode === 'OTHER' ? 'INT' : r.mode, value_date: r.valueDate ?? r.date }),
    balance: p => (p < 0 ? `-${rs(p)}` : rs(p)),
  },
}

const ACCOUNT = '99900045672381'      // obviously synthetic
const DEFAULT_PASSWORD = 'Test-Pass-4821'

function buildRows(o: GenerateOptions): { rows: ExpectedRow[]; opening: number } {
  if (o.script) {
    let bal = o.script.openingPaise
    return {
      opening: o.script.openingPaise,
      rows: o.script.rows.map(r => {
        bal += (r.creditPaise ?? 0) - (r.debitPaise ?? 0)
        return { date: r.date, valueDate: r.date, narration: r.narration, debitPaise: r.debitPaise ?? null, creditPaise: r.creditPaise ?? null, balancePaise: r.printedBalancePaise ?? bal, mode: r.mode, reference: r.reference ?? null }
      }),
    }
  }
  const r = new Rng(`statement:${o.seed}:${o.layout}`)
  const n = o.rows ?? 24
  const opening = r.int(20000, 90000) * 100
  let balance = opening
  let day = new Date(Date.UTC(2026, 3, 1))
  const rows: ExpectedRow[] = []
  for (let i = 0; i < n; i++) {
    day = new Date(day.getTime() + r.int(0, 2) * 86_400_000)
    let m = r.pick(MENU)
    let amount = r.int(m.min, m.max) * 100 + r.int(0, 99)
    if (m.dir === 'debit' && amount > balance) { m = MENU[8]; amount = r.int(m.min, m.max) * 100 }     // keep the balance positive
    const date = day.toISOString().slice(0, 10)
    const narration = m.narration(r)
    const debit = m.dir === 'debit' ? amount : null
    const credit = m.dir === 'credit' ? amount : null
    balance += (credit ?? 0) - (debit ?? 0)
    const reference = m.ref || r.chance(0.3) ? r.digits(6 + r.int(0, 6)) : null
    rows.push({ date, valueDate: date, narration, debitPaise: debit, creditPaise: credit, balancePaise: balance, mode: m.mode, reference })
  }
  return { rows, opening }
}

const wrap = (text: string, width: number): string[] => {
  const lines: string[] = []
  let cur = ''
  for (const w of text.split(' ')) {
    if (cur && (cur + ' ' + w).length > width) { lines.push(cur); cur = w } else cur = cur ? `${cur} ${w}` : w
  }
  if (cur) lines.push(cur)
  return lines
}

// ---- painters: the same layout drawn as a text PDF or as a page image --------------------------

interface Painter {
  page(o?: { letter?: boolean }): void
  text(s: string, x: number, y: number, o: { w: number; align: 'left' | 'right'; bold?: boolean; size?: number; font?: string }): void
  image?(png: Buffer, x: number, y: number, w: number, h: number): void
  finish(): Promise<Buffer>
}

function pdfPainter(password?: string, info?: Record<string, unknown>): Painter {
  const doc = new PDFDocument({ size: 'A4', margin: 36, autoFirstPage: false, ...(info ? { info } : {}), ...(password ? { userPassword: password, ownerPassword: `${password}-owner`, pdfVersion: '1.7ext3' } : {}) })
  const chunks: Buffer[] = []
  doc.on('data', c => chunks.push(c))
  return {
    page: o => { doc.addPage(o?.letter ? { size: 'LETTER', margin: 36 } : undefined) },
    image: (png, x, y, w, h) => { doc.image(png, x, y, { width: w, height: h }) },
    text: (s, x, y, o) => { doc.font(o.font ?? (o.bold ? 'Helvetica-Bold' : 'Helvetica')).fontSize(o.size ?? 7).text(s, x, y, o.align === 'right' ? { width: o.w, align: 'right', lineBreak: false } : { lineBreak: false }) },
    finish: () => new Promise(res => { doc.on('end', () => res(Buffer.concat(chunks))); doc.end() }),
  }
}

async function imagePainter(): Promise<Painter> {
  const { createCanvas } = await import('@napi-rs/canvas')
  const S = 3
  const pages: Buffer[] = []
  let canvas = createCanvas(595 * S, 842 * S)
  let ctx = canvas.getContext('2d')
  const fresh = () => { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.fillStyle = '#000000' }
  let started = false
  const flush = () => { if (started) pages.push(canvas.toBuffer('image/png')) }
  return {
    page: () => { flush(); canvas = createCanvas(595 * S, 842 * S); ctx = canvas.getContext('2d'); fresh(); started = true },
    text: (s, x, y, o) => {
      ctx.font = `${o.bold ? 'bold ' : ''}${(o.size ?? 7) * S}px Arial`
      ctx.textBaseline = 'top'
      ctx.textAlign = o.align
      ctx.fillText(s, (o.align === 'right' ? x + o.w : x) * S, y * S)
    },
    finish: async () => {
      flush()
      const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: false })
      const chunks: Buffer[] = []
      doc.on('data', c => chunks.push(c))
      for (const png of pages) { doc.addPage(); doc.image(png, 0, 0, { width: 595.28, height: 841.89 }) }
      return new Promise(res => { doc.on('end', () => res(Buffer.concat(chunks))); doc.end() })
    },
  }
}

function drawStatement(base: Painter, L: Layout, o: GenerateOptions, rows: ExpectedRow[], opening: number, closing: number, period: [string, string], tiny?: Buffer): void {
  const V = o.pdf ?? {}
  let pageNo = 0
  // every text of a page can be shifted (a page typeset with other margins)
  const p: Painter = { ...base, text: (s, x, y, t) => base.text(s, x + (V.shiftPage && V.shiftPage.page === pageNo ? V.shiftPage.dx : 0), y, t) }
  const perPage = o.rowsPerPage ?? 20
  const wrapAt = o.wrapAt ?? 30
  const shown = o.newestFirst ? [...rows].reverse() : rows
  let y = 0
  let rowOnPage = 0
  let rowIndex = 0
  const header = () => {
    pageNo++
    p.page({ letter: V.oddSizePage === pageNo })
    if (V.imagePage === pageNo && tiny && base.image) base.image(tiny, 470, 24, 40, 40)
    p.text(L.bankName, 36, 40, { w: 400, align: 'left', bold: true, size: 11 })
    p.text(`${L.periodLabel}: ${L.date(period[0])} to ${L.date(period[1])}`, 36, 58, { w: 400, align: 'left' })
    p.text(`Account No: ${ACCOUNT}`, 36, 68, { w: 400, align: 'left' })
    p.text('Customer: Test Customer (fictional)', 36, 78, { w: 400, align: 'left' })
    for (const c of L.cols) p.text(c.label, c.x, 100, { w: c.w, align: c.align, bold: true })
    y = 114; rowOnPage = 0
  }
  const balRow = (label: string, value: number) => {
    p.text(label, L.cols.find(c => c.role === 'narration')!.x, y, { w: 150, align: 'left' })
    const bal = L.cols.find(c => c.role === 'balance')!
    p.text(L.balance(value), bal.x, y, { w: bal.w, align: bal.align })
    y += 11
  }
  header()
  if (!o.omitBalanceRows) balRow(L.openingLabel, opening)
  let garble = o.garbleRows ?? 0
  for (const r of shown) {
    const lines = wrap(r.narration, wrapAt)
    if (rowOnPage >= perPage || y + lines.length * 10 > 760) { p.text(`Page ${pageNo}`, 280, 800, { w: 40, align: 'left' }); header() }
    const cells: Record<string, string> = { date: L.date(r.date), narration: lines[0], balance: L.balance(r.balancePaise), ...L.cells(r, new Rng('x')) }
    if (garble > 0) {
      for (const k of ['debit', 'credit', 'amount']) if (cells[k]) cells[k] = 'Rs.??'
      garble--
    }
    const mixed = V.mixedFontRows?.includes(rowIndex)
    for (const c of L.cols) if (cells[c.role]) p.text(cells[c.role], c.x, y, { w: c.w, align: c.align, ...(mixed && ['debit', 'credit', 'amount'].includes(c.role) ? { font: 'Courier-Bold', size: 8 } : {}) })
    if (V.overdrawRows?.includes(rowIndex)) p.text('REVERSAL ENTRY ADJ', L.cols.find(c => c.role === 'narration')!.x + 0.5, y + 0.5, { w: 150, align: 'left' })
    rowIndex++
    for (let i = 1; i < lines.length; i++) p.text(lines[i], L.cols.find(c => c.role === 'narration')!.x, y + i * 9, { w: 150, align: 'left' })
    y += 11 + (lines.length - 1) * 9
    rowOnPage++
  }
  if (!o.omitBalanceRows) balRow(L.closingLabel, closing)
  p.text(`Page ${pageNo}`, 280, 800, { w: 40, align: 'left' })
}

// ---- tabular -----------------------------------------------------------------------------------

function tableRows(L: Layout, o: GenerateOptions, rows: ExpectedRow[], opening: number, closing: number, period: [string, string]): string[][] {
  const out: string[][] = [[L.bankName], [`${L.periodLabel}: ${L.date(period[0])} to ${L.date(period[1])}`], [`Account No: ${ACCOUNT}`], [], L.cols.map(c => c.label)]
  const blank = () => L.cols.map(() => '')
  const idx = (role: string) => L.cols.findIndex(c => c.role === role)
  const bal = (label: string, v: number) => { const r = blank(); r[idx('narration')] = label; r[idx('balance')] = L.balance(v); return r }
  if (!o.omitBalanceRows) out.push(bal(L.openingLabel, opening))
  let garble = o.garbleRows ?? 0
  for (const r of o.newestFirst ? [...rows].reverse() : rows) {
    const cells: Record<string, string> = { date: L.date(r.date), narration: r.narration, balance: L.balance(r.balancePaise), ...L.cells(r, new Rng('x')) }
    if (garble > 0) { for (const k of ['debit', 'credit', 'amount']) if (cells[k]) cells[k] = 'Rs.??'; garble-- }
    out.push(L.cols.map(c => cells[c.role] ?? ''))
  }
  if (!o.omitBalanceRows) out.push(bal(L.closingLabel, closing))
  return out
}

const csvCell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const colName = (i: number) => String.fromCharCode(65 + i)

function xlsx(rows: string[][], dateCol: number, serials: boolean): Buffer {
  const serial = (iso: string) => Math.round(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000) + 25569
  const body = rows.map((cells, ri) => `<row r="${ri + 1}">${cells.map((v, ci) => {
    if (!v) return ''
    const ref = `${colName(ci)}${ri + 1}`
    if (serials && ci === dateCol && /^\d{4}-\d{2}-\d{2}$/.test(v)) return `<c r="${ref}" s="1"><v>${serial(v)}</v></c>`
    return `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`
  }).join('')}</row>`).join('')
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Statement" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/styles.xml': strToU8('<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>'),
    'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`),
  }
  return Buffer.from(zipSync(files))
}

/**
 * Append an incremental update (a new object, a second cross-reference section, a trailer pointing at the
 * first with /Prev) to an unencrypted PDF, the way a tool that edits and saves the file again does.
 */
export function appendIncrementalUpdate(pdf: Buffer): Buffer {
  const text = pdf.toString('latin1')
  const prev = [...text.matchAll(/startxref\s+(\d+)/g)].pop()?.[1]
  const size = /\/Size\s+(\d+)/.exec(text.slice(text.lastIndexOf('trailer')))?.[1]
  const root = /\/Root\s+(\d+ \d+ R)/.exec(text.slice(text.lastIndexOf('trailer')))?.[1]
  const info = /\/Info\s+(\d+ \d+ R)/.exec(text.slice(text.lastIndexOf('trailer')))?.[1]
  if (!prev || !size || !root) throw new Error('not an unencrypted pdfkit file')
  const n = Number(size)
  const objStart = pdf.length + 1
  const obj = `\n${n} 0 obj\n<< /Note (rev) >>\nendobj\n`
  const xrefPos = pdf.length + obj.length
  const xref = `xref\n${n} 1\n${String(objStart).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${n + 1} /Root ${root}${info ? ` /Info ${info}` : ''} /Prev ${prev} >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.concat([pdf, Buffer.from(obj + xref, 'latin1')])
}

// ---- entry -------------------------------------------------------------------------------------

export async function generateStatement(o: GenerateOptions): Promise<GeneratedStatement> {
  const L = LAYOUTS[o.layout]
  const { rows, opening } = buildRows(o)
  const closing = rows[rows.length - 1].balancePaise
  const period: [string, string] = [rows[0].date.slice(0, 8) + '01', rows[rows.length - 1].date]
  const password = o.kind === 'encrypted_pdf' ? o.password ?? DEFAULT_PASSWORD : null
  let bytes: Buffer
  let filename = `statement-${o.layout}`
  let contentType = 'application/pdf'
  if (o.kind === 'csv') {
    const t = tableRows(L, o, rows, opening, closing, period)
    bytes = Buffer.from(t.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n', 'utf8')
    filename += '.csv'; contentType = 'text/csv'
  } else if (o.kind === 'xlsx') {
    const t = tableRows(L, o, rows, opening, closing, period)
    bytes = xlsx(t, 0, !!o.xlsxDateSerials && o.layout === 'zenith')
    filename += '.xlsx'; contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  } else {
    const V = o.pdf ?? {}
    const created = V.creationDate ?? new Date(Date.parse(`${period[1]}T00:00:00Z`) + 2 * 86_400_000)
    const info = o.kind === 'pdf' || o.kind === 'encrypted_pdf'
      ? { Producer: V.producer ?? FICTIONAL_BANK_PRODUCERS[o.layout][0], Creator: V.creator ?? FICTIONAL_BANK_PRODUCERS[o.layout][0], CreationDate: created, ...(V.modDate ? { ModDate: V.modDate } : {}) }
      : undefined
    const p = o.kind === 'scanned_pdf' ? await imagePainter() : pdfPainter(password ?? undefined, info)
    let tiny: Buffer | undefined
    if (V.imagePage) {
      const { createCanvas } = await import('@napi-rs/canvas')
      const cv = createCanvas(40, 40); const cx = cv.getContext('2d'); cx.fillStyle = '#336699'; cx.fillRect(0, 0, 40, 40); cx.fillStyle = '#ffffff'; cx.fillRect(10, 10, 20, 20)
      tiny = cv.toBuffer('image/png')
    }
    drawStatement(p, L, o, rows, opening, closing, period, tiny)
    bytes = await p.finish()
    if (V.appendRevision) bytes = appendIncrementalUpdate(bytes)
    filename += '.pdf'
  }
  return {
    bytes, filename, contentType, layout: o.layout, password,
    expected: { rows, openingPaise: opening, closingPaise: closing, periodStart: period[0], periodEnd: period[1], accountNumber: ACCOUNT, accountMasked: `XX${ACCOUNT.slice(-4)}`, bankName: L.bankName },
  }
}
