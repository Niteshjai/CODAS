// Fuzz and hostile-input tests for the statement parser sandbox (ADR 0014, Phase 6).
//
// The corpus is generated here at test time (src/testing/statementFuzz.ts): corrupt, truncated, oversized, deeply
// nested and malicious PDFs (JavaScript and launch actions, embedded files, XFA, absurd object counts, decompression
// bombs, invalid cross-reference tables), malformed CSV, and XLSX zip bombs, huge shared-string tables and formula
// cells, plus a bounded randomised run with a FIXED seed so CI is deterministic.
//
// Every case must end the same way: a clean outcome (a status) or a SandboxError with one of the closed set of
// codes, inside the time limit, with the gateway process alive and the next job unaffected. Nothing in this file
// contains a real document, and a failure prints only the case name and the code.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import '../testing/harness.js'
import { generateStatement } from '../sandbox/statementFiles.js'
import { runWorker, SandboxError, probeSandboxCapabilities, type SandboxFailureCode } from './sandbox/run.js'
import { parseStatementDoc, needsReview } from './parsing/parse.js'
import { maliciousCsvs, maliciousPdfs, maliciousXlsx, mutate, type FuzzCase } from '../testing/statementFuzz.js'
import type { AnalyseOutcome } from './sandbox/worker.js'
import type { PdfOutcome } from './sandbox/pdf.js'

const TIME_MS = 20_000          // per case: well under the production limit (60 s), generous for a busy CI box
const MEMORY_MB = 256           // per worker heap
const CODES: SandboxFailureCode[] = ['PARSE_TIMEOUT', 'PARSE_MEMORY_LIMIT', 'PARSE_FAILED', 'FILE_UNREADABLE', 'TOO_MANY_ROWS']
const PDF_STATUSES = ['ok', 'password_required', 'wrong_password', 'invalid', 'too_many_pages']
const ANALYSE_STATUSES = ['ok', 'ocr_unavailable', 'ocr_failed', 'no_renders']

interface Verdict { name: string; result: string; ms: number }
const verdicts: Verdict[] = []

/** One file through the whole parse path the service uses: extract (PDF) then analyse. Returns a short, content-free result label. */
async function runCase(c: FuzzCase): Promise<string> {
  const t0 = Date.now()
  let label: string
  try {
    if (c.kind === 'pdf') {
      const x = await runWorker<PdfOutcome>({ op: 'pdf_extract', bytes: c.bytes, password: null, maxPages: 200, render: false, renderMaxPages: 0 }, { timeoutMs: TIME_MS, memoryMb: MEMORY_MB })
      assert.ok(PDF_STATUSES.includes(x.status), `${c.name}: pdf status`)
      label = `pdf:${x.status}`
      if (x.status === 'ok') {
        const a = await runWorker<AnalyseOutcome>({ op: 'analyse', source: { kind: 'pdf', extract: x.extract, renders: [] }, ocrLangPath: null, threshold: 0.8, maxRows: 20000 }, { timeoutMs: TIME_MS, memoryMb: MEMORY_MB })
        assert.ok(ANALYSE_STATUSES.includes(a.status), `${c.name}: analyse status`)
        label += a.status === 'ok' ? (needsReview(a.parsed) ? '>needs_manual_review' : '>parsed') : `>${a.status}`
        if (a.status === 'ok' && a.parsed.rows.length === 0) assert.ok(needsReview(a.parsed), `${c.name}: no rows must be manual review`)
      }
    } else {
      const a = await runWorker<AnalyseOutcome>({ op: 'analyse', source: { kind: 'tabular', format: c.kind, bytes: c.bytes }, ocrLangPath: null, threshold: 0.8, maxRows: 20000 }, { timeoutMs: TIME_MS, memoryMb: MEMORY_MB })
      assert.ok(ANALYSE_STATUSES.includes(a.status), `${c.name}: analyse status`)
      label = `${c.kind}:${a.status === 'ok' ? (needsReview(a.parsed) ? 'needs_manual_review' : 'parsed') : a.status}`
    }
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err
    assert.ok(err instanceof SandboxError, `${c.name}: only a SandboxError may come out of the sandbox (got ${(err as Error)?.constructor?.name})`)
    assert.ok(CODES.includes(err.code), `${c.name}: code ${err.code}`)
    label = `error:${err.code}`
  }
  const ms = Date.now() - t0
  assert.ok(ms < TIME_MS * 2 + 5000, `${c.name}: took ${ms} ms`)
  verdicts.push({ name: c.name, result: label, ms })
  return label
}

let valid: Awaited<ReturnType<typeof generateStatement>>
before(async () => { valid = await generateStatement({ seed: 'fuzz-base', layout: 'zenith', kind: 'pdf', rows: 24 }) })

test('the gateway keeps working after every hostile case: the sandbox probe still answers', async () => {
  assert.equal((await probeSandboxCapabilities()).env, 'empty')
})

