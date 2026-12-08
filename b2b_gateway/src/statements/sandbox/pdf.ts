import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { ExtractPage, PdfExtract, TextItem } from '../types.js'

// PDF unlock and text extraction with pdf.js (Apache-2.0), run only inside the sandbox worker.
//
// Hardening, all deliberate:
//   * isEvalSupported: false. CVE-2024-4367 (arbitrary JavaScript through a crafted font) is fixed in
//     pdfjs-dist 4.2.67; this build is far newer, and font code is never evaluated regardless
//   * disableFontFace, no system fonts, no XFA, no scripting, no network: every resource directory
//     (cmaps, standard fonts, ICC profiles, wasm decoders) is a local path inside node_modules, so
//     pdf.js never fetches anything
//   * the password is a function argument only: it is not stored in the extract, the quality report,
//     any error, or any log
// The password-protected PDF itself stays encrypted; what is stored is the extracted text (itself
// encrypted at rest under the statement's data key).

export type PdfOutcome =
  | { status: 'ok'; extract: PdfExtract; renders: { pageNo: number; png: Uint8Array }[] }
  | { status: 'password_required' | 'wrong_password' | 'invalid' | 'too_many_pages'; pageCount?: number }

interface PdfJs {
  getDocument(src: Record<string, unknown>): { promise: Promise<PdfDoc>; destroy(): Promise<void> }
}
interface PdfDoc {
  numPages: number
  getPage(n: number): Promise<PdfPage>
  getMetadata(): Promise<{ info: Record<string, unknown> }>
}
interface PdfPage {
  getViewport(o: { scale: number }): { width: number; height: number }
  getTextContent(): Promise<{ items: { str?: string; transform?: number[]; width?: number; height?: number; fontName?: string }[] }>
  render(o: Record<string, unknown>): { promise: Promise<void> }
  cleanup(): void
}

const require_ = createRequire(import.meta.url)
let pdfjsPromise: Promise<PdfJs> | null = null
async function pdfjs(): Promise<PdfJs> {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as Promise<PdfJs>
  return pdfjsPromise
}
const resourceDir = (name: string) => `${join(dirname(require_.resolve('pdfjs-dist/package.json')), name)}/`

const r2 = (n: number) => Math.round(n * 100) / 100
const metaString = (v: unknown) => (typeof v === 'string' && v.length <= 200 ? v : null)

/** Characters of text a page needs before it counts as having a text layer. */
const MIN_TEXT_CHARS = 20

export async function extractPdf(bytes: Uint8Array, o: { password: string | null; maxPages: number; render: boolean; renderMaxPages: number }): Promise<PdfOutcome> {
  const lib = await pdfjs()
  const task = lib.getDocument({
    data: new Uint8Array(bytes), password: o.password ?? undefined,
    isEvalSupported: false, disableFontFace: true, useSystemFonts: false, enableXfa: false, verbosity: 0,
    stopAtErrors: false, useWorkerFetch: false, isOffscreenCanvasSupported: false,
    cMapUrl: resourceDir('cmaps'), cMapPacked: true, standardFontDataUrl: resourceDir('standard_fonts'),
    iccUrl: resourceDir('iccs'), wasmUrl: resourceDir('wasm'),
  })
  let doc: PdfDoc
  try {
    doc = await task.promise
  } catch (err) {
    const e = err as { name?: string; code?: number }
    if (e.name === 'PasswordException') return { status: e.code === 2 ? 'wrong_password' : 'password_required' }
    return { status: 'invalid' }
  }
  try {
    if (doc.numPages > o.maxPages) return { status: 'too_many_pages', pageCount: doc.numPages }
    const info = (await doc.getMetadata().catch(() => ({ info: {} as Record<string, unknown> }))).info
    const pages: ExtractPage[] = []
    let chars = 0
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n)
      const vp = page.getViewport({ scale: 1 })
      const content = await page.getTextContent()
      const items: TextItem[] = []
      for (const it of content.items) {
        if (typeof it.str !== 'string' || !it.str.trim() || !it.transform) continue
        chars += it.str.trim().length
        items.push({ s: it.str, x: r2(it.transform[4]), y: r2(it.transform[5]), w: r2(it.width ?? 0), h: r2(it.height || Math.abs(it.transform[3]) || 8), f: String(it.fontName ?? '') })
      }
      pages.push({ pageNo: n, width: r2(vp.width), height: r2(vp.height), items })
      page.cleanup()
    }
    const extract: PdfExtract = {
      version: 1, kind: 'pdf', pageCount: doc.numPages,
      meta: {
        producer: metaString(info.Producer), creator: metaString(info.Creator), creationDate: metaString(info.CreationDate), modDate: metaString(info.ModDate),
        encrypted: o.password !== null || Boolean(info.EncryptFilterName),
      },
      pages, renderedPages: [],
    }
    const scanned = chars < MIN_TEXT_CHARS * Math.max(1, Math.ceil(doc.numPages / 3))
    const renders: { pageNo: number; png: Uint8Array }[] = []
    if (scanned && o.render) {
      const { createCanvas } = await import('@napi-rs/canvas')
      for (let n = 1; n <= Math.min(doc.numPages, o.renderMaxPages); n++) {
        const page = await doc.getPage(n)
        const vp = page.getViewport({ scale: 2 })
        const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height))
        await page.render({ canvasContext: canvas.getContext('2d'), canvas, viewport: vp }).promise
        renders.push({ pageNo: n, png: new Uint8Array(canvas.toBuffer('image/png')) })
        extract.renderedPages.push(n)
        page.cleanup()
      }
    }
    return { status: 'ok', extract, renders }
  } finally {
    await task.destroy().catch(() => {})
  }
}

/** True when the extract has too little text to parse: the pages are images. */
export function isScanned(extract: PdfExtract): boolean {
  const chars = extract.pages.reduce((s, p) => s + p.items.reduce((t, i) => t + i.s.trim().length, 0), 0)
  return chars < MIN_TEXT_CHARS * Math.max(1, Math.ceil(extract.pageCount / 3))
}

