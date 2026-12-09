// Shared types of the bank statement pipeline (ADR 0014).
//
// Everything that crosses a boundary (worker thread, encrypted extract blob) is plain JSON-able data.
// Nothing here ever ends up in a log line, an error message or an audit event: those carry codes,
// counts and page / row numbers only.

export type SourceFormat = 'pdf' | 'csv' | 'xlsx'
export type InputKind = 'digital_pdf' | 'scanned_pdf' | 'csv' | 'xlsx'
export type StatementStatus = 'received' | 'processing' | 'parsed' | 'analysing' | 'analysed' | 'needs_manual_review' | 'failed'

/** One cell of a table row: text and its horizontal extent (PDF points, or the column index for CSV / XLSX). */
export interface Cell { text: string; x0: number; x1: number }
/** One visual line of a page (PDF) or one row (CSV / XLSX). */
export interface Line { y: number; height: number; cells: Cell[] }
export interface DocPage { pageNo: number; lines: Line[] }

/** The document as the parser sees it: pages of lines of cells. */
export interface StatementDoc {
  kind: SourceFormat
  pages: DocPage[]
  /** OCR was used for (some of) the text: lower accuracy, flagged in the quality report */
  ocr?: { used: boolean; meanConfidence: number | null }
}

// ---- the stored extract ---------------------------------------------------------------------

/** A raw text item as pdf.js reports it. Stored (encrypted) so the async job never needs the password. */
export interface TextItem { s: string; x: number; y: number; w: number; h: number; f: string }
/** Embedded images of a page (Phase 3, optional: extracts stored by Phase 1 and 2 do not have it). Boxes are in PDF points, capped. */
export interface PageImages { count: number; boxes: { x: number; y: number; w: number; h: number }[] }
export interface ExtractPage { pageNo: number; width: number; height: number; items: TextItem[]; images?: PageImages }
export interface PdfExtract {
  version: 1
  kind: 'pdf'
  pageCount: number
  /** Document metadata keys only (producer, creator, dates, whether it was encrypted): no values are used for matching */
  meta: { producer: string | null; creator: string | null; creationDate: string | null; modDate: string | null; encrypted: boolean }
  pages: ExtractPage[]
  /** Pages that were rendered to images (scanned input), kept as page_render blobs */
  renderedPages: number[]
}

// ---- parsing output -------------------------------------------------------------------------

export const MODES = ['UPI', 'NEFT', 'RTGS', 'IMPS', 'ATM', 'POS', 'NACH', 'CHEQUE', 'BBPS', 'OTHER'] as const
export type TxnMode = typeof MODES[number]

export interface ParsedRow {
  pageNo: number
  rowNo: number
  transactionDate: string
  valueDate: string | null
  narration: string
  debitPaise: number | null
  creditPaise: number | null
  balancePaise: number | null
  mode: TxnMode
  reference: string | null
  rowConfidence: number
  warnings: string[]
  /** Vertical extent on the page in page units (PDF points from the top); null for CSV / XLSX and for older statements */
  yTop?: number | null
  yBottom?: number | null
}

export interface Rejection { code: RejectionCode; pageNo: number; rowNo: number }
export type RejectionCode = 'INVALID_DATE' | 'INVALID_AMOUNT' | 'NO_AMOUNT' | 'BOTH_AMOUNTS' | 'INVALID_DIRECTION' | 'DATE_OUT_OF_RANGE'

/** Counts, codes and positions only. Never a value, a narration, a name or a number. */
export interface QualityReport {
  /** Which parser produced the rows */
  template: { id: string; version: string; verifiedAgainstRealSamples: false; detectScore: number; evidence: string[]; fellBackToGeneric: boolean }
  inputKind: InputKind
  pagesParsed: number
  rowsParsed: number
  rowsRejected: number
  /** First 50 rejections: code and position */
  rejections: Rejection[]
  rejectionsTruncated: boolean
  ignoredLines: number
  repeatedHeaders: number
  continuationLines: number
  headerRoles: string[]
  order: 'oldest_first' | 'newest_first'
  balances: { pairsChecked: number; pairsAgree: number; openingFromRow: boolean; closingFromRow: boolean; totalsAgree: boolean | null }
  confidence: number
  confidenceComponents: { rowQuality: number | null; headerMatch: number | null; continuity: number | null; totals: number | null }
  threshold: number
  warnings: string[]
}

export interface ParsedStatement {
  rows: ParsedRow[]
  periodStart: string | null
  periodEnd: string | null
  openingBalancePaise: number | null
  closingBalancePaise: number | null
  /** Masked (XX + last 4) and the full identifier for hashing by the caller; the caller must not store or log `accountNumber` */
  accountMasked: string | null
  accountNumber: string | null
  bankId: string
  templateVersion: string
  report: QualityReport
}

/** What a template reports about a document: a score in [0, 1] and the (non-sensitive) reasons. */
export interface Detection { score: number; evidence: string[] }
