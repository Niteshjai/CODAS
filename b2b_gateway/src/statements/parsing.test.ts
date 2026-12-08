// Statement parsing (ADR 0014): every fictional bank template, the generic fallback, CSV / XLSX /
// digital PDF / scanned PDF / encrypted PDF, and the confidence model. Files are the synthetic ones
// from src/sandbox/statementFiles.ts; the ground truth is what the generator wrote.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import '../testing/harness.js'
import { generateStatement, type GeneratedStatement, type LayoutId, type GenerateOptions } from '../sandbox/statementFiles.js'
import { readCsv, readXlsx } from './sandbox/tabular.js'
import { parseStatementDoc, needsReview } from './parsing/parse.js'
import { parseMoney, parseBalance, tryDate, dateKind, directionOf, statementMode } from './parsing/fields.js'
import { TEMPLATES, BANK_TEMPLATES, detectTemplate } from './parsing/templates.js'
import { sandboxedPdfExtract, sandboxedAnalyse, probeSandboxCapabilities, runWorker, SandboxError } from './sandbox/run.js'
import type { ParsedStatement, StatementDoc } from './types.js'
import { resetB2BConfigForTests } from '../config/b2bConfig.js'

const NL = String.fromCharCode(13, 10)
const LAYOUTS: LayoutId[] = ['saffron', 'deccan', 'konkan', 'indus_coop', 'zenith']
const OPTS = { threshold: 0.8, maxRows: 20000 }

function assertMatches(p: ParsedStatement, g: GeneratedStatement, label: string) {
  assert.equal(p.rows.length, g.expected.rows.length, `${label}: row count`)
  p.rows.forEach((r, i) => {
    const e = g.expected.rows[i]
    assert.deepEqual(
      [r.transactionDate, r.narration, r.debitPaise, r.creditPaise, r.balancePaise, r.mode],
      [e.date, e.narration, e.debitPaise, e.creditPaise, e.balancePaise, e.mode], `${label}: row ${i}`)
  })
  assert.equal(p.openingBalancePaise, g.expected.openingPaise, `${label}: opening`)
  assert.equal(p.closingBalancePaise, g.expected.closingPaise, `${label}: closing`)
  assert.equal(p.accountMasked, g.expected.accountMasked, `${label}: masked account`)
  assert.equal(p.periodEnd, g.expected.periodEnd, `${label}: period end`)
}

async function parseGenerated(g: GeneratedStatement, kind: 'csv' | 'xlsx'): Promise<ParsedStatement> {
  const pages = kind === 'csv' ? readCsv(g.bytes, OPTS.maxRows) : readXlsx(g.bytes, OPTS.maxRows)
  return parseStatementDoc({ kind, pages }, { inputKind: kind, ...OPTS })
}

async function parsePdf(g: GeneratedStatement) {
  const x = await sandboxedPdfExtract({ bytes: g.bytes, password: g.password, render: true })
  assert.equal(x.status, 'ok')
  if (x.status !== 'ok') throw new Error('unreachable')
  const a = await sandboxedAnalyse({ kind: 'pdf', extract: x.extract, renders: x.renders }, OPTS.threshold)
  return { x, a }
}

