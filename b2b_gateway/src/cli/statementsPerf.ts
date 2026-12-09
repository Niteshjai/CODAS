// npm run statements:perf [-- --runs 5 --pages 50 --write]
//
// Measures the statement pipeline end to end on THIS machine, on a synthetic digital PDF of --pages pages
// (default 50, 30 rows a page, about 1500 transactions):
//   upload      consent, size and type checks, the (pass-through) virus scan, the sandboxed PDF extraction and page
//               renders, encryption and storage: what the POST /v1/customers/{id}/statements request does
//   parse       the statement_process job: table detection, parsing, confidence
//   analyse     the statement_analyse job: classification, the cash-flow analysis and the integrity signals
// Classification: the backend classifier is NOT called (the gateway cannot reach it from here); a local fixed-answer stub
// answers every row. The number therefore leaves out the network round trip to the backend classifier and the time its
// rules and merchant lookups take. Say so wherever the number is quoted.
// Also times OCR on a short scanned PDF (pages per second), once.
// The run needs the local Postgres and Redis (the harness refuses anything else), creates a throwaway organisation and removes it.
// --write rewrites the measured-results block of docs/statement-performance.md. Nothing in the output is statement content.
import { writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { closeSharedConnections } from '../testing/harness.js'
import { destroyTestOrgs } from '../testing/orgCleanup.js'
import { createOrganization } from '../tenancy/organizations.js'
import { setOrgStatus } from '../tenancy/platformOps.js'
import { withTenant, tenantContext } from '../tenancy/context.js'
import { platformPool } from '../db/tenantPool.js'
import { createCustomer } from '../customers/customers.js'
import { recordConsent } from '../consent/consents.js'
import { receiveStatement } from '../statements/service.js'
import { runNextJob } from '../packs/jobs.js'
import { generateStatement, type ScriptedRow } from '../sandbox/statementFiles.js'
import { Rng } from '../sandbox/rng.js'
import { TruthClassifier } from '../testing/statementClassifier.js'
import { setStatementClassifierForTests } from '../statements/classify.js'
import { initKeyProvider } from '../crypto/keyProviders.js'

const arg = (name: string, d: number) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? Number(process.argv[i + 1]) : d }
const RUNS = arg('runs', 5)
const PAGES = arg('pages', 50)
const ROWS_PER_PAGE = 30
const ms = () => Number(process.hrtime.bigint() / 1_000_000n)
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const log = { info: () => {}, warn: () => {}, error: () => {} }

/** About PAGES * 30 synthetic rows over eight months, from fixed pools; balances stay positive. */
function script(pages: number): { openingPaise: number; rows: ScriptedRow[] } {
  const r = new Rng('perf-statement')
  const shops = ['SYNTHETIC GROCER', 'SAMPLE FUEL STOP', 'TEST PHARMACY', 'DEMO CAFE', 'NORTHWIND MART', 'EXAMPLE TRAVEL']
  const rows: ScriptedRow[] = []
  const total = pages * ROWS_PER_PAGE
  let day = new Date(Date.UTC(2026, 1, 1))
  for (let i = 0; i < total; i++) {
    if (i % 6 === 0) day = new Date(day.getTime() + 86_400_000)
    const date = day.toISOString().slice(0, 10)
    if (i % 41 === 0) rows.push({ date, narration: 'NEFT-SAMPLE EMPLOYER-SALARY', creditPaise: r.int(40, 60) * 100_000, mode: 'NEFT', reference: `N${r.digits(9)}` })
    else if (i % 7 === 0) rows.push({ date, narration: `UPI/${r.digits(12)}/${r.pick(shops)}`, creditPaise: r.int(5, 40) * 10_000, mode: 'UPI', reference: r.digits(12) })
    else rows.push({ date, narration: `UPI/${r.digits(12)}/${r.pick(shops)}`, debitPaise: r.int(2, 90) * 1_000, mode: 'UPI', reference: r.digits(12) })
  }
  return { openingPaise: 20_00_000_00, rows }
}

