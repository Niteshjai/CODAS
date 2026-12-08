import { createHash } from 'node:crypto'
import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import { defineDetector } from '../define.js'
import { CONSUMER_EDITORS, FICTIONAL_BANK_PRODUCERS } from '../expectations.js'
import { incrementalUpdates } from '../pdfStructure.js'
import type { ExtractPage, TextItem } from '../../types.js'
import type { IntegrityInput } from '../types.js'
import { cap, median, r2 } from './util.js'

// PDF-level detectors (ADR 0014, Phase 3). They run on digital PDFs only: metadata and structure
// markers also on scanned PDFs, the text-layer checks (fonts, overlaps, margins, images) only where
// there is a text layer. Items come from the stored extract (pdf.js text items); nothing here reads
// or returns the text of an item.

const short = (s: string) => createHash('sha256').update(s.toLowerCase()).digest('hex').slice(0, 10)
const NUMERIC = /^(Rs\.? ?)?[\d,.\-()]+( ?(Dr|Cr|D|C))?$/i
const DATE_ITEM = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2} [A-Za-z]{3,4} \d{4})$/

function needPdf(input: IntegrityInput): { extract: NonNullable<IntegrityInput['pdf']>['extract'] } | string {
  if (!input.pdf) return 'NOT_A_PDF'
  return { extract: input.pdf.extract }
}
function needTextLayer(input: IntegrityInput): { pages: ExtractPage[] } | string {
  if (!input.pdf) return 'NOT_A_PDF'
  if (input.inputKind !== 'digital_pdf') return 'NO_TEXT_LAYER'
  return { pages: input.pdf.extract.pages }
}

interface TableLine { pageNo: number; y: number; items: TextItem[] }
/** Lines (items sharing a baseline) that carry a date item: the transaction table rows. */
export function tableLines(pages: ExtractPage[]): TableLine[] {
  const out: TableLine[] = []
  for (const p of pages) {
    const sorted = [...p.items].sort((a, b) => b.y - a.y)
    const lines: TextItem[][] = []
    for (const it of sorted) {
      const line = lines[lines.length - 1]
      if (line && Math.abs(line[0].y - it.y) <= 4) line.push(it); else lines.push([it])
    }
    for (const l of lines) if (l.some(i => DATE_ITEM.test(i.s.trim()))) out.push({ pageNo: p.pageNo, y: l[0].y, items: l })
  }
  return out
}

/** "D:YYYYMMDDHHmmSSOHH'mm'" (also a bare ISO date) to epoch milliseconds, or null. */
export function parsePdfDate(s: string | null): number | null {
  if (!s) return null
  const m = /^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz+-])(\d{2})?'?(\d{2})?'?)?$/.exec(s.trim())
  if (!m) { const t = Date.parse(s); return Number.isFinite(t) ? t : null }
  const [, y, mo, d, h, mi, se, sign, oh, om] = m
  let t = Date.UTC(Number(y), Number(mo ?? 1) - 1, Number(d ?? 1), Number(h ?? 0), Number(mi ?? 0), Number(se ?? 0))
  if (sign === '+' || sign === '-') t -= (sign === '+' ? 1 : -1) * (Number(oh ?? 0) * 60 + Number(om ?? 0)) * 60_000
  return Number.isFinite(t) ? t : null
}

// ---- metadata ---------------------------------------------------------------------------------