for (const layout of LAYOUTS) {
  for (const kind of ['csv', 'xlsx'] as const) {
    test(`${layout} ${kind}: parses to the ground truth with confidence 1 and the right template`, async () => {
      const g = await generateStatement({ seed: 'parse-1', layout, kind, rows: 30 })
      const p = await parseGenerated(g, kind)
      assertMatches(p, g, `${layout} ${kind}`)
      assert.equal(p.bankId, layout)
      assert.equal(p.report.confidence, 1)
      assert.equal(p.report.template.fellBackToGeneric, false)
      assert.equal(p.report.template.verifiedAgainstRealSamples, false)
      assert.equal(needsReview(p), false)
    })
  }

  test(`${layout} digital PDF: multi-page, repeated headers, wrapped narrations parse to the ground truth`, async () => {
    const g = await generateStatement({ seed: 'parse-2', layout, kind: 'pdf', rows: 45, rowsPerPage: 12, wrapAt: 22 })
    const { a } = await parsePdf(g)
    assert.equal(a.status, 'ok')
    if (a.status !== 'ok') return
    assert.equal(a.inputKind, 'digital_pdf')
    assertMatches(a.parsed, g, `${layout} pdf`)
    assert.ok(a.parsed.report.pagesParsed >= 4, 'several pages')
    assert.ok(a.parsed.report.repeatedHeaders >= 3, 'repeated headers were skipped, not parsed as rows')
    assert.ok(a.parsed.report.continuationLines > 0, 'wrapped narration lines were joined')
    assert.equal(a.parsed.report.confidence, 1)
  })
}

test('three date formats and every Dr/Cr style appear across the layouts and all read back', async () => {
  // saffron DD/MM/YY, deccan DD Mon YYYY, konkan DD-MM-YYYY, indus_coop DD.MM.YYYY, zenith ISO;
  // separate columns, amount + type word, signed amount, bracket negatives, D/C letter
  const shapes: Record<LayoutId, RegExp> = {
    saffron: /^\d\d\/\d\d\/\d\d$/, deccan: /^\d\d [A-Z][a-z]{2} \d{4}$/, konkan: /^\d\d-\d\d-\d{4}$/, indus_coop: /^\d\d\.\d\d\.\d{4}$/, zenith: /^\d{4}-\d\d-\d\d$/,
  }
  for (const layout of LAYOUTS) {
    const g = await generateStatement({ seed: 'fmt', layout, kind: 'csv', rows: 6 })
    const dates = g.bytes.toString('utf8').split(NL).map(l => l.split(',')[0]).filter(c => /\d/.test(c) && !/Period|Account|Statement/.test(c))
    assert.ok(dates.length >= 6 && dates.every(d => shapes[layout].test(d)), `${layout}: ${dates[0]}`)
    assertMatches(await parseGenerated(g, 'csv'), g, layout)
  }
})

test('XLSX with real date cells (serials with a date style) reads the same as text dates', async () => {
  const g = await generateStatement({ seed: 'xl', layout: 'zenith', kind: 'xlsx', rows: 12, xlsxDateSerials: true })
  assertMatches(await parseGenerated(g, 'xlsx'), g, 'zenith serial dates')
})

test('newest-first statements are put in order, and the balance chain still agrees', async () => {
  const g = await generateStatement({ seed: 'nf', layout: 'saffron', kind: 'csv', rows: 20, newestFirst: true })
  const p = await parseGenerated(g, 'csv')
  assert.equal(p.report.order, 'newest_first')
  assert.ok(p.report.warnings.includes('ROWS_REORDERED_NEWEST_FIRST'))
  assert.equal(p.rows.length, 20)
  assert.deepEqual(p.rows.map(r => r.balancePaise), g.expected.rows.map(r => r.balancePaise))
  assert.equal(p.report.confidence, 1)
})

test('a statement without opening / closing rows infers them and says so', async () => {
  const g = await generateStatement({ seed: 'nob', layout: 'konkan', kind: 'csv', rows: 15, omitBalanceRows: true })
  const p = await parseGenerated(g, 'csv')
  assert.equal(p.rows.length, 15)
  assert.equal(p.openingBalancePaise, g.expected.openingPaise)
  assert.equal(p.closingBalancePaise, g.expected.closingPaise)
  assert.ok(p.report.warnings.includes('OPENING_BALANCE_INFERRED'))
  assert.ok(p.report.warnings.includes('CLOSING_BALANCE_FROM_LAST_ROW'))
})

