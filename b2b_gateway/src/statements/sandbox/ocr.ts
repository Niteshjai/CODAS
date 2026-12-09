import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { ExtractPage, TextItem } from '../types.js'

// OCR for scanned statements, behind an interface so another engine can be plugged in.
//
// THE LOCAL ENGINE IS OPEN SOURCE AND LOWER ACCURACY. tesseract.js (Apache-2.0, WASM build of
// Tesseract) reads clean scans well and photographs, skewed or low-contrast pages poorly; digits and
// punctuation (the 1 / 7, 0 / 8 / 6 confusions that matter for amounts) are its weak point. Therefore
// every statement whose text came from OCR is flagged: quality warning OCR_LOWER_ACCURACY, confidence
// multiplied by 0.9 (0.8 when the engine's own mean word confidence is below 70), and the balance
// continuity check (previous balance + credit - debit = balance) does most of the verification.
//
// No download, ever: tesseract.js only fetches language data from a CDN when no langPath is given.
// This engine always passes a local directory holding eng.traineddata.gz (the @tesseract.js-data/eng
// package, or STATEMENT_OCR_LANG_PATH). If the data is missing the engine reports itself unavailable
// and the statement goes to manual review (warning OCR_UNAVAILABLE); it never reaches for the network.

export interface OcrWord { text: string; x0: number; y0: number; x1: number; y1: number; confidence: number }

export interface OcrEngine {
  readonly name: string
  /** Documented as lower accuracy than commercial engines: surfaced in the quality report */
  readonly lowerAccuracy: true
  available(): Promise<boolean>
  /** Words with boxes, in image pixels (y down) */
  recognize(png: Uint8Array): Promise<OcrWord[]>
  close(): Promise<void>
}

const require_ = createRequire(import.meta.url)

export function defaultLangPath(): string | null {
  try {
    return dirname(require_.resolve('@tesseract.js-data/eng/package.json')) + '/4.0.0_best_int'
  } catch {
    return null
  }
}

interface TesseractWorker {
  recognize(image: Uint8Array, opts: object, output: object): Promise<{ data: { blocks: { paragraphs: { lines: { words: { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }[] }[] }[] }[] | null } }>
  terminate(): Promise<unknown>
}

export class TesseractOcrEngine implements OcrEngine {
  readonly name = 'tesseract.js (local, lower accuracy)'
  readonly lowerAccuracy = true as const
  private worker: TesseractWorker | null = null

  constructor(private readonly langPath: string | null) {}

  async available(): Promise<boolean> {
    return !!this.langPath && existsSync(join(this.langPath, 'eng.traineddata.gz'))
  }

  private async ensure(): Promise<TesseractWorker> {
    if (this.worker) return this.worker
    if (!(await this.available())) throw new Error('OCR_UNAVAILABLE')
    const { createWorker } = await import('tesseract.js')
    // OEM 1 = LSTM only. langPath is local; cacheMethod 'none' keeps the engine from writing anywhere
    this.worker = await createWorker('eng', 1, { langPath: this.langPath!, gzip: true, cacheMethod: 'none', logger: () => {} }) as unknown as TesseractWorker
    return this.worker
  }

  /** Load the engine and its language data (health check): no page is read. */
  async warm(): Promise<void> { await this.ensure() }

  async recognize(png: Uint8Array): Promise<OcrWord[]> {
    const w = await this.ensure()
    const { data } = await w.recognize(png, {}, { blocks: true })
    const words: OcrWord[] = []
    for (const b of data.blocks ?? []) for (const p of b.paragraphs) for (const l of p.lines) for (const wd of l.words) {
      if (wd.text.trim()) words.push({ text: wd.text.trim(), x0: wd.bbox.x0, y0: wd.bbox.y0, x1: wd.bbox.x1, y1: wd.bbox.y1, confidence: wd.confidence })
    }
    return words
  }

  async close(): Promise<void> {
    const w = this.worker
    this.worker = null
    await w?.terminate().catch(() => {})
  }
}

/** OCR words (pixels, y down) to a page of text items in PDF coordinates (points, y up). */
export function ocrPage(pageNo: number, words: OcrWord[], pixelScale: number, pagePoints: { width: number; height: number }): ExtractPage {
  const items: TextItem[] = words.map(w => ({
    s: w.text, x: Math.round((w.x0 / pixelScale) * 100) / 100, y: Math.round((pagePoints.height - w.y1 / pixelScale) * 100) / 100,
    w: Math.round(((w.x1 - w.x0) / pixelScale) * 100) / 100, h: Math.round(((w.y1 - w.y0) / pixelScale) * 100) / 100, f: 'ocr',
  }))
  return { pageNo, width: pagePoints.width, height: pagePoints.height, items }
}