export const pdfProducer = defineDetector({
  id: 'pdf_producer', version: '1.0.0', group: 'pdf',
  summary: 'The Producer / Creator metadata names a consumer editor or an online editing tool, or differs from what a fictional template\'s statement engine writes, or is absent.',
  requires: 'A PDF (digital or scanned).',
  signals: {
    PDF_PRODUCER_CONSUMER_EDITOR: {
      title: 'The file\'s producer metadata names a consumer editor or an online editing tool',
      check: 'Ask for the statement directly from the bank (or download it from the bank\'s own channel) and compare.',
      benign: ['The customer printed or saved the statement to PDF from a word processor or a browser.', 'The document was merged, compressed or split by a tool for convenience.', 'The producer list is a heuristic and includes tools also used legitimately.'],
      severity_rule: 'medium; high when the file\'s producer also differs from what the (fictional) template expects.',
    },
    PDF_PRODUCER_UNEXPECTED: {
      title: 'The producer metadata differs from what this bank template\'s statements carry',
      check: 'Compare with a statement the bank produced for another customer, if available.',
      benign: ['The bank changed its statement software.', 'Metadata can be normalised or replaced by a download portal.', 'Only fictional sandbox templates have an expectation; a real bank is never flagged for this.'],
      severity_rule: 'medium.',
    },
    PDF_METADATA_MISSING: {
      title: 'The file carries no producer or creator metadata',
      check: 'Nothing specific: absent metadata is weak evidence; consider the other signals.',
      benign: ['Metadata can legitimately be absent or stripped by a download portal or a privacy tool.'],
      severity_rule: 'low (never higher: metadata can be absent or normalised legitimately).',
    },
  },
  run(input, emit) {
    const p = needPdf(input)
    if (typeof p === 'string') return p
    const { producer, creator } = p.extract.meta
    if (!producer && !creator) { emit('PDF_METADATA_MISSING', 'low', { has_producer: false, has_creator: false }, 'The PDF has no producer or creator metadata.'); return }
    const hit = CONSUMER_EDITORS.find(e => (producer && e.re.test(producer)) || (creator && e.re.test(creator)))
    const expected = input.bankId ? FICTIONAL_BANK_PRODUCERS[input.bankId] : undefined
    const mismatch = Boolean(expected && producer && !expected.some(e => producer.toLowerCase().startsWith(e.toLowerCase())))
    const evidence = { producer_hash: producer ? short(producer) : null, creator_hash: creator ? short(creator) : null, bank_template: input.bankId, expected_producers: expected ? expected.length : 0 }
    if (hit) emit('PDF_PRODUCER_CONSUMER_EDITOR', mismatch ? 'high' : 'medium', { ...evidence, matched_list_entry: hit.id }, 'The PDF\'s producer metadata names a consumer editor or an online editing tool.')
    if (mismatch) emit('PDF_PRODUCER_UNEXPECTED', 'medium', evidence, 'The PDF\'s producer metadata differs from what this bank template\'s statements carry.')
  },
})

export const pdfDates = defineDetector({
  id: 'pdf_dates', version: '1.0.0', group: 'pdf',
  summary: 'Creation and modification dates far apart or inverted, or a creation date before the statement period ended.',
  requires: 'A PDF with a creation or a modification date.',
  signals: {
    PDF_MODIFIED_AFTER_CREATION: {
      title: 'The file was modified long after it was created',
      check: 'Compare the modification date with when the statement was issued and downloaded.',
      benign: ['The bank re-signed or re-stamped the statement.', 'A download portal or a viewer re-saved the file.'],
      severity_rule: `low from ${M.pdf.modGapLowDays} day, medium from ${M.pdf.modGapMediumDays} days.`,
    },
    PDF_DATES_INVERTED: {
      title: 'The modification date is earlier than the creation date',
      check: 'Compare both dates with the statement period.',
      benign: ['Clock or time-zone differences between systems.'],
      severity_rule: 'medium.',
    },
    PDF_CREATED_BEFORE_PERIOD_END: {
      title: 'The file was created before the statement period ended',
      check: 'Compare the creation date with the end of the period: a statement cannot cover days that had not happened.',
      benign: ['A time-zone offset of a day or less.', 'A template file re-used by the bank\'s system.'],
      severity_rule: 'medium.',
    },
  },
  run(input, emit) {
    const p = needPdf(input)
    if (typeof p === 'string') return p
    const created = parsePdfDate(p.extract.meta.creationDate)
    const modified = parsePdfDate(p.extract.meta.modDate)
    if (created === null && modified === null) return 'NO_DATES_IN_METADATA'
    const iso = (t: number) => new Date(t).toISOString().slice(0, 10)
    if (created !== null && modified !== null) {
      const gapDays = (modified - created) / 86_400_000
      if (gapDays >= M.pdf.modGapLowDays) emit('PDF_MODIFIED_AFTER_CREATION', gapDays >= M.pdf.modGapMediumDays ? 'medium' : 'low', { creation_date: iso(created), modification_date: iso(modified), gap_days: r2(gapDays) }, `The PDF was modified ${Math.round(gapDays)} days after it was created.`)
      else if (gapDays < -1 / 24 / 6) emit('PDF_DATES_INVERTED', 'medium', { creation_date: iso(created), modification_date: iso(modified), gap_days: r2(gapDays) }, 'The PDF\'s modification date is earlier than its creation date.')
    }
    if (created !== null && input.periodEnd && created < Date.parse(`${input.periodEnd}T00:00:00Z`) - 86_400_000) {
      emit('PDF_CREATED_BEFORE_PERIOD_END', 'medium', { creation_date: iso(created), period_end: input.periodEnd }, 'The PDF was created before the end of the statement period it covers.')
    }
  },
})

