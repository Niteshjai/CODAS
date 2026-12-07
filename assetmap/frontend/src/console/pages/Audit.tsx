import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Download, ShieldCheck } from 'lucide-react'
import { api, downloadFile } from '../api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { EmptyState, EnvBadge, ErrorState, LoadMore, PageHeader, Section, StatusPill, TableSkeleton, formatDateTime, formatNumber, shortId, useAction, useCursorList } from '../ui'

interface AuditEvent {
  seq: number; occurredAt: string; environment: string | null; actorType: string; actorId: string | null; action: string
  resourceType: string | null; resourceId: string | null; metadata: Record<string, unknown>; hash: string
}
interface Verification { ok: boolean; checked: number; lastSeq: number; brokenAtSeq?: number; reason?: string }

const selectCls = 'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const ACTOR_TYPES = ['member', 'api_key', 'system', 'platform_operator']

/** A YYYY-MM-DD date input value to an ISO instant in local time; `endOfDay` makes `to` inclusive. */
function toIso(date: string, endOfDay = false): string {
  if (!date) return ''
  const d = new Date(`${date}T00:00:00`)
  if (endOfDay) d.setDate(d.getDate() + 1)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString()
}

function meta(m: Record<string, unknown>): string {
  return Object.entries(m).map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`).join(' ')
}

export default function Audit() {
  const [params, setParams] = useSearchParams()
  const actionName = params.get('action') ?? ''
  const actorType = params.get('actorType') ?? ''
  const from = params.get('from') ?? ''
  const to = params.get('to') ?? ''
  const setParam = (k: string, v: string) => setParams(p => { const n = new URLSearchParams(p); if (v) n.set(k, v); else n.delete(k); return n }, { replace: true })
  const filtered = !!(actionName || actorType || from || to)

  const list = useCursorList<AuditEvent>(
    cursor => api.page<AuditEvent>('/audit-events', { action: actionName, actorType, from: toIso(from), to: toIso(to, true), cursor }),
    [actionName, actorType, from, to],
  )

  const verify = useAction()
  const [result, setResult] = useState<Verification | null>(null)
  const [lastN, setLastN] = useState('')
  const runVerify = async () => {
    setResult(null)
    const n = Number(lastN)
    await verify.run(async () => setResult(await api.get<Verification>('/audit-events/verify', { lastN: Number.isInteger(n) && n > 0 ? n : undefined })))
  }

  const exp = useAction()
  const exportEvents = () => exp.run(() => downloadFile('/audit-events/export', { from: toIso(from), to: toIso(to, true) }, 'audit-export.ndjson'), 'Export downloaded.')

  return (
    <div>
      <PageHeader
        title="Audit log"
        description="An append-only, hash-chained record of sensitive actions across both environments, newest first."
        actions={<Button variant="outline" size="sm" disabled={exp.pending} onClick={exportEvents}><Download /> {exp.pending ? 'Preparing…' : 'Export'}</Button>}
      />

      <Section title="Verify the chain" description="Recomputes the hashes to show that no event was changed, removed or reordered." className="mb-6">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="verify-lastn">Newest events to check (optional)</Label>
            <Input id="verify-lastn" type="number" min={1} className="w-48" placeholder="All events" value={lastN} onChange={e => setLastN(e.target.value)} />
          </div>
          <Button size="sm" onClick={runVerify} disabled={verify.pending}><ShieldCheck /> {verify.pending ? 'Verifying…' : 'Verify chain'}</Button>
        </div>
        {result && (
          <div role="status" className={result.ok ? 'mt-4 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm' : 'mt-4 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm'}>
            {result.ok ? (
              <p className="text-foreground"><strong>Chain intact.</strong> {formatNumber(result.checked)} events checked; newest event is number {formatNumber(result.lastSeq)}.</p>
            ) : (
              <div className="text-foreground">
                <p><strong>Chain broken.</strong> {result.reason ?? 'The recorded hashes do not match.'}</p>
                <p className="mt-1 text-xs text-muted-foreground">First problem at event {result.brokenAtSeq !== undefined ? formatNumber(result.brokenAtSeq) : 'unknown'}; {formatNumber(result.checked)} events were fine before it. Contact AssetMap support and keep an export of the log.</p>
              </div>
            )}
          </div>
        )}
      </Section>

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="audit-action">Action</Label>
          <Input id="audit-action" className="w-56" placeholder="e.g. consent.revoked" value={actionName} onChange={e => setParam('action', e.target.value.trim())} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="audit-actor">Actor type</Label>
          <select id="audit-actor" className={selectCls} value={actorType} onChange={e => setParam('actorType', e.target.value)}>
            <option value="">All</option>{ACTOR_TYPES.map(a => <option key={a} value={a}>{a.replace(/_/g, ' ')}</option>)}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="audit-from">From</Label>
          <Input id="audit-from" type="date" className="w-40" value={from} max={to || undefined} onChange={e => setParam('from', e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="audit-to">To (inclusive)</Label>
          <Input id="audit-to" type="date" className="w-40" value={to} min={from || undefined} onChange={e => setParam('to', e.target.value)} />
        </div>
        {filtered && <Button variant="ghost" size="sm" onClick={() => setParams({}, { replace: true })}>Clear filters</Button>}
      </div>
      <p className="mb-3 text-xs text-muted-foreground">The export uses the From and To dates above.</p>

      {list.loading ? <TableSkeleton cols={5} />
        : list.error ? <ErrorState error={list.error} onRetry={list.reload} />
          : list.items.length === 0 ? (
            <EmptyState
              title={filtered ? 'No events match these filters' : 'No audit events yet'}
              description={filtered ? 'Try a wider date range or clear the filters.' : 'Events are recorded as your team and systems use AssetMap.'}
              action={filtered ? <Button variant="outline" size="sm" onClick={() => setParams({}, { replace: true })}>Clear filters</Button> : undefined}
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow><TableHead>#</TableHead><TableHead>Time</TableHead><TableHead>Action</TableHead><TableHead>Actor</TableHead><TableHead>Details</TableHead></TableRow>
                </TableHeader>
                <TableBody>
                  {list.items.map(e => (
                    <TableRow key={e.seq}>
                      <TableCell className="text-xs text-muted-foreground">{e.seq}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDateTime(e.occurredAt)}</TableCell>
                      <TableCell>
                        <span className="font-mono text-xs">{e.action}</span>
                        {e.environment && <span className="ml-2 align-middle"><EnvBadge env={e.environment} /></span>}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <StatusPill status={e.actorType} tone="grey" />{' '}
                        <span className="font-mono text-xs text-muted-foreground" title={e.actorId ?? undefined}>{shortId(e.actorId)}</span>
                      </TableCell>
                      <TableCell className="max-w-[28rem] break-all text-xs text-muted-foreground">
                        {e.resourceType && <span className="text-foreground">{e.resourceType} {shortId(e.resourceId)} </span>}
                        {meta(e.metadata)}
                      </TableCell>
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
