import PDFDocument from 'pdfkit'
import type { StatementReport } from './build.js'

// The PDF form of the statement report (pdfkit, already a dependency): text, two small tables and two
// vector charts (monthly credits and debits as bars, month-end balance as a line). Generated on demand,
// never stored. Standard Helvetica fonts only, so text is limited to what they render: the rupee sign is
// written "Rs". The disclaimer is on the first page and in the footer of every page.

const INK = '#1b1f2a'
const MUTED = '#5b6270'
const CREDIT = '#1f6f8b'
const DEBIT = '#c8553d'
const LINE = '#2d3047'
const GRID = '#d9dce3'
const M = 48
const W = 595.28 - 2 * M

const ascii = (s: string) => s.replace(/₹/g, 'Rs').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7e]/g, '?')
const rs = (paise: number | null | undefined) => (paise === null || paise === undefined ? 'n/a' : `Rs ${(Math.round(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`)
const pct = (v: number | null | undefined) => (v === null || v === undefined ? 'n/a' : `${Math.round(v * 1000) / 10}%`)
const num = (v: number | null | undefined) => (v === null || v === undefined ? 'n/a' : String(v))

export function reportPdf(report: StatementReport): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: M, bufferPages: false,
      info: { Title: 'Bank statement analysis report', Subject: 'Decision support for human review', Producer: 'AssetMap Institution API', CreationDate: new Date(report.generatedAt) },
    })
    const chunks: Buffer[] = []
    doc.on('data', (c: Buffer) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const footer = () => {
      const y = doc.page.height - 34
      const keep = doc.page.margins.bottom
      doc.page.margins.bottom = 0
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text('Decision support for human review: measurements and risk signals, not a decision. Generated ' + report.generatedAt.slice(0, 10) + '.', M, y, { width: W, align: 'center', lineBreak: false })
      doc.page.margins.bottom = keep
    }
    doc.on('pageAdded', footer)
    footer()

    const h1 = (t: string) => { doc.moveDown(0.8); ensure(40); doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text(ascii(t), M, doc.y, { width: W }); doc.moveDown(0.3) }
    const p = (t: string, o: { size?: number; color?: string; bold?: boolean } = {}) => { doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size ?? 9.5).fillColor(o.color ?? INK).text(ascii(t), M, doc.y, { width: W }) ; doc.moveDown(0.25) }
    const ensure = (h: number) => { if (doc.y + h > doc.page.height - 60) doc.addPage() }
    const kv = (rows: [string, string][]) => {
      for (const [k, v] of rows) {
        ensure(14)
        const y = doc.y
        doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(ascii(k), M, y, { width: 190, lineBreak: false })
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(ascii(v), M + 195, y, { width: W - 195 })
        doc.moveDown(0.15)
      }
    }

    // ---- title and disclaimer
    doc.font('Helvetica-Bold').fontSize(18).fillColor(INK).text('Bank statement analysis report', M, M, { width: W })
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(ascii(`Statement ${report.statement.statementId}  |  report version ${report.reportVersion}`), { width: W })
    doc.moveDown(0.6)
    const boxY = doc.y
    const boxH = 70
    doc.rect(M, boxY, W, boxH).fillAndStroke('#f3f4f7', GRID)
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text('Decision support only', M + 8, boxY + 6, { width: W - 16 })
    doc.font('Helvetica').fontSize(8.5).fillColor(INK).text(ascii(report.disclaimer), M + 8, boxY + 19, { width: W - 16 })
    doc.y = boxY + boxH + 6

    // ---- summary
    const s = report.summary
    h1('Summary')
    kv([
      ['Period', `${report.statement.period.start ?? 'n/a'} to ${report.statement.period.end ?? 'n/a'}`],
      ['Months covered', `${s.monthsCovered} (${s.fullMonths} full${s.partialMonths.length ? `, partial: ${s.partialMonths.join(', ')}` : ''})`],
      ['Account', report.statement.accountMasked ?? 'n/a'],
      ['Bank template', report.statement.bankDetected ?? 'n/a'],
      ['Verified monthly income', rs(s.verifiedMonthlyIncomePaise)],
      ['Monthly obligations detected', rs(s.obligationsMonthlyPaise)],
      ['Fixed-obligation ratio', s.foir === null ? `not computed (${s.foirNotComputedReason ?? 'n/a'})` : pct(s.foir)],
      ['Monthly surplus', rs(s.surplusMonthlyPaise)],
      ['Average month-end balance', rs(s.averageMonthEndBalancePaise)],
      ['Lowest balance', rs(s.minimumBalancePaise)],
      ['Integrity level (for review)', s.integrityLevel.replace(/_/g, ' ')],
      ['Items not evaluated', String(s.notEvaluatedCount)],
    ])

    // ---- income
    h1('Income')
    kv([['Verified monthly income', rs(report.income.verifiedMonthlyPaise)], ['Salary detected', report.income.salary.detected ? `yes (confidence ${num(report.income.salary.confidence)})` : 'no'],
      ['Unverified credits (not counted)', `${report.income.unverifiedCandidates.count}, ${rs(report.income.unverifiedCandidates.totalPaise)}`],
      ['Possible own-account transfers', `${report.income.possibleOwnTransfers.count}, ${rs(report.income.possibleOwnTransfers.totalPaise)} (${report.income.possibleOwnTransfers.countedAsIncome ? 'counted as income' : 'excluded from income'})`]])
    for (const [kind, v] of Object.entries(report.income.byKindMonthlyPaise).filter(([, v]) => v > 0)) p(`${kind.replace(/_/g, ' ')}: ${rs(v)} per month`, { size: 9, color: MUTED })

    // ---- obligations
    h1('Obligations')
    if (!report.obligations.items.length) p('No recurring obligations were detected in this statement. Obligations paid from other accounts or in cash are not visible here.', { color: MUTED })
    for (const o of report.obligations.items.slice(0, 15)) {
      ensure(14)
      p(`${o.type.replace(/_/g, ' ')} (${o.frequency}): about ${rs(o.estimatedMonthlyPaise)} per month, seen in ${o.monthsPresent} month(s), last ${o.lastSeen}. ${o.countedInFoir ? 'Counted' : `Not counted (${(o.notCountedReason ?? '').toLowerCase().replace(/_/g, ' ')})`}.`, { size: 9 })
    }

    // ---- cash flow
    h1('Cash flow')
    const months = report.cashFlow.monthly
    if (!months.length) p('No monthly series: the statement has no readable transactions.', { color: MUTED })
    else {
      barChart(doc, months.map(m => ({ label: m.month.slice(2), a: m.creditsPaise, b: m.debitsPaise })), 'Monthly credits and debits (Rs)')
      const bal = months.filter(m => m.closingBalancePaise !== null).map(m => ({ label: m.month.slice(2), v: m.closingBalancePaise as number }))
      lineChart(doc, bal, 'Month-end balance (Rs)')
      doc.font('Helvetica-Bold').fontSize(8).fillColor(INK)
      ensure(14 + months.length * 11)
      const cols = [M, M + 62, M + 150, M + 238, M + 326, M + 414]
      ;['Month', 'Credits', 'Debits', 'Own transfers in', 'Own transfers out', 'Month-end balance'].forEach((t, i) => doc.text(t, cols[i], doc.y, { width: 86, continued: i < 5, lineBreak: false }))
      doc.moveDown(0.9)
      for (const m of months) {
        const y = doc.y
        doc.font('Helvetica').fontSize(8).fillColor(INK)
        ;[`${m.month}${m.partial ? ' (partial)' : ''}`, rs(m.creditsPaise), rs(m.debitsPaise), rs(m.ownTransferCreditsPaise), rs(m.ownTransferDebitsPaise), rs(m.closingBalancePaise)].forEach((t, i) => doc.text(ascii(t), cols[i], y, { width: 86, lineBreak: false }))
        doc.y = y + 11
      }
    }
    doc.moveDown(0.5)
    const b = report.cashFlow.bounces
    kv([['Cheque / mandate / EMI bounces', `${b.chequeBounces} / ${b.mandateBounces} / ${b.emiBounces}`], ['Return and penalty charges', `${b.returnCharges} / ${b.penaltyCharges}`],
      ['Days below low-balance threshold', `${report.cashFlow.balance.daysBelowThreshold} of ${report.cashFlow.balance.daysAssessed} (threshold ${rs(report.cashFlow.balance.lowBalanceThresholdPaise)})`],
      ['Cash deposits', `${report.cashFlow.cash.depositsCount}, ${rs(report.cashFlow.cash.depositsPaise)} (${pct(report.cashFlow.cash.depositShareOfCredits)} of credits)`],
      ['Cash withdrawals', `${report.cashFlow.cash.withdrawalsCount}, ${rs(report.cashFlow.cash.withdrawalsPaise)} (${pct(report.cashFlow.cash.withdrawalShareOfDebits)} of debits)`],
      ['Large transactions', `${report.cashFlow.largeTransactions.count} at or above ${rs(report.cashFlow.largeTransactions.thresholdPaise)}`]])

    // ---- integrity
    h1('Integrity signals (risk signals for human review)')
    const ig = report.integrity
    p(ig.notice, { size: 9, color: MUTED })
    if (ig.status === 'not_computed') p('Integrity signals were not computed for this statement.')
    else {
      p(`Overall level: ${ig.overallLevel.replace(/_/g, ' ')}. Signals: ${ig.countsBySeverity.high} high, ${ig.countsBySeverity.medium} medium, ${ig.countsBySeverity.low} low. Checks run: ${ig.detectorsEvaluated}; not run: ${ig.detectorsNotEvaluated}${ig.limitedCoverage ? ' (limited coverage)' : ''}.`, { bold: true, size: 9 })
      for (const x of ig.signals.slice(0, 20)) {
        ensure(40)
        p(`[${x.severity}] ${x.signalCode}: ${x.explanation}`, { size: 9 })
        p(`Possible innocent causes: ${x.possibleBenignCauses.join('; ')}`, { size: 8, color: MUTED })
      }
      if (ig.signals.length > 20) p(`${ig.signals.length - 20} further signal(s) are available from the integrity endpoint.`, { size: 8, color: MUTED })
      if (ig.whatToCheckManually.length) { p('What to check manually', { bold: true, size: 9 }); for (const c of ig.whatToCheckManually) p(`- ${c.check}`, { size: 8.5 }) }
    }

    // ---- parsing quality
    h1('Parsing quality and completeness')
    const q = report.parsingQuality
    kv([['Parse confidence', pct(q.parseConfidence)], ['Input', q.inputKind.replace(/_/g, ' ')], ['Pages parsed / total', `${num(q.pagesParsed)} / ${num(q.pagesTotal)}`], ['Pages read with OCR', String(q.ocrPages)],
      ['Rows read / unreadable', `${q.rowsParsed} / ${q.rowsUnreadable}`], ['Unclassified share', pct(q.unclassifiedShare)], ['Share needing review', pct(q.needsReviewShare)],
      ['Share labelled by AI', pct(q.aiLabelledShare)], ['Rows with a printed balance', pct(q.balanceRowsShare)]])
    if (q.ocrNotice) p(q.ocrNotice, { size: 9, color: MUTED })
    if (q.notEvaluated.length) { p('Not evaluated', { bold: true, size: 9 }); for (const n of q.notEvaluated) p(`- ${n.item}: ${n.reason}`, { size: 8.5 }) }

    // ---- assumptions
    h1('Assumptions')
    for (const a of report.assumptions) p(`${a.code}: ${a.text}`, { size: 8.5 })
    p(`Methodology: ${report.methodology.analysis.id} ${report.methodology.analysis.version}${report.methodology.integrity ? `; ${report.methodology.integrity.id} ${report.methodology.integrity.version}` : ''}. Analysed ${report.freshness.analysedAt.slice(0, 10)}.`, { size: 8, color: MUTED })
    h1('Disclaimer')
    p(report.disclaimer, { size: 9 })
    doc.end()
  })
}