async function main(): Promise<void> {
  await initKeyProvider()
  const owner = `perf-${randomBytes(4).toString('hex')}@example.test`
  const { orgId } = await createOrganization({ legalName: `Perf Run ${randomBytes(3).toString('hex')} Ltd`, orgType: 'nbfc', ownerEmail: owner }, { type: 'system', id: 'statements-perf' }, { seedSandbox: false })
  try {
    await setOrgStatus(orgId, 'active', { operator: 'statements-perf' })
    const ctx = tenantContext(orgId, 'sandbox')
    const actor = { apiKeyId: null, systemId: 'statements-perf' }
    setStatementClassifierForTests(new TruthClassifier(null))
    const customerId = await withTenant(ctx, async c => {
      const { customer } = await createCustomer(c, ctx, {}, actor)
      await recordConsent(c, ctx, customer.id, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), collectedBy: 'institution_digital' } as never, actor)
      return customer.id
    })

    const one = async (file: Buffer, filename: string) => {
      const t0 = ms()
      const { statementId } = await receiveStatement(ctx, customerId, { file, filename, mimetype: 'application/pdf', password: null, applicationDate: null }, actor)
      const tUpload = ms()
      const stage: Record<string, number> = {}
      for (;;) {
        // Which job runs next (a parse job queues the analyse job): read before running it
        const next = (await platformPool().query(`SELECT kind FROM b2b.job_queue WHERE resource_id = $1 AND state = 'queued' ORDER BY enqueued_at LIMIT 1`, [statementId])).rows[0]?.kind as string | undefined
        const s = ms()
        if (!(await runNextJob('perf', log))) break
        stage[next ?? 'other'] = (stage[next ?? 'other'] ?? 0) + (ms() - s)
      }
      const row = (await platformPool().query(`SELECT status, page_count, parse_confidence FROM b2b.statements WHERE id = $1`, [statementId])).rows[0]
      return { upload: tUpload - t0, parse: stage.statement_process ?? 0, analyse: stage.statement_analyse ?? 0, total: ms() - t0, status: row.status as string, pages: row.page_count as number, confidence: Number(row.parse_confidence) }
    }

    const g = await generateStatement({ seed: 'perf', layout: 'zenith', kind: 'pdf', script: script(PAGES), rowsPerPage: ROWS_PER_PAGE })
    const runs: Awaited<ReturnType<typeof one>>[] = []
    for (let i = 0; i < RUNS; i++) runs.push(await one(g.bytes, 'perf.pdf'))
    const rows = g.expected.rows.length

    // OCR: a short scanned PDF (the engine is slow; the pages are few)
    const scanPages = 3
    const sg = await generateStatement({ seed: 'perf-ocr', layout: 'zenith', kind: 'scanned_pdf', rows: scanPages * 12, rowsPerPage: 12 })
    const ocr = await one(sg.bytes, 'perf-scan.pdf')

    const stat = (k: 'upload' | 'parse' | 'analyse' | 'total') => ({ median: median(runs.map(r => r[k])), max: Math.max(...runs.map(r => r[k])) })
    const result = {
      machine: { cpu: os.cpus()[0]?.model.trim() ?? 'unknown', cores: os.cpus().length, ramGb: Math.round(os.totalmem() / 1024 ** 3 * 10) / 10, os: `${os.type()} ${os.release()} ${os.arch()}`, node: process.version },
      file: { pages: runs[0].pages, rows, bytes: g.bytes.length },
      runs: runs.length, statuses: [...new Set(runs.map(r => `${r.status} (confidence ${r.confidence})`))],
      seconds: Object.fromEntries((['upload', 'parse', 'analyse', 'total'] as const).map(k => [k, { median: stat(k).median / 1000, max: stat(k).max / 1000 }])),
      all: runs.map(r => r.total / 1000),
      ocr: { pages: ocr.pages, seconds: ocr.total / 1000, pagesPerSecond: Math.round((ocr.pages / (ocr.total / 1000)) * 100) / 100, status: ocr.status, confidence: ocr.confidence },
    }
    console.log(JSON.stringify(result, null, 2))
    if (process.argv.includes('--write')) writeResults(result)
  } finally {
    await destroyTestOrgs([orgId])
  }
}

function writeResults(r: ReturnType<typeof Object>): void {
  const x = r as any
  const f = (n: number) => n.toFixed(1)
  const block = [
    '<!-- measured:start (written by npm run statements:perf -- --write) -->',
    `Measured ${new Date().toISOString().slice(0, 10)} on: ${x.machine.cpu}, ${x.machine.cores} logical cores, ${x.machine.ramGb} GB RAM, ${x.machine.os}, Node ${x.machine.node}; local Postgres and Redis on the same machine; the backend classifier replaced by a local stub.`,
    '',
    `File: a synthetic digital PDF, ${x.file.pages} pages, ${x.file.rows} transactions, ${(x.file.bytes / 1024).toFixed(0)} KiB. ${x.runs} runs, outcome ${x.statuses.join(', ')}.`,
    '',
    '| Stage | Median (s) | Max (s) |',
    '| --- | --- | --- |',
    `| Upload request (checks, sandboxed extraction, page renders, encrypted storage) | ${f(x.seconds.upload.median)} | ${f(x.seconds.upload.max)} |`,
    `| Parse job | ${f(x.seconds.parse.median)} | ${f(x.seconds.parse.max)} |`,
    `| Analyse job (classification stub, analysis, integrity) | ${f(x.seconds.analyse.median)} | ${f(x.seconds.analyse.max)} |`,
    `| **Total, upload to integrity** | **${f(x.seconds.total.median)}** | **${f(x.seconds.total.max)}** |`,
    '',
    `All ${x.runs} totals (s): ${x.all.map(f).join(', ')}.`,
    '',
    `OCR, one run: a ${x.ocr.pages}-page scanned PDF took ${f(x.ocr.seconds)} s end to end (${x.ocr.pagesPerSecond} pages per second, upload and parse included, status ${x.ocr.status}, confidence ${x.ocr.confidence}).`,
    '<!-- measured:end -->',
  ].join('\n')
  const target = fileURLToPath(new URL('../../docs/statement-performance.md', import.meta.url))
  const doc = readFileSync(target, 'utf8')
  const next = doc.replace(/<!-- measured:start[\s\S]*?<!-- measured:end -->/, block)
  if (next === doc && !doc.includes('measured:start')) throw new Error('docs/statement-performance.md has no measured block')
  writeFileSync(target, next, 'utf8')
  console.log(`wrote ${target}`)
}

main()
  .catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1 })
  .finally(() => closeSharedConnections().then(() => process.exit()))
