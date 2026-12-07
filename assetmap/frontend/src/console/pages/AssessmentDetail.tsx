import type { ReactNode } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { api } from '../api'
import { CopyButton, EmptyState, PageHeader, QueryView, Section, StatusPill, formatDateTime, shortId, useConsoleQuery } from '../ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

type Obj = Record<string, unknown>
interface Detail {
  id: string; kind: 'assessment' | 'estate_report'; customerId: string; consentId: string; status: string
  createdAt: string; completedAt: string | null; failureCode: string | null
  humanReview: { required: boolean; disputed: boolean }
  result: Obj | null
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown) => (typeof v === 'string' ? v : null)
/** "averageMonthlyIncome" -> "Average monthly income"; FOIR and EMI stay acronyms. */
const human = (s: string) => {
  const t = s.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return (t.charAt(0).toUpperCase() + t.slice(1)).replace(/\bfoir\b/gi, 'FOIR').replace(/\bemi\b/gi, 'EMI')
}
// Pack amounts are rupees (not paise)
const inr = (n: unknown) => (typeof n === 'number' ? n.toLocaleString('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }) : '—')

function scalar(k: string, v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') {
    // Pack ratios are fractions (FOIR 0.16 = 16%); coverage is a multiple of the amount requested
    if (/^coverage/i.test(k)) return `${v.toFixed(2)}×`
    if (/foir|variability|utilisation|ratio/i.test(k)) return `${(v * 100).toFixed(1)}%`
    if (/months|history|count|holdings|leads/i.test(k)) return v.toLocaleString('en-IN')
    if (/amount|income|obligation|assets|liabilit|estate|value|lendable|emi|overdue/i.test(k)) return inr(v)
    return v.toLocaleString('en-IN')
  }
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  return String(v)
}

function Facts({ data }: { data: Obj }) {
  const entries = Object.entries(data).filter(([, v]) => !isObj(v) && !Array.isArray(v))
  if (!entries.length) return null
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      {entries.map(([k, v]) => (
        <div key={k}>
          <dt className="text-xs text-muted-foreground">{human(k)}</dt>
          <dd className="text-sm font-medium text-foreground">{scalar(k, v)}</dd>
        </div>
      ))}
    </dl>
  )
}

function Chips({ items }: { items: string[] }) {
  if (!items.length) return <span className="text-sm text-muted-foreground">None</span>
  return <div className="flex flex-wrap gap-1.5">{items.map(i => <code key={i} className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{i}</code>)}</div>
}

function JsonView({ title, value }: { title: string; value: unknown }) {
  return (
    <details className="rounded-lg border border-border bg-card">
      <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">{title}</summary>
      <pre className="max-h-96 overflow-auto border-t border-border p-4 text-xs text-foreground">{JSON.stringify(value, null, 2)}</pre>
    </details>
  )
}

