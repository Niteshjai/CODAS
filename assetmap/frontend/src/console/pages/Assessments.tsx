import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { EmptyState, ErrorState, LoadMore, PageHeader, StatusPill, TableSkeleton, formatDateTime, shortId, useCursorList } from '../ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface Row {
  id: string; kind: 'assessment' | 'estate_report'; customerId: string; status: string; scoreBand: string | null; model: string | null
  humanReviewRequired: boolean; disputed: boolean; failureCode: string | null; createdAt: string | null; completedAt: string | null
}
const selectCls = 'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled', 'withdrawn']

export default function Assessments() {
  const [params, setParams] = useSearchParams()
  const kind = params.get('kind') === 'estate_report' ? 'estate_report' : 'assessment'
  const status = params.get('status') ?? ''
  const customerId = params.get('customerId') ?? ''
  const needsReview = params.get('needsReview') ?? ''
  const validCustomer = customerId === '' || UUID.test(customerId)
  const setParam = (k: string, v: string) => setParams(p => { const n = new URLSearchParams(p); if (v) n.set(k, v); else n.delete(k); return n }, { replace: true })
  const filtered = !!(status || customerId || needsReview)
  const clear = () => setParams(kind === 'assessment' ? {} : { kind }, { replace: true })

  const list = useCursorList<Row>(
    cursor => validCustomer
      ? api.page<Row>('/assessments', { kind, status, customerId, needsReview: needsReview || undefined, cursor })
      : Promise.resolve({ items: [], nextCursor: null }),
    [kind, status, customerId, needsReview],
  )

  return (
    <div>
      <PageHeader title="Assessments" description="Lending assessments and estate reports. Both are decision support: your institution makes the decision." />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="as-kind">Type</Label>
          <select id="as-kind" className={selectCls} value={kind} onChange={e => setParam('kind', e.target.value === 'assessment' ? '' : e.target.value)}>
            <option value="assessment">Lending assessments</option><option value="estate_report">Estate reports</option>
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="as-status">Status</Label>
          <select id="as-status" className={selectCls} value={status} onChange={e => setParam('status', e.target.value)}>
            <option value="">All</option>{STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="as-review">Human review</Label>
          <select id="as-review" className={selectCls} value={needsReview} onChange={e => setParam('needsReview', e.target.value)}>
            <option value="">Any</option><option value="true">Needs review</option><option value="false">No review needed</option>
          </select>
        </div>
        <div className="grid w-full gap-1.5 sm:w-auto">
          <Label htmlFor="as-customer">Customer ID</Label>
          <Input id="as-customer" className="w-full font-mono sm:w-80" placeholder="Customer UUID" value={customerId} onChange={e => setParam('customerId', e.target.value.trim())} aria-invalid={!validCustomer} />
        </div>
        {filtered && <Button variant="ghost" size="sm" onClick={clear}>Clear filters</Button>}
      </div>
      {!validCustomer && <p className="mb-3 text-sm text-destructive">Customer ID must be a full UUID.</p>}

      {list.loading ? <TableSkeleton cols={6} />
        : list.error ? <ErrorState error={list.error} onRetry={list.reload} />
          : list.items.length === 0 ? (
            <EmptyState
              title={filtered ? 'Nothing matches these filters' : kind === 'assessment' ? 'No assessments yet' : 'No estate reports yet'}
              description={filtered ? undefined : 'Request one through the API once a customer has an active consent with the needed purpose.'}
              action={filtered ? <Button variant="outline" size="sm" onClick={clear}>Clear filters</Button> : undefined}
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Result</TableHead><TableHead>Customer</TableHead><TableHead>Status</TableHead>
                    {kind === 'assessment' && <TableHead>Band</TableHead>}<TableHead>Model</TableHead><TableHead>Review</TableHead><TableHead>Requested</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.items.map(r => (
                    <TableRow key={r.id}>
                      <TableCell><Link className="font-mono text-xs text-primary hover:underline" to={`/console/assessments/${r.id}?kind=${r.kind}`}>{shortId(r.id)}</Link></TableCell>
                      <TableCell><Link className="font-mono text-xs text-primary hover:underline" to={`/console/customers/${r.customerId}`}>{shortId(r.customerId)}</Link></TableCell>
                      <TableCell>
                        <StatusPill status={r.status} />
                        {r.failureCode && <div className="mt-1 text-xs text-muted-foreground">{r.failureCode}</div>}
                      </TableCell>
                      {kind === 'assessment' && <TableCell>{r.scoreBand ? r.scoreBand.replace(/_/g, ' ') : '—'}</TableCell>}
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{r.model ?? '—'}</TableCell>
                      <TableCell>{r.disputed ? <StatusPill status="disputed" tone="red" /> : r.humanReviewRequired ? <StatusPill status="needs review" tone="amber" /> : <span className="text-muted-foreground">—</span>}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDateTime(r.createdAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
      <LoadMore list={list} />
    </div>
  )
}