export const pdfIncremental = defineDetector({
  id: 'pdf_incremental_save', version: '1.0.0', group: 'pdf',
  summary: 'Counts of %%EOF, startxref and /Prev in the file: more than one means it was saved again after being created.',
  requires: 'The structure counts of a PDF (computed from the stored original in the job; they are plaintext even in a password-protected PDF).',
  signals: {
    PDF_INCREMENTAL_UPDATE: {
      title: 'The PDF contains appended revisions',
      check: 'Ask for the statement directly from the bank; compare the text of the file with the bank\'s copy.',
      benign: ['A digital signature or a timestamp was added after creation (very common for bank statements).', 'A viewer or a portal saved form fields or annotations.', 'A linearized ("fast web view") file is accounted for, but other optimisers may add sections.'],
      severity_rule: `medium for 1 appended revision, high for ${M.pdf.incrementalHigh} or more.`,
    },
  },
  run(input, emit) {
    if (!input.pdf) return 'NOT_A_PDF'
    const s = input.pdf.structure
    if (!s) return 'STRUCTURE_UNAVAILABLE'
    const n = incrementalUpdates(s)
    if (n < 1) return
    emit('PDF_INCREMENTAL_UPDATE', n >= M.pdf.incrementalHigh ? 'high' : 'medium', {
      appended_revisions: n, eof_markers: s.eof_count, startxref_markers: s.startxref_count, prev_pointers: s.prev_count, xref_streams: s.xref_stream_count, linearized: s.linearized,
    }, `The PDF file contains ${n} appended revision${n === 1 ? '' : 's'} after the original.`)
  },
})

// ---- text layer -------------------------------------------------------------------------------

