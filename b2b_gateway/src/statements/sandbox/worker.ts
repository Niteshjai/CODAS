// Entry of the sandboxed worker thread (see run.ts). Everything that reads untrusted file contents
// runs here: PDF unlock and extraction, CSV / XLSX reading, OCR, table parsing.
//
// The sandbox, honestly: a worker_threads Worker with its own V8 heap limit (resourceLimits), a
// wall-clock timeout that terminates it (run.ts), an EMPTY process.env (no database URLs, keys or
// tokens are readable from here), and the capabilities below switched off before any library loads.
// It is NOT an operating-system sandbox: a memory-corruption bug in a native module could still
// escape it. The deployment should therefore also run the gateway worker role without outbound
// network access except Postgres and Redis, and as an unprivileged user (ADR 0014).
import { parentPort, workerData } from 'node:worker_threads'
import net from 'node:net'
import dgram from 'node:dgram'
import dns from 'node:dns'
import childProcess from 'node:child_process'

const deny = (): never => { throw new Error('CAPABILITY_DISABLED') }
// No network from parsing code, no subprocesses. (tls and http build on net; fetch and friends are replaced.)
for (const k of ['connect', 'createConnection']) (net as unknown as Record<string, unknown>)[k] = deny
net.Socket.prototype.connect = deny as never
;(dgram as unknown as Record<string, unknown>).createSocket = deny
for (const k of ['lookup', 'resolve', 'resolve4', 'resolve6']) (dns as unknown as Record<string, unknown>)[k] = deny
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) (childProcess as unknown as Record<string, unknown>)[k] = deny
for (const k of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) (globalThis as Record<string, unknown>)[k] = deny

import type { InputKind, ParsedStatement, PdfExtract, StatementDoc } from '../types.js'

export type WorkerRequest =
  | { op: 'pdf_extract'; bytes: Uint8Array; password: string | null; maxPages: number; render: boolean; renderMaxPages: number }
  | { op: 'analyse'; source: { kind: 'pdf'; extract: PdfExtract; renders: { pageNo: number; png: Uint8Array }[] } | { kind: 'tabular'; format: 'csv' | 'xlsx'; bytes: Uint8Array }
      ocrLangPath: string | null; threshold: number; maxRows: number }
  | { op: 'probe_capabilities' }
  | { op: 'probe_ocr'; ocrLangPath: string | null }   // health check: the OCR engine and its local data load
  | { op: 'probe_spin' }     // tests only: never returns, to prove the wall-clock limit
  | { op: 'probe_alloc' }    // tests only: allocates until the heap limit, to prove the memory limit

export type AnalyseOutcome =
  | { status: 'ok'; parsed: ParsedStatement; inputKind: InputKind; ocr: { used: boolean; meanConfidence: number | null } }
  | { status: 'ocr_unavailable' | 'ocr_failed' | 'no_renders' }

async function handle(req: WorkerRequest): Promise<unknown> {
  if (req.op === 'probe_spin') { for (;;) { /* busy loop */ } }
  if (req.op === 'probe_alloc') { const keep: Buffer[][] = []; for (;;) keep.push(Array.from({ length: 1_000_000 }, () => Buffer.alloc(8))) }
  if (req.op === 'probe_capabilities') {
    const results: Record<string, string> = {}
    for (const [name, fn] of Object.entries({
      fetch: () => (globalThis as unknown as { fetch: () => unknown }).fetch(),
      connect: () => net.connect(80, '127.0.0.1'),
      spawn: () => childProcess.spawn('node'),
      env: () => { const extra = Object.keys(process.env).filter(k => !['TMPDIR', 'TEMP', 'TMP'].includes(k)); if (extra.length) throw new Error('ENV_PRESENT'); return 'empty' },
    } as Record<string, () => unknown>)) {
      try { results[name] = String(fn()) } catch (err) { results[name] = (err as Error).message }
    }
    return results
  }

  if (req.op === 'probe_ocr') {
    const { TesseractOcrEngine, defaultLangPath } = await import('./ocr.js')
    const engine = new TesseractOcrEngine(req.ocrLangPath ?? defaultLangPath())
    if (!(await engine.available())) return 'unavailable'
    try { await engine.warm(); return 'ready' } finally { await engine.close() }
  }

  if (req.op === 'pdf_extract') {
    const { extractPdf } = await import('./pdf.js')
    return extractPdf(req.bytes, req)
  }

  // analyse
  const { parseStatementDoc } = await import('../parsing/parse.js')
  const { pdfPages } = await import('./lines.js')
  const { readCsv, readXlsx } = await import('./tabular.js')
  let doc: StatementDoc
  let inputKind: InputKind
  let ocr: { used: boolean; meanConfidence: number | null } = { used: false, meanConfidence: null }
  if (req.source.kind === 'tabular') {
    inputKind = req.source.format
    doc = { kind: req.source.format, pages: req.source.format === 'csv' ? readCsv(req.source.bytes, req.maxRows) : readXlsx(req.source.bytes, req.maxRows) }
  } else {
    const { isScanned } = await import('./pdf.js')
    const extract = req.source.extract
    if (!isScanned(extract)) {
      inputKind = 'digital_pdf'
      doc = { kind: 'pdf', pages: pdfPages(extract.pages) }
    } else {
      inputKind = 'scanned_pdf'
      if (!req.source.renders.length) return { status: 'no_renders' } satisfies AnalyseOutcome
      const { TesseractOcrEngine, defaultLangPath, ocrPage } = await import('./ocr.js')
      const engine = new TesseractOcrEngine(req.ocrLangPath ?? defaultLangPath())
      if (!(await engine.available())) return { status: 'ocr_unavailable' } satisfies AnalyseOutcome
      try {
        const pages = []
        let confSum = 0
        let words = 0
        for (const r of req.source.renders) {
          const size = extract.pages.find(p => p.pageNo === r.pageNo) ?? { width: 595, height: 842 }
          const w = await engine.recognize(r.png)
          for (const x of w) { confSum += x.confidence; words++ }
          pages.push(ocrPage(r.pageNo, w, 2, size))
        }
        ocr = { used: true, meanConfidence: words ? Math.round((confSum / words) * 10) / 10 : null }
        doc = { kind: 'pdf', pages: pdfPages(pages), ocr }
      } catch {
        return { status: 'ocr_failed' } satisfies AnalyseOutcome
      } finally {
        await engine.close()
      }
    }
  }
  const parsed = parseStatementDoc(doc, { inputKind, threshold: req.threshold, maxRows: req.maxRows })
  return { status: 'ok', parsed, inputKind, ocr } satisfies AnalyseOutcome
}

// Only a closed set of codes leaves the worker; never an error message (it could quote file content)
const CODES: Record<string, string> = { TabularError: 'FILE_UNREADABLE', RowLimitError: 'TOO_MANY_ROWS' }

try {
  const result = await handle(workerData as WorkerRequest)
  parentPort!.postMessage({ ok: true, result })
} catch (err) {
  const e = err as { name?: string; code?: string }
  const code = e.name === 'TabularError' ? (e.code ?? 'FILE_UNREADABLE') : CODES[e.name ?? ''] ?? 'PARSE_FAILED'
  parentPort!.postMessage({ ok: false, code })
}