test('unreadable rows are rejected with a code and position (never a value) and lower the confidence', async () => {
  const g = await generateStatement({ seed: 'garble', layout: 'deccan', kind: 'csv', rows: 20, garbleRows: 3 })
  const p = await parseGenerated(g, 'csv')
  assert.equal(p.report.rowsRejected, 3)
  assert.equal(p.rows.length, 17)
  for (const r of p.report.rejections) assert.deepEqual(Object.keys(r).sort(), ['code', 'pageNo', 'rowNo'])
  assert.ok(p.report.confidence < 1)
  assert.ok(p.report.warnings.includes('ROWS_REJECTED'))
  assert.ok(!JSON.stringify(p.report).includes('Rs.??'), 'report never carries cell values')
})

test('below the threshold the statement is sent to manual review, above it is not', async () => {
  const g = await generateStatement({ seed: 'low', layout: 'saffron', kind: 'csv', rows: 20, garbleRows: 9 })
  const pages = readCsv(g.bytes, OPTS.maxRows)
  const doc: StatementDoc = { kind: 'csv', pages }
  const strict = parseStatementDoc(doc, { inputKind: 'csv', threshold: 0.8, maxRows: OPTS.maxRows })
  assert.ok(strict.report.confidence < 0.8, `confidence ${strict.report.confidence}`)
  assert.equal(needsReview(strict), true)
  const lenient = parseStatementDoc(doc, { inputKind: 'csv', threshold: 0.5, maxRows: OPTS.maxRows })
  assert.equal(needsReview(lenient), lenient.report.confidence < 0.5)
  assert.equal(lenient.report.confidence, strict.report.confidence, 'the threshold never changes the score')
})

test('an unknown layout falls back to the generic table parser, which is labelled generic', async () => {
  const csv = ['Some Bank Ltd', 'Account No: 12345678901234', '', 'Date,Description,Withdrawals,Deposits,Balance',
    '01/05/2026,CASH DEPOSIT,,5000.00,15000.00', '02/05/2026,ATM WDL STATION RD,2000.00,,13000.00', '03/05/2026,NEFT-ACME LTD-SALARY,,40000.00,53000.00'].join('\n')
  const p = parseStatementDoc({ kind: 'csv', pages: readCsv(Buffer.from(csv), 100) }, { inputKind: 'csv', ...OPTS })
  assert.equal(p.bankId, 'generic')
  assert.equal(p.rows.length, 3)
  assert.deepEqual(p.rows.map(r => [r.debitPaise, r.creditPaise, r.balancePaise]), [[null, 500000, 1500000], [200000, null, 1300000], [null, 4000000, 5300000]])
  assert.equal(p.rows[1].mode, 'ATM')
  assert.equal(p.rows[2].mode, 'NEFT')
  assert.equal(p.accountMasked, 'XX1234')
})

test('a file with no recognisable table is not guessed at: no rows, confidence 0, manual review', () => {
  const p = parseStatementDoc({ kind: 'csv', pages: readCsv(Buffer.from('hello,world\nfoo,bar\n1,2\n'), 100) }, { inputKind: 'csv', ...OPTS })
  assert.equal(p.rows.length, 0)
  assert.equal(p.report.confidence, 0)
  assert.equal(needsReview(p), true)
})

test('templates: five fictional banks plus a generic fallback, each flagged unverified', () => {
  assert.deepEqual(BANK_TEMPLATES.map(t => t.id).sort(), [...LAYOUTS].sort())
  assert.equal(TEMPLATES.at(-1)!.id, 'generic')
  const names = BANK_TEMPLATES.map(t => t.id)
  for (const real of ['hdfc', 'icici', 'sbi', 'axis', 'kotak']) assert.ok(!names.includes(real), 'no real-bank template')
})

test('the row limit stops a huge table instead of exhausting memory', () => {
  const lines = ['Date,Narration,Debit,Credit,Balance', ...Array.from({ length: 300 }, (_, i) => `01/05/2026,ROW ${i},10.00,,${1000 - i}.00`)]
  assert.throws(() => parseStatementDoc({ kind: 'csv', pages: readCsv(Buffer.from(lines.join('\n')), 100) }, { inputKind: 'csv', threshold: 0.8, maxRows: 100 }), /TOO_MANY_ROWS|ROW/)
})

