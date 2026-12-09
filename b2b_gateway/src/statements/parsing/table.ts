import { ItemRejected } from '../../ingest/normalise.js'
import type { Cell, DocPage, Line, ParsedRow, Rejection, RejectionCode, StatementDoc } from '../types.js'
import { cleanReference, dateKind, directionOf, parseBalance, parseMoney, statementMode, tryDate } from './fields.js'

// The table engine behind every template and the generic fallback: finds the header row, maps
// columns by header synonyms, and reads transaction rows page by page. Templates differ in how they
// recognise a document and what they expect, not in this logic (see templates.ts).
//
// Handles: multi-page statements, headers repeated on every page, narrations wrapped onto further
// lines, opening / closing balance rows (statement-level values, not transactions), debit / credit
// in two columns, one signed amount, an amount plus a Dr / Cr column, Dr / Cr suffixes, accounting
// brackets, newest-first ordering.
//
// Nothing here logs or throws a value: failures are codes with a page and row position.

export type Role = 'date' | 'value_date' | 'narration' | 'ref' | 'debit' | 'credit' | 'amount' | 'type' | 'balance' | 'mode'

const normalise = (t: string) => t.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z/ ]+/g, ' ').replace(/\s+/g, ' ').trim()

/** Header text to column role (synonyms of the layouts bank exports use). null: not a recognised header. */
export function roleOf(text: string): Role | null {
  const n = normalise(text)
  if (!n || n.length > 40) return null
  if (/^(debit|credit|dr|cr|d|c)\s*\/\s*(debit|credit|dr|cr|d|c)$/.test(n) || /^(txn |transaction )?type$/.test(n) || n === 'cr dr' || n === 'dr cr') return 'type'
  if (/value\s*(date|dt)|^val\s*date/.test(n)) return 'value_date'
  if (/^(txn|tran|trans|transaction|posting|post)?\s*(date|dt)$/.test(n)) return 'date'
  if (/balance|^bal$/.test(n)) return 'balance'
  if (/withdraw|debit|paid out|^dr$/.test(n)) return 'debit'
  if (/deposit|credit|paid in|^cr$/.test(n)) return 'credit'
  if (/narration|description|particulars|remarks|^details$|transaction details/.test(n)) return 'narration'
  if (/chq|cheque|\bref|instrument|\butr\b/.test(n)) return 'ref'
  if (/^(txn |transaction )?(mode|channel)$/.test(n)) return 'mode'
  if (/^(txn |transaction )?(amount|amt)$/.test(n)) return 'amount'
  return null
}

interface Column { role: Role | null; x0: number; x1: number; lo: number; hi: number }
interface Header { columns: Column[]; roles: Role[]; strength: number }

/** A header row needs a date, a money column and at least three recognised roles. */
export function detectHeader(line: Line): Header | null {
  const cells = line.cells.filter(c => c.text.trim())
  if (cells.length < 3) return null
  const seen = new Set<Role>()
  const recognised = cells.map(c => {
    const r = roleOf(c.text)
    if (!r || seen.has(r)) return null
    seen.add(r)
    return r
  })
  const roles = recognised.filter((r): r is Role => !!r)
  if (!seen.has('date') || !(seen.has('debit') || seen.has('credit') || seen.has('amount')) || roles.length < 3) return null
  // Bands tile the line: each column owns the space up to the middle of the gap to its neighbours
  const sorted = cells.map((c, i) => ({ c, role: recognised[i] })).sort((a, b) => a.c.x0 - b.c.x0)
  const columns: Column[] = sorted.map(({ c, role }, i) => {
    const prev = sorted[i - 1]?.c
    const next = sorted[i + 1]?.c
    return { role, x0: c.x0, x1: c.x1, lo: prev ? (prev.x1 + c.x0) / 2 : -Infinity, hi: next ? (c.x1 + next.x0) / 2 : Infinity }
  })
  return { columns, roles, strength: roles.length / cells.length }
}

/** Cell text per role: each cell goes to the column band it overlaps most. */
function assign(line: Line, header: Header): Partial<Record<Role, string>> {
  const out: Partial<Record<Role, string[]>> = {}
  for (const cell of [...line.cells].sort((a, b) => a.x0 - b.x0)) {
    if (!cell.text.trim()) continue
    let best: Column | null = null
    let bestOverlap = -Infinity
    for (const col of header.columns) {
      const overlap = Math.min(cell.x1, col.hi) - Math.max(cell.x0, col.lo)
      const centre = Math.abs((cell.x0 + cell.x1) / 2 - (col.x0 + col.x1) / 2)
      const score = overlap - centre * 1e-6
      if (score > bestOverlap) { bestOverlap = score; best = col }
    }
    if (best?.role) (out[best.role] ??= []).push(cell.text.trim())
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v!.join(' ')])) as Partial<Record<Role, string>>
}