function axisMax(v: number): number {
  if (v <= 0) return 1
  const e = 10 ** Math.floor(Math.log10(v))
  return Math.ceil(v / e) * e
}

function barChart(doc: PDFKit.PDFDocument, data: { label: string; a: number; b: number }[], title: string): void {
  const H = 110
  if (doc.y + H + 40 > doc.page.height - 60) doc.addPage()
  doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(title, M, doc.y, { width: W })
  const top = doc.y + 6
  const left = M + 44
  const w = W - 44
  const max = axisMax(Math.max(...data.flatMap(d => [d.a, d.b]), 0) / 100) * 100
  doc.font('Helvetica').fontSize(7).fillColor(MUTED)
  for (let i = 0; i <= 2; i++) {
    const y = top + H - (H * i) / 2
    doc.moveTo(left, y).lineTo(left + w, y).lineWidth(0.4).strokeColor(GRID).stroke()
    doc.fillColor(MUTED).text(rs((max * i) / 2), M, y - 3, { width: 40, align: 'right', lineBreak: false })
  }
  const slot = w / Math.max(1, data.length)
  const bar = Math.min(18, (slot - 4) / 2)
  data.forEach((d, i) => {
    const x = left + i * slot + (slot - 2 * bar) / 2
    const ha = (d.a / max) * H
    const hb = (d.b / max) * H
    doc.rect(x, top + H - ha, bar, ha).fill(CREDIT)
    doc.rect(x + bar, top + H - hb, bar, hb).fill(DEBIT)
    doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(d.label, left + i * slot, top + H + 3, { width: slot, align: 'center', lineBreak: false })
  })
  const ly = top + H + 14
  doc.rect(left, ly, 7, 7).fill(CREDIT); doc.font('Helvetica').fontSize(7.5).fillColor(INK).text('Credits', left + 10, ly, { lineBreak: false })
  doc.rect(left + 60, ly, 7, 7).fill(DEBIT); doc.fillColor(INK).text('Debits', left + 70, ly, { lineBreak: false })
  doc.y = ly + 16
}