export const pdfFonts = defineDetector({
  id: 'pdf_table_fonts', version: '1.0.0', group: 'pdf',
  summary: 'Within the transaction rows (lines with a date), a font or a font size used by only a few items.',
  requires: `A digital PDF with at least ${M.pdf.fontMinItems} text items in transaction rows.`,
  signals: {
    PDF_TABLE_FONT_MIXED: {
      title: 'A few items in the transaction table use a different font',
      check: 'Look at the cells named in the evidence (page and position) on the source document: do they look like their neighbours?',
      benign: ['A bank may print a flagged or highlighted entry in another font.', 'A fallback font for a special character.'],
      severity_rule: 'high when an amount-like item is affected, otherwise low.',
    },
    PDF_TABLE_FONT_SIZE_VARIES: {
      title: 'A few items in the transaction table have a different font size',
      check: 'Look at the cells named in the evidence on the source document.',
      benign: ['Small print for a footnote marker or a continuation line.'],
      severity_rule: 'medium when an amount-like item is affected, otherwise low.',
    },
  },
  run(input, emit) {
    const t = needTextLayer(input)
    if (typeof t === 'string') return t
    const lines = tableLines(t.pages)
    const items = lines.flatMap(l => l.items.map(i => ({ ...i, pageNo: l.pageNo })))
    if (items.length < M.pdf.fontMinItems) return 'TOO_FEW_TABLE_ITEMS'
    const share = (pred: (i: typeof items[number]) => boolean) => items.filter(pred).length / items.length
    const fonts = new Map<string, number>()
    for (const i of items) fonts.set(i.f, (fonts.get(i.f) ?? 0) + 1)
    const domFont = [...fonts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    const minorFonts = items.filter(i => i.f !== domFont && share(x => x.f === i.f) < M.pdf.fontMinorityShare)
    if (minorFonts.length) {
      const numeric = minorFonts.some(i => NUMERIC.test(i.s.trim()))
      emit('PDF_TABLE_FONT_MIXED', numeric ? 'high' : 'low', {
        items: minorFonts.length, table_items: items.length, dominant_font: domFont, other_fonts: [...new Set(minorFonts.map(i => i.f))].slice(0, 5), amount_like_items: minorFonts.filter(i => NUMERIC.test(i.s.trim())).length,
        positions: cap(minorFonts.map(i => ({ page_no: i.pageNo, x: i.x, y: i.y }))).slice(0, 10),
      }, `${minorFonts.length} item${minorFonts.length === 1 ? '' : 's'} in the transaction table use a font that almost no other item uses.`)
    }
    const sizes = items.map(i => i.h)
    const domSize = median(sizes)
    const odd = items.filter(i => Math.abs(i.h - domSize) > M.pdf.sizeTolerancePts2 && !minorFonts.includes(i))
    if (odd.length && odd.length / items.length < M.pdf.fontMinorityShare) {
      const numeric = odd.some(i => NUMERIC.test(i.s.trim()))
      emit('PDF_TABLE_FONT_SIZE_VARIES', numeric ? 'medium' : 'low', {
        items: odd.length, table_items: items.length, dominant_size_pts: r2(domSize), other_sizes_pts: [...new Set(odd.map(i => r2(i.h)))].slice(0, 5), amount_like_items: odd.filter(i => NUMERIC.test(i.s.trim())).length,
        positions: cap(odd.map(i => ({ page_no: i.pageNo, x: i.x, y: i.y }))).slice(0, 10),
      }, `${odd.length} item${odd.length === 1 ? '' : 's'} in the transaction table have a font size that almost no other item has.`)
    }
  },
})

export const pdfOverlap = defineDetector({
  id: 'pdf_text_overlap', version: '1.0.0', group: 'pdf',
  summary: 'Text items whose bounding boxes substantially cover each other (different text drawn over text).',
  requires: 'A digital PDF with a text layer.',
  signals: {
    PDF_TEXT_OVERLAP: {
      title: 'Text is drawn over other text',
      check: 'Look at the positions named in the evidence on the source document: is something printed over something else?',
      benign: ['Stamps, watermarks and page numbers can overlap text.', 'Some generators draw bold text by printing it twice (identical text is ignored here).', 'Rotated or tightly kerned text can have overlapping boxes.'],
      severity_rule: 'high when both items look like amounts, otherwise medium.',
    },
  },
  run(input, emit) {
    const t = needTextLayer(input)
    if (typeof t === 'string') return t
    const hits: { pageNo: number; x: number; y: number; numeric: boolean }[] = []
    let identical = 0
    for (const p of t.pages) {
      if (p.items.length > M.pdf.maxItemsPerPage) return 'TOO_MANY_ITEMS'
      const its = [...p.items].sort((a, b) => a.x - b.x)
      for (let i = 0; i < its.length; i++) {
        const a = its[i]
        for (let j = i + 1; j < its.length && its[j].x < a.x + a.w; j++) {
          const b = its[j]
          const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
          const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
          if (w <= 0 || h <= 0) continue
          const covered = (w * h) / Math.min(a.w * a.h, b.w * b.h || 1)
          if (covered < M.pdf.overlapShare) continue
          if (a.s === b.s) { identical++; continue }
          hits.push({ pageNo: p.pageNo, x: a.x, y: a.y, numeric: NUMERIC.test(a.s.trim()) && NUMERIC.test(b.s.trim()) })
        }
      }
    }
    if (!hits.length) return
    emit('PDF_TEXT_OVERLAP', hits.some(h => h.numeric) ? 'high' : 'medium', {
      overlapping_pairs: hits.length, pages: [...new Set(hits.map(h => h.pageNo))].slice(0, 20), amount_like_pairs: hits.filter(h => h.numeric).length, identical_text_pairs_ignored: identical,
      positions: cap(hits.map(h => ({ page_no: h.pageNo, x: h.x, y: h.y }))).slice(0, 10),
    }, `${hits.length} place${hits.length === 1 ? '' : 's'} where different text is drawn over other text.`)
  },
})

// ---- page-to-page -----------------------------------------------------------------------------

export const pdfPageSize = defineDetector({
  id: 'pdf_page_size', version: '1.0.0', group: 'pdf',
  summary: 'A page whose size differs from the other pages.',
  requires: 'A PDF with at least 2 pages.',
  signals: {
    PDF_PAGE_SIZE_DIFFERS: {
      title: 'A page has a different size from the others',
      check: 'Look at the pages named in the evidence: were they added from another document?',
      benign: ['A cover or a notice page in another size.', 'Pages assembled from several systems.'],
      severity_rule: 'medium.',
    },
  },
  run(input, emit) {
    if (!input.pdf) return 'NOT_A_PDF'
    const pages = input.pdf.extract.pages
    if (pages.length < 2) return 'SINGLE_PAGE'
    const w = median(pages.map(p => p.width))
    const h = median(pages.map(p => p.height))
    const odd = pages.filter(p => Math.abs(p.width - w) > M.pdf.sizeTolerancePts || Math.abs(p.height - h) > M.pdf.sizeTolerancePts)
    if (!odd.length) return
    emit('PDF_PAGE_SIZE_DIFFERS', 'medium', { pages: odd.map(p => p.pageNo).slice(0, 20), page_count: pages.length, typical_width_pts: r2(w), typical_height_pts: r2(h), differing: odd.slice(0, 10).map(p => ({ page_no: p.pageNo, width_pts: p.width, height_pts: p.height })) },
      `${odd.length} page${odd.length === 1 ? ' has' : 's have'} a different size from the rest.`)
  },
})

export const pdfPageMargins = defineDetector({
  id: 'pdf_page_margins', version: '1.0.0', group: 'pdf',
  summary: 'A page whose table starts or ends at a different horizontal position from the other pages.',
  requires: 'A digital PDF with transaction rows on at least 3 pages.',
  signals: {
    PDF_PAGE_MARGIN_DIFFERS: {
      title: 'The table of one page sits at a different position from the other pages',
      check: 'Look at the pages named in the evidence: was the page replaced or re-typeset?',
      benign: ['A last page with a short table can end at a different position.', 'The page was scaled when it was printed to PDF.'],
      severity_rule: `low from ${M.pdf.marginTolerancePts} points of difference, medium from ${M.pdf.marginMediumPts}.`,
    },
  },
  run(input, emit) {
    const t = needTextLayer(input)
    if (typeof t === 'string') return t
    const per = new Map<number, { min: number; max: number }>()
    for (const l of tableLines(t.pages)) {
      const e = per.get(l.pageNo) ?? { min: Infinity, max: -Infinity }
      for (const i of l.items) { e.min = Math.min(e.min, i.x); e.max = Math.max(e.max, i.x + i.w) }
      per.set(l.pageNo, e)
    }
    if (per.size < 3) return 'TOO_FEW_TABLE_PAGES'
    const mMin = median([...per.values()].map(e => e.min))
    const mMax = median([...per.values()].map(e => e.max))
    const odd = [...per.entries()].map(([pageNo, e]) => ({ pageNo, dMin: e.min - mMin, dMax: e.max - mMax })).filter(p => Math.max(Math.abs(p.dMin), Math.abs(p.dMax)) > M.pdf.marginTolerancePts)
    if (!odd.length) return
    const worst = Math.max(...odd.map(p => Math.max(Math.abs(p.dMin), Math.abs(p.dMax))))
    emit('PDF_PAGE_MARGIN_DIFFERS', worst >= M.pdf.marginMediumPts ? 'medium' : 'low', {
      pages: odd.map(p => p.pageNo).slice(0, 20), pages_compared: per.size, typical_left_pts: r2(mMin), typical_right_pts: r2(mMax), largest_difference_pts: r2(worst),
      differing: odd.slice(0, 10).map(p => ({ page_no: p.pageNo, left_difference_pts: r2(p.dMin), right_difference_pts: r2(p.dMax) })),
    }, `The table on ${odd.length} page${odd.length === 1 ? '' : 's'} starts or ends at a different position from the other pages.`)
  },
})

export const pdfPageImages = defineDetector({
  id: 'pdf_page_images', version: '1.0.0', group: 'pdf',
  summary: 'A page after the first that holds embedded images while the others hold none, or the reverse.',
  requires: `A digital PDF of at least ${M.pdf.imageMinPages} pages whose extract carries per-page image information (added in Phase 3; older extracts make this not evaluated).`,
  signals: {
    PDF_PAGE_IMAGES_DIFFER: {
      title: 'An embedded image appears on some pages and not on others',
      check: 'Look at the pages named in the evidence: is the image part of the bank\'s layout, or was something pasted in?',
      benign: ['A logo, a QR code or a signature image printed on some pages only.', 'The first page is excluded because letterheads are common there.'],
      severity_rule: 'medium.',
    },
  },
  run(input, emit) {
    const t = needTextLayer(input)
    if (typeof t === 'string') return t
    if (t.pages.length < M.pdf.imageMinPages) return 'TOO_FEW_PAGES'
    if (t.pages.some(p => p.images === undefined)) return 'IMAGE_INFO_UNAVAILABLE'
    const rest = t.pages.filter(p => p.pageNo > 1)
    const counts = new Map<number, number>()
    for (const p of rest) counts.set(p.images!.count, (counts.get(p.images!.count) ?? 0) + 1)
    const typical = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    const odd = rest.filter(p => p.images!.count !== typical)
    if (!odd.length || odd.length > rest.length / 2) return
    emit('PDF_PAGE_IMAGES_DIFFER', 'medium', {
      pages: odd.map(p => p.pageNo).slice(0, 20), typical_image_count: typical, pages_compared: rest.length,
      differing: odd.slice(0, 10).map(p => ({ page_no: p.pageNo, image_count: p.images!.count, boxes: p.images!.boxes.slice(0, 3) })),
    }, `${odd.length} page${odd.length === 1 ? ' has' : 's have'} a different number of embedded images from the other pages.`)
  },
})