const OPENING = /\b(opening\s+bal(?:ance)?|balance\s+b\/?f|b\/f|brought\s+forward)\b/i
const CLOSING = /\b(closing\s+bal(?:ance)?|balance\s+c\/?f|c\/f|carried\s+forward)\b/i
const FOOTER = /^(page\s+\d+(\s+of\s+\d+)?|continued.*|statement\s+continued.*|\*+.*)$/i
const DATE_TOKEN = /\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}[ -][A-Za-z]{3,4}[ ,-]*\d{2,4}|\d{4}-\d{2}-\d{2}/g
const AMOUNT_TOKEN = /(?:^|[^\d.,])(\(?-?\d[\d,]*\.\d{1,2}\)?\s*(?:Dr|Cr)?)/i

const lineText = (l: Line) => l.cells.map(c => c.text).join(' ').replace(/\s+/g, ' ').trim()

export interface TableResult {
  rows: ParsedRow[]
  rejections: Rejection[]
  rejectedCount: number
  ignoredLines: number
  repeatedHeaders: number
  continuationLines: number
  headerRoles: Role[]
  headerStrength: number | null
  pagesWithRows: number
  candidateRows: number
  opening: { paise: number; fromRow: boolean } | null
  closing: { paise: number; fromRow: boolean } | null
  periodStart: string | null
  periodEnd: string | null
  accountNumber: string | null
  /** The header was never found: nothing could be read */
  noHeader: boolean
}

interface OpenRow { pageNo: number; ordinal: number; cols: Partial<Record<Role, string>>; narration: string[]; lastY: number; height: number; yTop: number; yBottom: number }

function amountsOf(cols: Partial<Record<Role, string>>): { debit?: number; credit?: number } | RejectionCode {
  const hasSplit = cols.debit !== undefined || cols.credit !== undefined
  try {
    if (hasSplit) {
      const d = cols.debit !== undefined ? parseMoney(cols.debit) : null
      const c = cols.credit !== undefined ? parseMoney(cols.credit) : null
      const dv = d && d.paise > 0 ? d : null
      const cv = c && c.paise > 0 ? c : null
      if (dv && cv) return 'BOTH_AMOUNTS'
      if (dv) return { debit: dv.paise }
      if (cv) return { credit: cv.paise }
      if (cols.amount === undefined) return 'NO_AMOUNT'
    }
    const m = cols.amount !== undefined ? parseMoney(cols.amount) : null
    if (!m || m.paise === 0) return 'NO_AMOUNT'
    let direction: 'debit' | 'credit'
    if (cols.type !== undefined && cols.type.trim()) {
      const d = directionOf(cols.type)
      if (!d) return 'INVALID_DIRECTION'
      direction = d
    } else if (m.suffix) direction = m.suffix === 'dr' ? 'debit' : 'credit'
    else direction = m.negative ? 'debit' : 'credit'
    return direction === 'debit' ? { debit: m.paise } : { credit: m.paise }
  } catch (err) {
    if (err instanceof ItemRejected) return 'INVALID_AMOUNT'
    throw err
  }
}

function lastAmountIn(l: Line): number | null {
  for (const c of [...l.cells].reverse()) {
    if (/\d/.test(c.text) && /^[\sA-Za-z.₹()-]*[\d,]+(\.\d+)?\s*(Dr|Cr)?\.?$/i.test(c.text.trim())) {
      try { return parseBalance(c.text) } catch { /* not an amount */ }
    }
  }
  return null
}

