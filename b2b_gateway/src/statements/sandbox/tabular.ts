import { parse as parseCsv } from 'csv-parse/sync'
import { unzipSync } from 'fflate'
import type { DocPage } from '../types.js'
import { rowsToLines } from './lines.js'

// CSV and XLSX readers. They only turn bytes into rows of text; the table engine reads the rows.
//
// XLSX is read with fflate (a dependency-free unzip) and a small tolerant reader for the few parts
// of the format a statement needs (sheets, shared strings, date-formatted cells). The npm packages
// `xlsx` (unfixed advisories) and `exceljs` (its dependency tree fails npm audit) are not used.
// Zip bombs are bounded by per-entry and total size limits checked before inflating, on top of the
// worker's memory cap.

export class TabularError extends Error {
  constructor(public readonly code: 'FILE_UNREADABLE' | 'TOO_MANY_ROWS') { super(code); this.name = 'TabularError' }
}

function decodeText(bytes: Uint8Array): string {
  const b = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b) } catch { return new TextDecoder('windows-1252').decode(b) }
}

function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).slice(0, 30).filter(Boolean)
  let best = ','
  let bestScore = -1
  for (const d of [',', ';', '\t', '|']) {
    const counts = sample.map(l => l.split(d).length - 1).filter(n => n > 0)
    if (counts.length < 2) continue
    const mode = counts.sort((a, b) => a - b)[Math.floor(counts.length / 2)]
    const score = counts.filter(n => n === mode).length * mode
    if (score > bestScore) { best = d; bestScore = score }
  }
  return best
}

export function readCsv(bytes: Uint8Array, maxRows: number): DocPage[] {
  const text = decodeText(bytes)
  let records: string[][]
  try {
    records = parseCsv(text, { delimiter: detectDelimiter(text), relax_column_count: true, relax_quotes: true, skip_empty_lines: true, bom: true, trim: true }) as string[][]
  } catch {
    throw new TabularError('FILE_UNREADABLE')
  }
  if (records.length > maxRows + 500) throw new TabularError('TOO_MANY_ROWS')
  return [{ pageNo: 1, lines: rowsToLines(records.map(r => r.map(c => String(c).replace(/\s+/g, ' ')))) }]
}

// ---- XLSX ------------------------------------------------------------------------------------

const MAX_ENTRY_BYTES = 80 * 1024 * 1024
const MAX_TOTAL_BYTES = 200 * 1024 * 1024
const MAX_ENTRIES = 2000

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unxml = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === '#') { const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(cp) && cp < 0x110000 ? String.fromCodePoint(cp) : m }
  return entities[e.toLowerCase()] ?? m
})
const textRuns = (xml: string) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)].map(m => unxml(m[1] ?? '')).join('')
const attr = (attrs: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1]

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])

function colIndex(ref: string): number {
  let n = 0
  for (const ch of ref.replace(/[0-9]/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function excelDate(serial: number): string {
  const d = new Date(Math.round((Math.floor(serial) - 25569) * 86_400_000))
  return d.toISOString().slice(0, 10)
}

export function readXlsx(bytes: Uint8Array, maxRows: number): DocPage[] {
  let total = 0
  let entries = 0
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, {
      filter: f => {
        if (++entries > MAX_ENTRIES) throw new TabularError('FILE_UNREADABLE')
        const wanted = /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(f.name)
        if (!wanted) return false
        total += f.originalSize
        if (f.originalSize > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES) throw new TabularError('FILE_UNREADABLE')
        return true
      },
    })
  } catch (err) {
    throw err instanceof TabularError ? err : new TabularError('FILE_UNREADABLE')
  }
  const read = (name: string) => (files[name] ? new TextDecoder().decode(files[name]) : null)
  const workbook = read('xl/workbook.xml')
  if (!workbook) throw new TabularError('FILE_UNREADABLE')

  const shared = [...(read('xl/sharedStrings.xml') ?? '').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map(m => textRuns(m[1] ?? ''))

  // Which cell styles are dates
  const styles = read('xl/styles.xml') ?? ''
  const customDate = new Set<number>()
  for (const m of styles.matchAll(/<numFmt\b([^>]*?)\/?>/g)) {
    const id = Number(attr(m[1], 'numFmtId'))
    const code = unxml(attr(m[1], 'formatCode') ?? '').replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '')
    if (/[ymd]/i.test(code)) customDate.add(id)
  }
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? ''
  const dateStyle = [...cellXfs.matchAll(/<xf\b([^>]*?)\/?>/g)].map(m => { const id = Number(attr(m[1], 'numFmtId') ?? 0); return BUILTIN_DATE_FORMATS.has(id) || customDate.has(id) })

  // Sheets in workbook order
  const rels = new Map([...(read('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b([^>]*?)\/?>/g)].map(m => [attr(m[1], 'Id') ?? '', attr(m[1], 'Target') ?? '']))
  const sheetPaths = [...workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)].map(m => {
    const target = rels.get(attr(m[1], 'r:id') ?? '')
    return target ? `xl/${target.replace(/^\/?(xl\/)?/, '')}` : null
  }).filter((p): p is string => !!p)

  const pages: DocPage[] = []
  let rowCount = 0
  for (const path of sheetPaths) {
    const xml = read(path)
    if (!xml) continue
    const rows: string[][] = []
    for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (++rowCount > maxRows + 500) throw new TabularError('TOO_MANY_ROWS')
      const cells: string[] = []
      for (const cm of (rm[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const idx = colIndex(attr(cm[1], 'r') ?? '')
        if (idx < 0 || idx > 200) continue
        const type = attr(cm[1], 't')
        const body = cm[2] ?? ''
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1]
        let text = ''
        if (type === 's') text = shared[Number(v)] ?? ''
        else if (type === 'inlineStr') text = textRuns(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '')
        else if (type === 'str' || type === 'e') text = unxml(v ?? '')
        else if (type === 'b') text = v === '1' ? 'TRUE' : 'FALSE'
        else if (v !== undefined) {
          const n = Number(v)
          const style = Number(attr(cm[1], 's') ?? 0)
          if (Number.isFinite(n) && dateStyle[style]) text = excelDate(n)
          else text = Number.isFinite(n) ? (Number.isInteger(n) ? String(n) : n.toFixed(2)) : v
        }
        while (cells.length < idx) cells.push('')
        cells[idx] = text.replace(/\s+/g, ' ')
      }
      rows.push(cells)
    }
    pages.push({ pageNo: pages.length + 1, lines: rowsToLines(rows) })
  }
  if (!pages.length) throw new TabularError('FILE_UNREADABLE')
  return pages
}