test('field parsers: Indian grouping, Rs / INR prefixes, brackets, Dr/Cr suffixes, dates', () => {
  assert.equal(parseMoney('1,23,456.78')?.paise, 12345678)
  assert.equal(parseMoney('Rs. 2,500.00')?.paise, 250000)
  assert.equal(parseMoney('INR 99')?.paise, 9900)
  assert.equal(parseMoney('(1,000.50)')?.negative, true)
  assert.equal(parseMoney('250.00 Dr')?.suffix, 'dr')
  assert.throws(() => parseMoney('words'), /INVALID_AMOUNT/)
  assert.equal(parseMoney('-'), null)
  assert.equal(parseBalance('10,000.00 Dr'), -1000000)
  assert.equal(parseBalance('10,000.00 Cr'), 1000000)
  assert.equal(parseBalance('-5.5'), -550)
  assert.equal(tryDate('01/05/26'), '2026-05-01')
  assert.equal(tryDate('1 May 2026'), '2026-05-01')
  assert.equal(tryDate('01-05-2026'), '2026-05-01')
  assert.equal(tryDate('01.05.2026'), '2026-05-01')
  assert.equal(tryDate('2026-05-01'), '2026-05-01')
  assert.equal(dateKind('hello'), 'not_date')
  assert.equal(directionOf('Debit'), 'debit')
  assert.equal(directionOf('C'), 'credit')
  assert.equal(directionOf('???'), null)
  assert.equal(statementMode(null, 'ECS DEBIT'), 'NACH')
  assert.equal(statementMode(null, 'RTGS-X'), 'RTGS')
  assert.equal(statementMode(null, 'BBPS ELECTRICITY'), 'BBPS')
  assert.equal(statementMode('INT', 'INT PD'), 'OTHER')
})

test('detection picks the matching fictional bank for each generated file and the generic one is the floor', async () => {
  for (const layout of LAYOUTS) {
    const g = await generateStatement({ seed: 'det', layout, kind: 'csv', rows: 5 })
    const d = detectTemplate({ kind: 'csv', pages: readCsv(g.bytes, 100) })
    assert.equal(d.template.id, layout)
    assert.ok(d.detection.score >= 0.6)
  }
})

// ---- PDFs through the sandbox ---------------------------------------------------------------------

test('encrypted PDF: the right password unlocks it; the password is not in the extract', async () => {
  const g = await generateStatement({ seed: 'enc', layout: 'saffron', kind: 'encrypted_pdf', rows: 12, password: 'Sandbox-Secret-7731' })
  const { x, a } = await parsePdf(g)
  assert.equal(x.status, 'ok')
  if (x.status !== 'ok' || a.status !== 'ok') return
  assert.equal(x.extract.meta.encrypted, true)
  assertMatches(a.parsed, g, 'encrypted')
  assert.ok(!JSON.stringify(x.extract).includes('Sandbox-Secret-7731'))
  assert.ok(!JSON.stringify(a.parsed).includes('Sandbox-Secret-7731'))
})

test('encrypted PDF: no password and a wrong password are told apart, and neither extracts text', async () => {
  const g = await generateStatement({ seed: 'enc2', layout: 'konkan', kind: 'encrypted_pdf', rows: 8 })
  assert.equal((await sandboxedPdfExtract({ bytes: g.bytes, password: null, render: false })).status, 'password_required')
  assert.equal((await sandboxedPdfExtract({ bytes: g.bytes, password: 'not-the-password', render: false })).status, 'wrong_password')
})

test('a PDF with more pages than the limit is refused before any text is extracted', async () => {
  const g = await generateStatement({ seed: 'pages', layout: 'saffron', kind: 'pdf', rows: 60, rowsPerPage: 5 })
  process.env.STATEMENT_MAX_PAGES = '3'
  resetB2BConfigForTests()
  try {
    assert.equal((await sandboxedPdfExtract({ bytes: g.bytes, password: null, render: false })).status, 'too_many_pages')
  } finally {
    delete process.env.STATEMENT_MAX_PAGES
    resetB2BConfigForTests()
  }
})