/** Parse the pages of a document as a transaction table. */
export function parseTable(doc: StatementDoc, opts: { maxRows: number }): TableResult {
  const res: TableResult = {
    rows: [], rejections: [], rejectedCount: 0, ignoredLines: 0, repeatedHeaders: 0, continuationLines: 0, headerRoles: [], headerStrength: null,
    pagesWithRows: 0, candidateRows: 0, opening: null, closing: null, periodStart: null, periodEnd: null, accountNumber: null, noHeader: true,
  }
  let header: Header | null = null
  let open: OpenRow | null = null
  let ordinal = 0
  const pageHasRows = new Set<number>()

  const reject = (pageNo: number, n: number, code: RejectionCode) => {
    res.rejectedCount++
    if (res.rejections.length < 50) res.rejections.push({ code, pageNo, rowNo: n })
  }

  const finish = () => {
    if (!open) return
    const row = open
    open = null
    const narration = row.narration.join(' ').replace(/\s+/g, ' ').trim()
    const kind = dateKind(row.cols.date ?? '')
    if (kind !== 'date') return reject(row.pageNo, row.ordinal, kind === 'out_of_range' ? 'DATE_OUT_OF_RANGE' : 'INVALID_DATE')
    const amounts = amountsOf(row.cols)
    if (typeof amounts === 'string') return reject(row.pageNo, row.ordinal, amounts)
    const warnings: string[] = []
    let confidence = 1
    let valueDate: string | null = null
    if (row.cols.value_date?.trim()) {
      valueDate = tryDate(row.cols.value_date)
      if (!valueDate) { warnings.push('VALUE_DATE_UNREADABLE'); confidence -= 0.1 }
    }
    let balance: number | null = null
    if (row.cols.balance?.trim()) {
      try { balance = parseBalance(row.cols.balance) } catch { warnings.push('BALANCE_UNREADABLE'); confidence -= 0.1 }
    }
    if (!narration) { warnings.push('EMPTY_NARRATION'); confidence -= 0.2 }
    if (res.rows.length >= opts.maxRows) throw new RowLimitError()
    pageHasRows.add(row.pageNo)
    res.rows.push({
      pageNo: row.pageNo, rowNo: row.ordinal, transactionDate: tryDate(row.cols.date!)!, valueDate, narration,
      debitPaise: amounts.debit ?? null, creditPaise: amounts.credit ?? null, balancePaise: balance,
      mode: statementMode(row.cols.mode ?? null, narration), reference: row.cols.ref ? cleanReference(row.cols.ref) : null,
      rowConfidence: Math.max(0, Math.round(confidence * 1000) / 1000), warnings,
      // Vertical extent on the page in page units (PDF points from the top); CSV / XLSX rows have no page
      yTop: doc.kind === 'pdf' ? Math.max(0, Math.round(row.yTop * 100) / 100) : null, yBottom: doc.kind === 'pdf' ? Math.max(0, Math.round(row.yBottom * 100) / 100) : null,
    })
  }

  const scanLoose = (text: string) => {
    // Statement-level facts printed outside the table: period, account number, balance summary
    if (!res.accountNumber) {
      const a = /(?:a\/c\s*(?:no\.?|number)?|account\s*(?:no\.?|number|#))\s*[:-]?\s*([A-Z0-9Xx*]{4,24})/i.exec(text)
      if (a && /\d{3,}/.test(a[1])) res.accountNumber = a[1]
    }
    if (!res.periodStart && /period|statement\s+(from|date)|\bfrom\b.*\bto\b/i.test(text)) {
      const toks = text.match(DATE_TOKEN) ?? []
      if (toks.length >= 2) {
        const a: string | null = tryDate(toks[0] ?? "")
        const b: string | null = tryDate(toks[1] ?? "")
        if (a && b) { const lo = a < b ? a : b; const hi = a < b ? b : a; res.periodStart = lo; res.periodEnd = hi }
      }
    }
    for (const [re, key] of [[OPENING, 'opening'], [CLOSING, 'closing']] as const) {
      if (res[key] || !re.test(text)) continue
      const idx = text.search(re)
      const m = AMOUNT_TOKEN.exec(text.slice(idx))
      if (m) { try { const v = parseBalance(m[1]); if (v !== null) res[key] = { paise: v, fromRow: false } } catch { /* ignore */ } }
    }
  }

  for (const page of doc.pages) {
    for (const line of page.lines) {
      const text = lineText(line)
      if (!text) continue
      const h = detectHeader(line)
      if (h) {
        finish()
        if (header) res.repeatedHeaders++
        header = h
        res.noHeader = false
        res.headerStrength = Math.max(res.headerStrength ?? 0, h.strength)
        if (!res.headerRoles.length) res.headerRoles = h.roles
        continue
      }
      if (!header) {
        scanLoose(text)
        res.ignoredLines++
        continue
      }
      const cols = assign(line, header)

      // Opening / closing balance rows: statement-level values, not transactions
      const isOpening = OPENING.test(text)
      const isClosing = !isOpening && CLOSING.test(text)
      if (isOpening || isClosing) {
        finish()
        const raw = cols.balance ?? cols.amount ?? cols.credit ?? cols.debit
        let v: number | null = null
        try { v = raw ? parseBalance(raw) : null } catch { v = null }
        v ??= lastAmountIn(line)
        if (v !== null) {
          if (isOpening) res.opening ??= { paise: v, fromRow: true }
          else res.closing = { paise: v, fromRow: true }          // a carried-forward row per page: the last one wins
        }
        continue
      }

      const kind = dateKind(cols.date ?? '')
      if (kind !== 'not_date') {
        finish()
        ordinal++
        res.candidateRows++
        open = { pageNo: page.pageNo, ordinal, cols, narration: cols.narration ? [cols.narration] : [], lastY: line.y, height: line.height || 1, yTop: line.y - (line.height || 1), yBottom: line.y + (line.height || 1) * 0.3 }
        continue
      }

      // A narration wrapped onto another line: only the narration column has text, right below the row
      const onlyNarration = !!cols.narration && Object.keys(cols).every(k => k === 'narration')
      if (open && onlyNarration && !FOOTER.test(text) && line.y - open.lastY <= open.height * 2.4) {
        open.narration.push(cols.narration!)
        open.lastY = line.y
        open.yBottom = line.y + (line.height || 1) * 0.3
        res.continuationLines++
        continue
      }
      finish()
      scanLoose(text)
      res.ignoredLines++
    }
    finish()
  }
  finish()
  res.pagesWithRows = pageHasRows.size
  return res
}

export class RowLimitError extends Error {
  constructor() { super('ROW_LIMIT_EXCEEDED'); this.name = 'RowLimitError' }
}

export type { Cell, DocPage }
