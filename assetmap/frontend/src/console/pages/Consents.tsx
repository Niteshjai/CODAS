import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, type Page } from '../api'
import { useCan } from '../store'
import {
  ConfirmDialog, EmptyState, ErrorState, LoadMore, PageHeader, StatusPill, TableSkeleton, formatDate, formatDateTime,
  shortId, useAction, useCursorList,
} from '../ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface Consent {
  id: string; customerId: string; purpose: string; dataScopes: string[]; status: 'active' | 'expired' | 'revoked'
  grantedAt: string; expiresAt: string; collectedBy: string; recordedAt: string; revokedAt: string | null; revocationReason: string | null
}

const REASONS: { value: string; label: string }[] = [
  { value: 'customer_request', label: 'The customer asked for it' },
  { value: 'institution_request', label: 'Our institution decided to' },
  { value: 'artifact_revoked', label: 'The consent artifact was revoked' },
  { value: 'other', label: 'Other' },
]
const selectCls = 'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default function Consents() {
  const [params, setParams] = useSearchParams()
  const status = params.get('status') ?? ''
  const customerId = params.get('customerId') ?? ''
  const canManage = useCan('consents:manage')
  const validCustomer = customerId === '' || UUID.test(customerId)
  const setParam = (k: string, v: string) => setParams(p => { const n = new URLSearchParams(p); if (v) n.set(k, v); else n.delete(k); return n }, { replace: true })

  const list = useCursorList<Consent>(
    (cursor): Promise<Page<Consent>> => validCustomer
      ? api.page<Consent>('/consents', { status, customerId, cursor })
      : Promise.resolve({ items: [], nextCursor: null }),
    [status, customerId],
  )
  const [target, setTarget] = useState<Consent | null>(null)
  const [reason, setReason] = useState('institution_request')
  const action = useAction()

  const revoke = async () => {
    if (!target) return
    const ok = await action.run(
      () => api.post(`/consents/${target.id}/revoke`, { reason }),
      'Consent revoked. Deletion of its data has been queued.',
    )
    if (ok) { setTarget(null); list.reload() }
  }

  return (
    <div>
      <PageHeader title="Consents" description="Every consent recorded for your customers in this environment, newest first." />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="consent-status">Status</Label>
          <select id="consent-status" className={selectCls} value={status} onChange={e => setParam('status', e.target.value)}>
            <option value="">All</option><option value="active">Active</option><option value="expired">Expired</option><option value="revoked">Revoked</option>
          </select>
        </div>
        <div className="grid w-full gap-1.5 sm:w-auto">
          <Label htmlFor="consent-customer">Customer ID</Label>
          <Input id="consent-customer" className="w-full font-mono sm:w-80" placeholder="Customer UUID" value={customerId} onChange={e => setParam('customerId', e.target.value.trim())} aria-invalid={!validCustomer} />
        </div>
        {(status || customerId) && <Button variant="ghost" size="sm" onClick={() => setParams({}, { replace: true })}>Clear filters</Button>}
      </div>
      {!validCustomer && <p className="mb-3 text-sm text-destructive">Customer ID must be a full UUID.</p>}

      {list.loading ? <TableSkeleton cols={6} />
        : list.error ? <ErrorState error={list.error} onRetry={list.reload} />
          : list.items.length === 0 ? (
            <EmptyState
              title="No consents found"
              description={status || customerId ? 'Nothing matches these filters.' : 'Consents appear here once your systems record them through the API or the sandbox data is seeded.'}
              action={(status || customerId) ? <Button variant="outline" size="sm" onClick={() => setParams({}, { replace: true })}>Clear filters</Button> : undefined}
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Status</TableHead><TableHead>Customer</TableHead><TableHead>Purpose</TableHead><TableHead>Scopes</TableHead>
                    <TableHead>Granted</TableHead><TableHead>Expires</TableHead>{canManage && <TableHead className="text-right">Actions</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.items.map(c => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <StatusPill status={c.status} />
                        {c.revokedAt && <div className="mt-1 text-xs text-muted-foreground">{formatDateTime(c.revokedAt)}{c.revocationReason ? ` · ${c.revocationReason.replace(/_/g, ' ')}` : ''}</div>}
                      </TableCell>
                      <TableCell><Link className="font-mono text-xs text-primary hover:underline" to={`/console/customers/${c.customerId}`}>{shortId(c.customerId)}</Link></TableCell>
                      <TableCell className="whitespace-nowrap">{c.purpose.replace(/_/g, ' ')}</TableCell>
                      <TableCell className="max-w-64 text-xs text-muted-foreground">{c.dataScopes.join(', ')}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDate(c.grantedAt)}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDate(c.expiresAt)}</TableCell>
                      {canManage && (
                        <TableCell className="text-right">
                          {c.status !== 'revoked' && (
                            <Button variant="outline" size="sm" onClick={() => { setReason('institution_request'); setTarget(c) }}>Revoke</Button>
                          )}
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
      <LoadMore list={list} />

      <ConfirmDialog
        open={!!target} onOpenChange={o => { if (!o) setTarget(null) }}
        title="Revoke this consent?" destructive confirmLabel="Revoke consent" pending={action.pending} onConfirm={revoke}
        description="Access under this consent stops immediately. Revoking also triggers deletion of the data held under this consent, following your retention policy, and withdraws results computed from it. This cannot be undone."
      >
        <div className="grid gap-1.5">
          <Label htmlFor="revoke-reason">Reason</Label>
          <select id="revoke-reason" className={selectCls} value={reason} onChange={e => setReason(e.target.value)}>
            {REASONS.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
        </div>
      </ConfirmDialog>
    </div>
  )
}