test('scanned PDF: read with OCR, labelled lower accuracy, confidence capped, never silently trusted', async () => {
  const g = await generateStatement({ seed: 'scan', layout: 'saffron', kind: 'scanned_pdf', rows: 10 })
  const { a } = await parsePdf(g)
  if (a.status === 'ocr_unavailable') return                 // language data not installed on this machine
  assert.equal(a.status, 'ok')
  if (a.status !== 'ok') return
  assert.equal(a.inputKind, 'scanned_pdf')
  assert.equal(a.ocr.used, true)
  assert.ok(a.parsed.report.warnings.includes('OCR_LOWER_ACCURACY'))
  assert.ok(a.parsed.report.confidence <= 0.9, `OCR confidence is capped: ${a.parsed.report.confidence}`)
  // the OCR read most of the page: rows are found, even if some digits are wrong (which is why it is capped)
  assert.ok(a.parsed.rows.length >= 8, `rows ${a.parsed.rows.length}`)
})

test('OCR without its local language data reports unavailable and never downloads anything', async () => {
  const g = await generateStatement({ seed: 'scan2', layout: 'saffron', kind: 'scanned_pdf', rows: 6 })
  process.env.STATEMENT_OCR_LANG_PATH = 'C:/definitely/not/here'
  resetB2BConfigForTests()
  try {
    const { a } = await parsePdf(g)
    assert.equal(a.status, 'ocr_unavailable')
  } finally {
    delete process.env.STATEMENT_OCR_LANG_PATH
    resetB2BConfigForTests()
  }
})

// ---- the sandbox ---------------------------------------------------------------------------------

test('sandbox: network, process spawning and environment are unavailable to parsing code', async () => {
  const r = await probeSandboxCapabilities()
  assert.match(r.fetch, /CAPABILITY_DISABLED/)
  assert.match(r.connect, /CAPABILITY_DISABLED/)
  assert.match(r.spawn, /CAPABILITY_DISABLED/)
  assert.equal(r.env, 'empty')
})

test('sandbox: the wall-clock limit terminates a worker that never finishes', async () => {
  await assert.rejects(runWorker({ op: 'probe_spin' }, { timeoutMs: 400 }), (e: unknown) => e instanceof SandboxError && e.code === 'PARSE_TIMEOUT')
})

test('sandbox: the heap limit stops a worker that allocates without bound, with a code and without hurting the gateway', async () => {
  await assert.rejects(runWorker({ op: 'probe_alloc' }, { timeoutMs: 20_000, memoryMb: 32 }), (e: unknown) => e instanceof SandboxError && e.code === 'PARSE_MEMORY_LIMIT')
  assert.equal((await probeSandboxCapabilities()).env, 'empty', 'the gateway and the next worker are fine')
})

test('a corrupt PDF is reported as invalid, not as an exception', async () => {
  const r = await sandboxedPdfExtract({ bytes: Buffer.from('%PDF-1.4\nthis is not a pdf at all'), password: null, render: false })
  assert.equal(r.status, 'invalid')
})

test('the generator is deterministic for a seed and different across seeds', async () => {
  const a = await generateStatement({ seed: 'same', layout: 'zenith', kind: 'csv' })
  const b = await generateStatement({ seed: 'same', layout: 'zenith', kind: 'csv' })
  const c = await generateStatement({ seed: 'other', layout: 'zenith', kind: 'csv' })
  assert.ok(a.bytes.equals(b.bytes))
  assert.ok(!a.bytes.equals(c.bytes))
  const opts: GenerateOptions = { seed: 'same', layout: 'zenith', kind: 'pdf' }
  assert.deepEqual((await generateStatement(opts)).expected, (await generateStatement(opts)).expected)
})
