import type { Cell, DocPage, ExtractPage, Line, TextItem } from '../types.js'

// Text items (pdf.js, or OCR words in the same coordinates) to lines of cells.
// y in an item is the PDF baseline measured from the page bottom; lines use the distance from the
// top, so reading order is ascending y.

/** Group items sharing a baseline into lines; join items that touch (one cell) and keep real gaps (column breaks). */
export function itemsToLines(page: ExtractPage): Line[] {
  const items = page.items.filter(i => i.s.trim())
  const rows: { y: number; h: number; items: TextItem[] }[] = []
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const tol = Math.max(2, Math.min(it.h, 14) * 0.45)
    const row = rows.find(r => Math.abs(r.y - it.y) <= tol)
    if (row) { row.items.push(it); row.h = Math.max(row.h, it.h) } else rows.push({ y: it.y, h: it.h, items: [it] })
  }
  return rows.sort((a, b) => b.y - a.y).map(r => {
    const sorted = r.items.sort((a, b) => a.x - b.x)
    const h = Math.max(r.h, 6)
    const cells: Cell[] = []
    for (const it of sorted) {
      const last = cells[cells.length - 1]
      const gap = last ? it.x - last.x1 : Infinity
      if (last && gap <= h * 0.6) {
        last.text += (gap > h * 0.12 ? ' ' : '') + it.s.trim()
        last.x1 = Math.max(last.x1, it.x + it.w)
      } else cells.push({ text: it.s.trim(), x0: it.x, x1: it.x + it.w })
    }
    return { y: page.height - r.y, height: h, cells }
  })
}

export const pdfPages = (pages: ExtractPage[]): DocPage[] => pages.map(p => ({ pageNo: p.pageNo, lines: itemsToLines(p) }))

/** Spreadsheet / CSV rows as lines: every column keeps its index as its position, empty cells included. */
export function rowsToLines(rows: string[][]): Line[] {
  return rows.map((cells, i) => ({ y: i, height: 1, cells: cells.map((text, c) => ({ text: text.trim(), x0: c, x1: c + 1 })) }))
}