function lineChart(doc: PDFKit.PDFDocument, data: { label: string; v: number }[], title: string): void {
  const H = 100
  if (doc.y + H + 36 > doc.page.height - 60) doc.addPage()
  doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(title, M, doc.y, { width: W })
  if (data.length < 2) { doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text('Not enough balance data to draw a line (needs at least two month-end balances).', M, doc.y + 2, { width: W }); doc.moveDown(0.8); return }
  const top = doc.y + 6
  const left = M + 44
  const w = W - 44
  const vs = data.map(d => d.v)
  const lo = Math.min(0, ...vs)
  const hi = axisMax(Math.max(...vs, 1) / 100) * 100
  const y = (v: number) => top + H - ((v - lo) / (hi - lo || 1)) * H
  for (let i = 0; i <= 2; i++) {
    const v = lo + ((hi - lo) * i) / 2
    doc.moveTo(left, y(v)).lineTo(left + w, y(v)).lineWidth(0.4).strokeColor(GRID).stroke()
    doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(rs(v), M, y(v) - 3, { width: 40, align: 'right', lineBreak: false })
  }
  const step = w / (data.length - 1)
  data.forEach((d, i) => { const px = left + i * step; if (i === 0) doc.moveTo(px, y(d.v)); else doc.lineTo(px, y(d.v)) })
  doc.lineWidth(1.4).strokeColor(LINE).stroke()
  data.forEach((d, i) => {
    const px = left + i * step
    doc.circle(px, y(d.v), 2.2).fill(LINE)
    doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(d.label, px - 20, top + H + 3, { width: 40, align: 'center', lineBreak: false })
  })
  doc.y = top + H + 18
}