test('hostile PDFs: JavaScript, launch actions, embedded files, XFA, absurd counts, nesting, cycles, invalid cross-references, truncation', async () => {
  const cases = maliciousPdfs(valid.bytes).filter(c => !/bomb|large-random|huge-media/.test(c.name))
  for (const c of cases) await runCase(c)
  // Active content is never executed, so a document that only carries it is read as a (table-less) document: no rows, manual review
  for (const name of ['javascript-open-action', 'javascript-annotation', 'launch-action', 'embedded-file', 'xfa-form']) {
    const v = verdicts.find(x => x.name === name)!
    assert.ok(/^pdf:ok>(needs_manual_review|no_renders|ocr_unavailable|ocr_failed)$|^pdf:invalid$|^error:/.test(v.result), `${name}: ${v.result}`)
  }
  // A page-count claim far above the real count must not make us read a million pages
  assert.ok(verdicts.find(x => x.name === 'page-count-claim')!.ms < TIME_MS)
})

test('decompression bombs and oversized PDFs end in a clean outcome inside the time and memory limits', async () => {
  const before = process.memoryUsage().rss
  for (const c of maliciousPdfs(valid.bytes).filter(c => /bomb|large-random|huge-media/.test(c.name))) await runCase(c)
  const grew = Math.round((process.memoryUsage().rss - before) / 1024 / 1024)
  // The gateway process itself must not have absorbed the inflated data (the worker is terminated, its memory returned)
  assert.ok(grew < 1024, `the main process grew by ${grew} MiB`)
  assert.equal((await probeSandboxCapabilities()).env, 'empty')
})

test('malformed CSV: binary, NUL bytes, unterminated quotes, an 8 MiB single line, 100 000 columns, too many rows, bad encodings, formulas', async () => {
  for (const c of maliciousCsvs()) await runCase(c)
  assert.equal(verdicts.find(x => x.name === 'too-many-rows')!.result, 'error:TOO_MANY_ROWS')
  // Formula text is data: a row that starts with = or @ is read as ordinary text (nothing evaluates it), and the file ends cleanly either way
  assert.match(verdicts.find(x => x.name === 'formula-injection')!.result, /^csv:(parsed|needs_manual_review)$|^error:/)
})

test('malformed XLSX: not a zip, no workbook, zip bombs, 4 million shared strings, formula cells, absurd references and dates', async () => {
  for (const c of maliciousXlsx()) await runCase(c)
  assert.match(verdicts.find(x => x.name === 'zip-bomb-declared')!.result, /^error:FILE_UNREADABLE$/, 'declared-size bomb refused before inflating')
  assert.match(verdicts.find(x => x.name === 'not-a-zip')!.result, /^error:FILE_UNREADABLE$/)
  assert.match(verdicts.find(x => x.name === 'row-count-over-limit')!.result, /^error:TOO_MANY_ROWS$/)
  assert.match(verdicts.find(x => x.name === 'formula-cells')!.result, /needs_manual_review|error:/, 'formulas are never evaluated')
})

test('randomised, fixed seed: 12 mutations of a valid PDF, 5 of a CSV and 5 of an XLSX all end cleanly', async () => {
  const csv = await generateStatement({ seed: 'fuzz-base', layout: 'saffron', kind: 'csv', rows: 20 })
  const xlsxFile = await generateStatement({ seed: 'fuzz-base', layout: 'deccan', kind: 'xlsx', rows: 20 })
  let i = 0
  for (const b of mutate(valid.bytes, 'fuzz-pdf-2026', 12)) await runCase({ name: `mut-pdf-${i++}`, kind: 'pdf', bytes: b })
  for (const b of mutate(csv.bytes, 'fuzz-csv-2026', 5)) await runCase({ name: `mut-csv-${i++}`, kind: 'csv', bytes: b })
  for (const b of mutate(xlsxFile.bytes, 'fuzz-xlsx-2026', 5)) await runCase({ name: `mut-xlsx-${i++}`, kind: 'xlsx', bytes: b })
  // Determinism: the same seed gives the same damage
  assert.deepEqual(mutate(valid.bytes, 'fuzz-pdf-2026', 3).map(b => b.length), mutate(valid.bytes, 'fuzz-pdf-2026', 3).map(b => b.length))
})

test('a parsed file that is hostile-but-readable never reaches "parsed" without rows: no table means manual review with confidence 0', () => {
  const p = parseStatementDoc({ kind: 'csv', pages: [{ pageNo: 1, lines: [] }] }, { inputKind: 'csv', threshold: 0.8, maxRows: 20000 })
  assert.equal(p.rows.length, 0)
  assert.equal(p.report.confidence, 0)
  assert.equal(needsReview(p), true)
})

test('the summary of what the fuzz run saw holds only case names, labels and timings (no content)', () => {
  assert.ok(verdicts.length >= 50, `${verdicts.length} cases ran`)
  for (const v of verdicts) assert.match(v.result, /^[a-z_>:A-Z]+$/)
  if (process.env.FUZZ_REPORT) console.log(JSON.stringify(verdicts))
})
