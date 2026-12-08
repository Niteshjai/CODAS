import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
import { api, consoleRequest, errorMessage } from '../api'
import { useCan } from '../store'
import {
  EmptyState, ErrorState, PageHeader, QueryView, Section, StatusPill, formatDate, formatDateTime, formatNumber, formatPaise, shortId, useAction, useConsoleQuery,
} from '../ui'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  DecisionSupportNotice, OUTCOME_LABEL, OVERRIDE_KIND_LABEL, OutcomePill, SEVERITY_TONE,
  type ConsoleRow, type DetailSignal, type PageGeometry, type ReviewOutcome, type StatementDetailData, type TaxonomyCategory,
} from './statementShared'

const pct = (v: number | null | undefined) => (typeof v === 'number' ? `${Math.round(v * 100)}%` : '—')

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="rounded-lg border border-border bg-background px-3 py-2"><div className="text-xs text-muted-foreground">{label}</div><div className="text-sm font-medium">{value}</div></div>
}

// ---- signals --------------------------------------------------------------------------------------

function SignalCard({ s, canReview, statementId, onChanged, onShow, active }: {
  s: DetailSignal; canReview: boolean; statementId: string; onChanged: () => void; onShow: (s: DetailSignal) => void; active: boolean
}) {
  const [note, setNote] = useState('')
  const action = useAction()
  const record = (outcome: ReviewOutcome) => action.run(async () => {
    await api.post(`/statements/${statementId}/signals/${s.signalKey}/reviews`, { outcome, ...(note.trim() ? { note: note.trim() } : {}) })
    setNote(''); onChanged()
  }, `Recorded: ${OUTCOME_LABEL[outcome]}`)
  return (
    <div className={`rounded-lg border p-3 ${active ? 'border-primary' : 'border-border'} bg-background`}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill status={s.severity} tone={SEVERITY_TONE[s.severity] ?? 'grey'} />
        <span className="font-mono text-xs">{s.detector} / {s.signalCode}</span>
        {s.review ? <OutcomePill outcome={s.review.outcome} /> : <StatusPill status="not yet reviewed" tone="grey" />}
      </div>
      <p className="mt-2 text-sm">{s.explanation}</p>
      {s.possibleBenignCauses.length > 0 && (
        <div className="mt-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Possible innocent explanations</span>
          <ul className="ml-4 list-disc">{s.possibleBenignCauses.map(c => <li key={c}>{c}</li>)}</ul>
        </div>
      )}
      <details className="mt-2 text-xs">
        <summary className="cursor-pointer text-muted-foreground">Evidence</summary>
        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-[11px]">{JSON.stringify(s.evidence, null, 2)}</pre>
      </details>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        {(s.rows.length > 0 || s.pages.length > 0) && <Button size="sm" variant="outline" onClick={() => onShow(s)}>Show on the page{s.rows.length ? ` (${s.rows.length} rows)` : ''}</Button>}
      </div>
      {canReview && (
        <div className="mt-3 space-y-2 border-t border-border pt-3">
          <Label htmlFor={`note-${s.signalKey}`} className="text-xs">Note (optional, stored encrypted, visible to reviewers only)</Label>
          <Textarea id={`note-${s.signalKey}`} value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={2} />
          <div className="flex flex-wrap gap-2">
            {(['reviewed_benign', 'reviewed_concern', 'escalated'] as ReviewOutcome[]).map(o => (
              <Button key={o} size="sm" variant="outline" disabled={action.pending} onClick={() => record(o)}>{OUTCOME_LABEL[o]}</Button>
            ))}
          </div>
        </div>
      )}
      {s.history.length > 0 && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted-foreground">Review history ({s.history.length})</summary>
          <ul className="mt-1 space-y-1">
            {s.history.map((h, i) => (
              <li key={i} className="rounded bg-muted px-2 py-1"><span className="font-medium">{h.label}</span> by {shortId(h.memberId)}, {formatDateTime(h.at)}{h.note ? `: ${h.note}` : ''}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

// ---- override dialog ------------------------------------------------------------------------------

function OverrideDialog({ row, statementId, onClose, onApplied }: { row: ConsoleRow | null; statementId: string; onClose: () => void; onApplied: () => void }) {
  const cats = useConsoleQuery(() => api.get<TaxonomyCategory[]>('/statements/categories'), [])
  const [kind, setKind] = useState('reclassify')
  const [category, setCategory] = useState('')
  const [sub, setSub] = useState('')
  const [note, setNote] = useState('')
  const action = useAction()
  useEffect(() => { if (row) { setKind('reclassify'); setCategory(''); setSub(''); setNote('') } }, [row])
  const list = cats.data ?? []
  const chosen = list.find(c => c.id === category)
  const needsCategory = kind === 'reclassify' || kind === 'confirm_income'
  const options = kind === 'confirm_income' ? list.filter(c => c.group === 'revenue') : list
  const submit = async (k: string) => {
    if (!row) return
    const ok = await action.run(async () => {
      await api.post(`/statements/${statementId}/overrides`, {
        transactionId: row.id, kind: k,
        ...(k === 'reclassify' || k === 'confirm_income' ? { category, ...(sub ? { subcategory: sub } : {}) } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      })
    }, 'Saved. The analysis was recalculated.')
    if (ok) { onClose(); onApplied() }
  }
  return (
    <Dialog open={!!row} onOpenChange={o => { if (!o) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Change how this row is counted</DialogTitle>
          <DialogDescription>
            {row ? `Row ${row.rowNo} on page ${row.pageNo}, ${formatDate(row.date)}. ` : ''}Your change is recorded with your name, the analysis is recalculated with the same method, and the original classification is kept.
          </DialogDescription>
        </DialogHeader>
        {cats.error ? <ErrorState error={cats.error} onRetry={cats.reload} /> : (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ov-kind">Change</Label>
              <select id="ov-kind" value={kind} onChange={e => { setKind(e.target.value); setCategory(''); setSub('') }} className="h-9 w-full rounded-md border border-border bg-background px-2 text-sm">
                <option value="reclassify">Reclassify to another category</option>
                <option value="non_income">Mark as not income</option>
                <option value="confirm_income">Confirm as income</option>
                <option value="own_transfer">Mark as a transfer between own accounts</option>
              </select>
            </div>
            {needsCategory && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="ov-cat">Category</Label>
                  <select id="ov-cat" value={category} onChange={e => { setCategory(e.target.value); setSub('') }} className="h-9 w-full rounded-md border border-border bg-background px-2 text-sm">
                    <option value="">Choose a category</option>
                    {options.map(c => <option key={c.id} value={c.id}>{c.label} ({c.group})</option>)}
                  </select>
                </div>
                {chosen && chosen.subcategories.length > 0 && (
                  <div className="space-y-1.5">
                    <Label htmlFor="ov-sub">Subcategory (optional)</Label>
                    <select id="ov-sub" value={sub} onChange={e => setSub(e.target.value)} className="h-9 w-full rounded-md border border-border bg-background px-2 text-sm">
                      <option value="">None</option>
                      {chosen.subcategories.map(x => <option key={x} value={x}>{x}</option>)}
                    </select>
                  </div>
                )}
              </>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="ov-note">Note (optional, stored encrypted)</Label>
              <Textarea id="ov-note" value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={2} />
            </div>
          </div>
        )}
        <DialogFooter className="gap-2">
          {row?.override && <Button variant="outline" disabled={action.pending} onClick={() => submit('revert')}><Undo2 /> Revert my earlier change</Button>}
          <Button variant="outline" onClick={onClose} disabled={action.pending}>Cancel</Button>
          <Button disabled={action.pending || (needsCategory && !category)} onClick={() => submit(kind)}>{action.pending ? 'Saving…' : 'Apply and recalculate'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---- source page and rows -------------------------------------------------------------------------

/** The rendered page, fetched through the session (an <img src> could not send the environment header) and shown with the highlighted rows. */
function PageImage({ statementId, page, highlights }: { statementId: string; page: PageGeometry; highlights: ConsoleRow[] }) {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let live = true
    let obj: string | null = null
    setUrl(null); setError(null)
    if (!page.hasImage) return
    consoleRequest<Response>('GET', `/statements/${statementId}/pages/${page.pageNo}/image`, { rawResponse: true })
      .then(r => r.blob())
      .then(b => { if (!live) return; obj = URL.createObjectURL(b); setUrl(obj) }, e => { if (live) setError(e) })
    return () => { live = false; if (obj) URL.revokeObjectURL(obj) }
  }, [statementId, page.pageNo, page.hasImage])
  if (!page.hasImage) return <EmptyState title="No page image" description="This statement has no stored image for this page (statements uploaded before page images were kept show the parsed table only)." />
  if (error) return <ErrorState error={error} />
  if (!url) return <div className="h-64 animate-pulse rounded-lg bg-muted" aria-busy="true" aria-label="Loading page" />
  return (
    <div className="relative w-full overflow-hidden rounded-lg border border-border bg-white">
      <img src={url} alt={`Statement page ${page.pageNo}`} className="block h-auto w-full" />
      {highlights.filter(h => h.yTop !== null && h.yBottom !== null).map(h => (
        <div
          key={h.id} aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 border-y-2 border-amber-500 bg-amber-400/25"
          style={{ top: `${(h.yTop! / page.height) * 100}%`, height: `${((h.yBottom! - h.yTop!) / page.height) * 100}%` }}
        />
      ))}
    </div>
  )
}

function SourceView({ detail, canReview, focus, onChanged }: {
  detail: StatementDetailData; canReview: boolean; focus: { rows: Set<string>; page: number | null; nonce: number } | null; onChanged: () => void
}) {
  const id = detail.statement.statementId
  const pages = detail.pages
  const [pageNo, setPageNo] = useState<number | null>(pages[0]?.pageNo ?? null)
  const [reload, setReload] = useState(0)
  const [rows, setRows] = useState<ConsoleRow[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [rawOk, setRawOk] = useState(false)
  const [editing, setEditing] = useState<ConsoleRow | null>(null)
  const [selected, setSelected] = useState<string | null>(null)

  useEffect(() => { if (focus?.page) setPageNo(focus.page) }, [focus])
  useEffect(() => {
    let live = true
    setRows(null); setError(null)
    api.get<{ items: ConsoleRow[]; rawNarrationAllowed: boolean }>(`/statements/${id}/rows`, { pageNo: pageNo ?? undefined }).then(
      r => { if (live) { setRows(r.items); setRawOk(r.rawNarrationAllowed) } }, e => { if (live) setError(e) })
    return () => { live = false }
  }, [id, pageNo, reload])

  const highlights = useMemo(() => (rows ?? []).filter(r => r.id === selected || focus?.rows.has(r.id)), [rows, selected, focus])
  const page = pages.find(p => p.pageNo === pageNo) ?? null
  const hasPositions = !!rows?.some(r => r.yTop !== null)

  return (
    <div>
      {pages.length > 1 && (
        <div className="mb-3 flex flex-wrap items-center gap-1" role="group" aria-label="Page">
          {pages.map(p => <Button key={p.pageNo} size="sm" variant={p.pageNo === pageNo ? 'default' : 'outline'} onClick={() => setPageNo(p.pageNo)} aria-pressed={p.pageNo === pageNo}>Page {p.pageNo}</Button>)}
        </div>
      )}
      {page && !hasPositions && rows && rows.length > 0 && <p className="mb-2 text-xs text-muted-foreground">Row positions were not recorded for this statement, so the page is shown without a highlighted row.</p>}
      <div className={`grid gap-4 ${page ? 'xl:grid-cols-2' : ''}`}>
        <div className="min-w-0">
          {error ? <ErrorState error={error} onRetry={() => setReload(n => n + 1)} />
            : !rows ? <div className="h-40 animate-pulse rounded-lg bg-muted" aria-busy="true" aria-label="Loading rows" />
              : rows.length === 0 ? <EmptyState title="No rows" />
                : (
                  <div className="overflow-x-auto rounded-xl border border-border bg-card">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>#</TableHead><TableHead>Date</TableHead><TableHead>{rawOk ? 'Narration' : 'Merchant'}</TableHead>
                          <TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead><TableHead>Category</TableHead>{canReview && <TableHead />}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {rows.map(r => {
                          const hi = r.id === selected || (focus?.rows.has(r.id) ?? false)
                          return (
                            <TableRow key={r.id} data-state={hi ? 'selected' : undefined} className={hi ? 'bg-amber-400/15' : undefined} onClick={() => setSelected(r.id === selected ? null : r.id)}>
                              <TableCell className="text-xs text-muted-foreground">{r.pageNo}.{r.rowNo}</TableCell>
                              <TableCell className="whitespace-nowrap text-xs">{formatDate(r.date)}</TableCell>
                              <TableCell className="max-w-[16rem] truncate text-xs">{rawOk ? r.narration : r.merchant ?? '—'}</TableCell>
                              <TableCell className="whitespace-nowrap text-right text-xs">{r.debitPaise ? formatPaise(r.debitPaise) : ''}</TableCell>
                              <TableCell className="whitespace-nowrap text-right text-xs">{r.creditPaise ? formatPaise(r.creditPaise) : ''}</TableCell>
                              <TableCell className="text-xs">
                                {r.category ?? 'Unclassified'}{r.subcategory ? ` / ${r.subcategory}` : ''}
                                {r.override && <div className="text-amber-700 dark:text-amber-300">{OVERRIDE_KIND_LABEL[r.override.kind] ?? r.override.kind} by a reviewer</div>}
                                {!r.override && r.needsReview && <div className="text-muted-foreground">needs review</div>}
                              </TableCell>
                              {canReview && <TableCell><Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); setEditing(r) }}>Change</Button></TableCell>}
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
        </div>
        {page && (
          <div className="min-w-0">
            {canReview ? <PageImage statementId={id} page={page} highlights={highlights} /> : <EmptyState title="Page image is for reviewers" description="Your role can read the parsed rows; the source page is shown to members who can review." />}
          </div>
        )}
      </div>
      <OverrideDialog row={editing} statementId={id} onClose={() => setEditing(null)} onApplied={() => { setReload(n => n + 1); onChanged() }} />
    </div>
  )
}

// ---- page -----------------------------------------------------------------------------------------

export default function StatementDetail() {
  const { id = '' } = useParams()
  const canReview = useCan('statements:review')
  const q = useConsoleQuery(() => api.get<StatementDetailData>(`/statements/${id}`), [id])
  const [focus, setFocus] = useState<{ rows: Set<string>; page: number | null; nonce: number } | null>(null)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const reload = q.reload
  const refresh = useCallback(() => reload(), [reload])
  const show = (s: DetailSignal) => { setActiveKey(s.signalKey); setFocus({ rows: new Set(s.rows), page: s.pages[0] ?? null, nonce: Date.now() }) }
  useEffect(() => { if (q.error) toast.error(errorMessage(q.error)) }, [q.error])

  return (
    <div>
      <Link to="/console/statements" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /> Statements</Link>
      <QueryView q={q}>
        {d => (
          <>
            <PageHeader
              title={`Statement ${shortId(d.statement.statementId)}`}
              description={<>Customer <span className="font-mono">{shortId(d.statement.customerId)}</span>, {d.statement.bankDetected ?? 'bank not detected'} {d.statement.accountMasked ?? ''}. {d.statement.period.start ? `${formatDate(d.statement.period.start)} to ${formatDate(d.statement.period.end)}.` : ''}</>}
              actions={<StatusPill status={d.statement.status} />}
            />
            <DecisionSupportNotice />
            <div className="grid gap-4">
              <Section title="Reading quality" description="How confidently the file was read. Low quality means the figures below deserve a closer look.">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Stat label="Format" value={`${d.statement.sourceFormat.toUpperCase()} (${d.statement.inputKind.replace(/_/g, ' ')})`} />
                  <Stat label="Pages" value={formatNumber(d.statement.pageCount)} />
                  <Stat label="Parse confidence" value={pct(d.statement.parseConfidence)} />
                  <Stat label="Received" value={formatDateTime(d.statement.receivedAt)} />
                </div>
                {d.statement.failureCode && <p className="mt-2 text-sm text-muted-foreground">Could not be fully read: {d.statement.failureCode.replace(/_/g, ' ').toLowerCase()}.</p>}
              </Section>

              {d.analysis && (
                <Section title="Analysis" description={`Revision ${d.analysis.revision}${d.analysis.overrideCount ? `, includes ${d.analysis.overrideCount} reviewer change${d.analysis.overrideCount === 1 ? '' : 's'}` : ''}. Calculated ${formatDateTime(d.analysis.analysedAt)}.`}>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                    <Stat label="Months covered" value={`${d.analysis.monthsCovered} (${d.analysis.fullMonths} full)`} />
                    <Stat label="Verified income / month" value={formatPaise(d.analysis.verifiedIncomeMonthlyPaise)} />
                    <Stat label="Salary detected" value={d.analysis.salaryDetected ? formatPaise(d.analysis.salaryMonthlyPaise) : 'No'} />
                    <Stat label="Obligations / month" value={formatPaise(d.analysis.obligationsMonthlyPaise)} />
                    <Stat label="FOIR" value={pct(d.analysis.foir)} />
                    <Stat label="Avg month-end balance" value={formatPaise(d.analysis.averageMonthEndBalancePaise)} />
                    <Stat label="Unclassified share" value={pct(d.analysis.unclassifiedShare)} />
                    <Stat label="Needs-review share" value={pct(d.analysis.needsReviewShare)} />
                  </div>
                </Section>
              )}

              {d.integrity && (
                <Section title={`Signals for human review (${d.integrity.signals.length})`} description="Each signal has possible innocent explanations. Record what you found; the outcome is stored as your review, not as a decision about the customer.">
                  {d.integrity.signals.length === 0 ? <p className="text-sm text-muted-foreground">No signals were raised.</p> : (
                    <div className="grid gap-3 lg:grid-cols-2">
                      {d.integrity.signals.map(s => <SignalCard key={s.signalKey} s={s} canReview={canReview} statementId={id} onChanged={refresh} onShow={show} active={activeKey === s.signalKey} />)}
                    </div>
                  )}
                </Section>
              )}

              {d.analysis && (
                <Section title="Rows and source page" description={d.pages.length ? 'Select a row to highlight it on the page. CSV and XLSX files have no page image and show the parsed table only.' : 'Parsed table. CSV and XLSX files have no page image.'}>
                  <SourceView detail={d} canReview={canReview} focus={focus} onChanged={refresh} />
                </Section>
              )}
              <p className="text-xs text-muted-foreground">{d.disclaimer}</p>
            </div>
          </>
        )}
      </QueryView>
    </div>
  )
}