function Tile({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="rounded-lg border border-border bg-background p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold text-foreground">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function Narrative({ r }: { r: Obj }) {
  const n = isObj(r.narrative) ? r.narrative : null
  const text = n ? str(n.text) : null
  if (!text) return null
  return (
    <Section title="Summary" description={n && n.source ? `Written by ${n.source === 'llm' ? 'an AI model from pseudonymised facts' : 'a fixed template'}. The figures below are the source of truth.` : undefined}>
      <p className="whitespace-pre-line text-sm leading-relaxed text-foreground">{text}</p>
    </Section>
  )
}

function Lending({ r }: { r: Obj }) {
  const model = isObj(r.model) ? r.model : null
  const components = arr(r.components).filter(isObj)
  const reasons = arr(r.reasons).map(String)
  const dq = isObj(r.dataQuality) ? r.dataQuality : null
  const collateral = isObj(r.collateral) ? r.collateral : null
  const scoreBand = str(r.scoreBand)
  return (
    <div className="space-y-4">
      <Section title="Result">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Tile label="Score band" value={scoreBand ? human(scoreBand) : '—'} />
          <Tile label="Score" value={typeof r.score === 'number' ? `${r.score} / 100` : 'Not scored'} />
          <Tile label="Data completeness" value={dq ? human(String(dq.completeness ?? '—')) : '—'} />
          <Tile label="Model" value={model ? `${model.id}` : '—'} hint={model ? `version ${model.version}` : undefined} />
        </div>
      </Section>
      <Narrative r={r} />
      <Section title="Reasons">
        {reasons.length ? <ul className="list-disc space-y-1.5 pl-5 text-sm text-foreground">{reasons.map((t, i) => <li key={i}>{t}</li>)}</ul> : <p className="text-sm text-muted-foreground">No reasons were recorded.</p>}
        <div className="mt-3"><p className="mb-1.5 text-xs text-muted-foreground">Reason codes</p><Chips items={arr(r.reasonCodes).map(String)} /></div>
      </Section>
      {components.length > 0 && (
        <Section title="Score components">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader><TableRow><TableHead>Component</TableHead><TableHead className="text-right">Points</TableHead><TableHead>Assessed</TableHead><TableHead>Codes</TableHead></TableRow></TableHeader>
              <TableBody>
                {components.map((c, i) => (
                  <TableRow key={i}>
                    <TableCell className="capitalize">{human(String(c.name))}</TableCell>
                    <TableCell className="text-right">{c.assessed ? `${c.points} / ${c.maxPoints}` : `n/a (max ${c.maxPoints})`}</TableCell>
                    <TableCell>{c.assessed ? 'Yes' : 'No data'}</TableCell>
                    <TableCell><Chips items={arr(c.reasonCodes).map(String)} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Section>
      )}
      {isObj(r.metrics) && <Section title="Key figures"><Facts data={r.metrics} /></Section>}
      {collateral && <Section title="Collateral"><Facts data={collateral} /></Section>}
      {dq && arr(dq.flags).length > 0 && <Section title="Data quality flags"><Chips items={arr(dq.flags).map(String)} /></Section>}
    </div>
  )
}

function Estate({ r }: { r: Obj }) {
  const s = isObj(r.summary) ? r.summary : null
  const leads = arr(r.probableUnclaimed).filter(isObj)
  return (
    <div className="space-y-4">
      {s && (
        <Section title="Estate summary">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Tile label="Assets" value={inr(s.assets)} hint={`${s.holdings ?? 0} holdings`} />
            <Tile label="Liabilities" value={inr(s.liabilities)} />
            <Tile label="Net estate" value={inr(s.netEstate)} />
            <Tile label="Without a registered nominee" value={String(s.withoutRegisteredNominee ?? 0)} hint={`about ${inr(s.valueWithoutRegisteredNominee)}`} />
          </div>
        </Section>
      )}
      <Narrative r={r} />
      {leads.length > 0 && (
        <Section title="Possible unclaimed assets" description="Each is a lead to verify, not proof.">
          <ul className="space-y-2 text-sm text-foreground">
            {leads.map((l, i) => <li key={i} className="rounded-lg border border-border bg-background p-3">{str(l.explanation) ?? JSON.stringify(l)}</li>)}
          </ul>
        </Section>
      )}
      {(['inventory', 'liabilities', 'nomineeGaps'] as const).map(k => {
        const rows = arr(r[k]).filter(isObj)
        return rows.length ? <JsonView key={k} title={`${human(k)} (${rows.length})`} value={rows} /> : null
      })}
    </div>
  )
}

export default function AssessmentDetail() {
  const { id = '' } = useParams()
  const [params] = useSearchParams()
  const kind = params.get('kind') === 'estate_report' ? 'estate_report' : 'assessment'
  const q = useConsoleQuery(() => api.get<Detail>(`/assessments/${id}`, { kind }), [id, kind])
  const back = kind === 'estate_report' ? '/console/assessments?kind=estate_report' : '/console/assessments'
  return (
    <div>
      <Link to={back} className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /> Assessments</Link>
      <QueryView q={q}>
        {d => {
          const r = d.result
          const disclaimers = r ? [str(r.disclaimer), ...arr(r.disclaimers).map(String)].filter((x): x is string => !!x) : []
          return (
            <>
              <PageHeader
                title={d.kind === 'assessment' ? 'Lending assessment' : 'Estate report'}
                description={<span className="inline-flex flex-wrap items-center gap-2"><StatusPill status={d.status} />
                  {d.humanReview.disputed ? <StatusPill status="disputed" tone="red" /> : d.humanReview.required ? <StatusPill status="human review required" tone="amber" /> : null}
                  <span className="font-mono text-xs">{shortId(d.id)}</span></span>}
                actions={<CopyButton value={d.id} label="Copy ID" />}
              />
              <Section className="mb-4">
                <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                  <div><dt className="text-xs text-muted-foreground">Customer</dt><dd><Link className="font-mono text-xs text-primary hover:underline" to={`/console/customers/${d.customerId}`}>{shortId(d.customerId)}</Link></dd></div>
                  <div><dt className="text-xs text-muted-foreground">Consent</dt><dd><Link className="font-mono text-xs text-primary hover:underline" to={`/console/consents?customerId=${d.customerId}`}>{shortId(d.consentId)}</Link></dd></div>
                  <div><dt className="text-xs text-muted-foreground">Requested</dt><dd>{formatDateTime(d.createdAt)}</dd></div>
                  <div><dt className="text-xs text-muted-foreground">Completed</dt><dd>{formatDateTime(d.completedAt)}</dd></div>
                  {typeof r?.asOf === 'string' && <div><dt className="text-xs text-muted-foreground">Data as of</dt><dd>{r.asOf}</dd></div>}
                </dl>
                {d.humanReview.required && !d.humanReview.disputed && <p className="mt-3 text-xs text-muted-foreground">This result is flagged for human review before anyone relies on it.</p>}
                {d.humanReview.disputed && <p className="mt-3 text-xs text-muted-foreground">This result has been disputed and is flagged for human review.</p>}
                {isObj(r?.humanReview) && arr(r.humanReview.reasons).length > 0 && <div className="mt-3"><p className="mb-1.5 text-xs text-muted-foreground">Review reasons</p><Chips items={arr(r.humanReview.reasons).map(String)} /></div>}
              </Section>

              {!r ? (
                <EmptyState
                  title={d.status === 'completed' ? 'No result available' : `No result: ${human(d.status)}`}
                  description={
                    d.status === 'queued' || d.status === 'running' ? 'This is still being computed. Reload in a moment.'
                      : d.status === 'withdrawn' ? 'The consent it was computed under has ended, so the result was withdrawn.'
                        : d.status === 'failed' || d.status === 'cancelled' ? `It did not complete${d.failureCode ? ` (${d.failureCode})` : ''}. Request a new one through the API.` : undefined
                  }
                />
              ) : (
                <>
                  {d.kind === 'assessment' ? <Lending r={r} /> : <Estate r={r} />}
                  {disclaimers.length > 0 && (
                    <div className="mt-4 space-y-1 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
                      {disclaimers.map((t, i) => <p key={i}>{t}</p>)}
                    </div>
                  )}
                  <div className="mt-4"><JsonView title="Full result (JSON)" value={r} /></div>
                </>
              )}
              <p className="mt-4 text-xs text-muted-foreground">Opening a result is recorded in the audit log (who viewed it, for which customer and consent).</p>
            </>
          )
        }}
      </QueryView>
    </div>
  )
}
