// A minimal PDF 1.4 writer for text-only documents (consent receipts; later statements and
// reports). No dependency: standard Helvetica fonts, A4, automatic wrapping and page breaks.
// Text is limited to printable ASCII (other characters become "?"), which the standard fonts
// render without embedding.

export interface PdfLine {
  text: string
  size?: number
  bold?: boolean
  /** Extra space after the line, in points. */
  gap?: number
}

const PAGE_W = 595
const PAGE_H = 842
const MARGIN = 56

const ascii = (s: string) => s.replace(/₹/g, 'Rs.').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7e]/g, '?')
const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')

function wrap(text: string, size: number): string[] {
  // Helvetica averages ~0.5em per character; wrap conservatively
  const max = Math.max(10, Math.floor((PAGE_W - 2 * MARGIN) / (size * 0.5)))
  const out: string[] = []
  let line = ''
  for (const word of text.split(' ')) {
    if (word.length > max) {
      if (line) { out.push(line); line = '' }
      for (let i = 0; i < word.length; i += max) out.push(word.slice(i, i + max))
      continue
    }
    if ((line ? line.length + 1 : 0) + word.length > max) { out.push(line); line = word } else line = line ? `${line} ${word}` : word
  }
  out.push(line)
  return out
}

const pdfDate = (d: Date) => `D:${d.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`

export function textPdf(lines: PdfLine[], meta: { title: string; creationDate: Date }): Buffer {
  // Lay out into pages of content streams
  const pages: string[] = []
  let ops: string[] = []
  let y = PAGE_H - MARGIN
  for (const l of lines) {
    const size = l.size ?? 10
    const leading = size * 1.35
    for (const part of wrap(ascii(l.text), size)) {
      if (y - leading < MARGIN) { pages.push(ops.join('\n')); ops = []; y = PAGE_H - MARGIN }
      y -= leading
      ops.push(`BT /${l.bold ? 'F2' : 'F1'} ${size} Tf ${MARGIN} ${y.toFixed(2)} Td (${escape(part)}) Tj ET`)
    }
    y -= l.gap ?? 0
  }
  pages.push(ops.join('\n'))

  // Objects: 1 catalog, 2 pages, 3-4 fonts, 5 info, then a page + content pair per page
  const objects: string[] = []
  const pageIds = pages.map((_, i) => 6 + i * 2)
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
  objects[5] = `<< /Title (${escape(ascii(meta.title))}) /Producer (AssetMap) /CreationDate (${pdfDate(meta.creationDate)}) >>`
  pages.forEach((content, i) => {
    const pageId = pageIds[i]
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`
  })

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
  const offsets: number[] = []
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1')
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`
  }
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
