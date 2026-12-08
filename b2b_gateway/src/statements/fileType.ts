import { unzipSync } from 'fflate'
import { ApiError } from '../http/errors.js'
import type { SourceFormat } from './types.js'

// File type by content (magic bytes), never by name. The name and content type the client declares
// are only compared with it: a mismatch is refused (a ".pdf" that is a zip, a ".csv" that is a PDF).

/** The format the bytes are, or null when they are none of PDF, XLSX or CSV text. */
export function sniffFormat(bytes: Buffer): SourceFormat | null {
  if (bytes.subarray(0, 1024).includes('%PDF-')) return 'pdf'
  if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) return looksLikeXlsx(bytes) ? 'xlsx' : null
  return looksLikeCsv(bytes) ? 'csv' : null
}

function looksLikeXlsx(bytes: Buffer): boolean {
  try {
    const names: string[] = []
    unzipSync(bytes, { filter: f => { names.push(f.name); if (names.length > 5000) throw new Error('too many entries'); return false } })
    return names.includes('xl/workbook.xml') && names.includes('[Content_Types].xml')
  } catch {
    return false
  }
}

function looksLikeCsv(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 8192)
  if (!head.length || head.includes(0)) return false           // binary
  const text = head.toString('utf8')
  const control = [...text].filter(c => { const n = c.charCodeAt(0); return n < 32 && n !== 9 && n !== 10 && n !== 13 }).length
  return control === 0 && /[,;\t|]/.test(text) && /\r?\n/.test(text)
}

const DECLARED: Record<string, SourceFormat> = {
  pdf: 'pdf', xlsx: 'xlsx', csv: 'csv', txt: 'csv',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv', 'application/csv': 'csv', 'text/plain': 'csv', 'application/vnd.ms-excel': 'csv',
}

/** What the client says the file is: from the extension and the part's content type (either may be absent). */
export function declaredFormats(filename: string | null, mimetype: string | null): SourceFormat[] {
  const out = new Set<SourceFormat>()
  const ext = filename?.includes('.') ? filename.split('.').pop()!.toLowerCase() : null
  if (ext && DECLARED[ext]) out.add(DECLARED[ext])
  const mt = mimetype?.split(';')[0].trim().toLowerCase()
  if (mt && DECLARED[mt]) out.add(DECLARED[mt])
  return [...out]
}

/** The format to process, or an ApiError. Neither the name nor the bytes are echoed back. */
export function acceptedFormat(bytes: Buffer, filename: string | null, mimetype: string | null): SourceFormat {
  const actual = sniffFormat(bytes)
  if (!actual) throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'The file is not a PDF, XLSX or CSV statement')
  const declared = declaredFormats(filename, mimetype)
  // application/vnd.ms-excel and text/plain are used for CSV by many clients, and ".xls"-style names are not accepted
  if (declared.length && !declared.includes(actual)) {
    throw new ApiError(415, 'FILE_TYPE_MISMATCH', 'The file content does not match its declared type (extension or content type)')
  }
  return actual
}
