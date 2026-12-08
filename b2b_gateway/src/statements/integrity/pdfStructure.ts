// Structure markers of a PDF file: counts of the plaintext keywords that show how many times it was
// saved. The keywords (%%EOF, startxref, /Prev, xref streams) are plaintext even in a password-
// protected PDF, so this works on the stored (encrypted at rest) original: the job decrypts the blob
// in memory, scans it, keeps only the counts and drops the bytes. Nothing from the file content is
// returned or logged.
//
// Limits: a keyword can in principle occur inside a compressed or embedded stream by chance (the
// counts are then too high; very unlikely), and a PDF that was rewritten from scratch leaves no marker.

export interface PdfStructure {
  eof_count: number
  startxref_count: number
  prev_count: number
  xref_stream_count: number
  /** the file starts as a linearized ("fast web view") PDF: it legitimately has two cross-reference sections */
  linearized: boolean
  size_bytes: number
}

function countOf(buf: Buffer, needle: string): number {
  let n = 0
  let at = 0
  for (;;) {
    at = buf.indexOf(needle, at, 'latin1')
    if (at < 0) return n
    n++
    at += needle.length
  }
}

export function scanPdfStructure(bytes: Uint8Array): PdfStructure {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    eof_count: countOf(buf, '%%EOF'),
    startxref_count: countOf(buf, 'startxref'),
    prev_count: countOf(buf, '/Prev'),
    xref_stream_count: countOf(buf, '/XRef'),
    linearized: buf.subarray(0, 2048).includes('/Linearized', 0, 'latin1'),
    size_bytes: bytes.byteLength,
  }
}

/** Saves after the first: how many revisions were appended. */
export function incrementalUpdates(s: PdfStructure): number {
  const sections = Math.max(s.startxref_count, s.eof_count)
  return Math.max(0, sections - (s.linearized ? 2 : 1))
}
