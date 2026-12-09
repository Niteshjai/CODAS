import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { b2bConfig } from '../../config/b2bConfig.js'
import { ApiError } from '../../http/errors.js'
import type { AnalyseOutcome, WorkerRequest } from './worker.js'
import type { PdfOutcome } from './pdf.js'

// Runs one job in a fresh worker thread (see worker.ts for what the sandbox does and does not do):
// heap limit from STATEMENT_WORKER_MEMORY_MB, wall-clock limit from STATEMENT_PARSE_TIMEOUT_MS
// (the worker is terminated when it expires), an environment holding only the temp-directory variables, stdout / stderr captured and
// dropped (a library's console output could quote the document).

export type SandboxFailureCode = 'PARSE_TIMEOUT' | 'PARSE_MEMORY_LIMIT' | 'PARSE_FAILED' | 'FILE_UNREADABLE' | 'TOO_MANY_ROWS'

export class SandboxError extends Error {
  constructor(public readonly code: SandboxFailureCode) { super(code); this.name = 'SandboxError' }
}

/** No secrets reach the worker: only the temp-directory variables (tsx and some libraries need a temp dir). */
export const SANDBOX_ENV_KEYS = ['TMPDIR', 'TEMP', 'TMP'] as const
const sandboxEnv = (): Record<string, string> => Object.fromEntries(SANDBOX_ENV_KEYS.flatMap(k => (process.env[k] ? [[k, process.env[k]!]] : [])))

const workerFile = () => fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url))

export async function runWorker<T>(request: WorkerRequest, opts: { timeoutMs?: number; memoryMb?: number } = {}): Promise<T> {
  const cfg = b2bConfig().statements
  const timeoutMs = opts.timeoutMs ?? cfg.parseTimeoutMs
  const memoryMb = opts.memoryMb ?? cfg.workerMemoryMb
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(workerFile(), {
      workerData: request, env: sandboxEnv(), stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: Math.min(64, memoryMb), stackSizeMb: 4 },
    })
    let settled = false
    const done = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); void worker.terminate(); fn() }
    const timer = setTimeout(() => done(() => reject(new SandboxError('PARSE_TIMEOUT'))), timeoutMs)
    worker.on('message', (m: { ok: true; result: T } | { ok: false; code: string }) => {
      if (m.ok) return done(() => resolve(m.result))
      const code = (['FILE_UNREADABLE', 'TOO_MANY_ROWS'] as const).find(c => c === m.code)
      done(() => reject(new SandboxError(code ?? 'PARSE_FAILED')))
    })
    worker.on('error', (err: Error & { code?: string }) => {
      done(() => reject(new SandboxError(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'PARSE_MEMORY_LIMIT' : 'PARSE_FAILED')))
    })
    worker.on('exit', () => done(() => reject(new SandboxError('PARSE_FAILED'))))
  })
}

export interface PdfExtractRequest { bytes: Uint8Array; password: string | null; render: boolean }

/** Unlock and extract a PDF (upload request: the password lives only for this call). */
export function sandboxedPdfExtract(req: PdfExtractRequest): Promise<PdfOutcome> {
  const cfg = b2bConfig().statements
  return runWorker<PdfOutcome>({ op: 'pdf_extract', bytes: req.bytes, password: req.password, maxPages: cfg.maxPages, render: req.render, renderMaxPages: ocrMaxPages() })
}

export type AnalyseSource = Extract<WorkerRequest, { op: 'analyse' }>['source']

/** Parse an extract (PDF) or a CSV / XLSX file into rows (the async job). */
export function sandboxedAnalyse(source: AnalyseSource, threshold: number): Promise<AnalyseOutcome> {
  const cfg = b2bConfig().statements
  return runWorker<AnalyseOutcome>({ op: 'analyse', source, ocrLangPath: cfg.ocrLangPath, threshold, maxRows: cfg.maxRows }, { timeoutMs: cfg.parseTimeoutMs * 3 })
}

/** Test hook: what the sandbox lets parsing code do. */
export function probeSandboxCapabilities(): Promise<Record<string, string>> {
  return runWorker<Record<string, string>>({ op: 'probe_capabilities' })
}

/** Health check: can the OCR engine load its local language data inside the sandbox? 'unavailable' when the data is missing. */
export function probeOcr(timeoutMs: number): Promise<'ready' | 'unavailable'> {
  return runWorker<'ready' | 'unavailable'>({ op: 'probe_ocr', ocrLangPath: b2bConfig().statements.ocrLangPath }, { timeoutMs })
}

/** Scanned PDFs are OCR'd up to this many pages (renders are stored encrypted, one blob per page). */
export const ocrMaxPages = () => 30

export function toApiError(err: unknown): ApiError | null {
  if (!(err instanceof SandboxError)) return null
  if (err.code === 'PARSE_TIMEOUT') return new ApiError(422, 'STATEMENT_PARSE_TIMEOUT', 'The file took too long to read and was refused')
  if (err.code === 'PARSE_MEMORY_LIMIT') return new ApiError(422, 'STATEMENT_TOO_COMPLEX', 'The file is too large or complex to read safely')
  return new ApiError(422, 'STATEMENT_UNREADABLE', 'The file could not be read as a statement')
}
