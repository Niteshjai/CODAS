import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Upload } from 'lucide-react'
import { toast } from 'sonner'
import { api, errorMessage, type Page } from '../api'
import { useCan, useConsoleStore } from '../store'
import {
  EmptyState, EnvBadge, ErrorState, LoadMore, PageHeader, StatusPill, TableSkeleton, formatDate, formatDateTime, formatNumber, shortId, useAction, useCursorList,
} from '../ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { DecisionSupportNotice, SEVERITY_TONE, type ConsoleStatementListItem } from './statementShared'

interface CustomerOption { id: string }

function UploadDialog({ open, onOpenChange, onDone, presetCustomer }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void; presetCustomer: string }) {
  const environment = useConsoleStore(s => s.environment)
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  const formRef = useRef<HTMLFormElement>(null)
  const action = useAction()
  const [customerId, setCustomerId] = useState(presetCustomer)

  useEffect(() => {
    if (!open) return
    api.page<CustomerOption>('/customers').then(p => setCustomers(p.items), (e) => toast.error(errorMessage(e)))
  }, [open])

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    // The password is read from the form only for this request and the field is cleared straight after; it is never kept in React state.
    const data = new FormData(form)
    if (!(data.get('file') instanceof File) || !(data.get('file') as File).size) { toast.error('Choose a statement file first.'); return }
    if (!data.get('password')) data.delete('password')
    if (!data.get('application_date')) data.delete('application_date')
    const cid = customerId.trim()
    const ok = await action.run(async () => {
      try { await api.postForm(`/customers/${encodeURIComponent(cid)}/statements`, data) } finally { form.reset(); data.delete('password') }
    }, 'Statement received. It is being read and analysed.')
    if (ok) { onOpenChange(false); onDone() }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Upload a statement <EnvBadge env={environment} /></DialogTitle>
          <DialogDescription>PDF, CSV or XLSX, for a customer who has given consent for statement analysis. A PDF password is used once to open the file and is never stored.</DialogDescription>
        </DialogHeader>
        <form ref={formRef} onSubmit={submit} className="space-y-4" autoComplete="off">
          <div className="space-y-1.5">
            <Label htmlFor="st-customer">Customer ID</Label>
            <Input id="st-customer" list="st-customers" value={customerId} onChange={e => setCustomerId(e.target.value)} required placeholder="Customer ID" className="font-mono text-xs" />
            <datalist id="st-customers">{customers.map(c => <option key={c.id} value={c.id} />)}</datalist>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="st-file">Statement file</Label>
            <Input id="st-file" name="file" type="file" accept=".pdf,.csv,.xlsx,application/pdf,text/csv" required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="st-pw">PDF password (if the file is protected)</Label>
            <Input id="st-pw" name="password" type="password" autoComplete="new-password" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="st-date">Application date (optional)</Label>
            <Input id="st-date" name="application_date" type="date" />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={action.pending}>Cancel</Button>
            <Button type="submit" disabled={action.pending || !customerId.trim()}>{action.pending ? 'Uploading…' : 'Upload'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const LEVEL_TONE = SEVERITY_TONE

export default function Statements() {
  const canUpload = useCan('statements:upload')
  const [params] = useSearchParams()
  const customerId = params.get('customerId') ?? ''
  const [status, setStatus] = useState('')
  const [open, setOpen] = useState(false)
  const list = useCursorList<ConsoleStatementListItem>(
    (cursor): Promise<Page<ConsoleStatementListItem>> => api.page<ConsoleStatementListItem>('/statements', { cursor, customerId, status }),
    [customerId, status],
  )
  return (
    <div>
      <PageHeader
        title="Bank statements"
        description="Uploaded statements and the signals raised on them. Customers are shown only by their AssetMap ID; account numbers are masked."
        actions={canUpload ? <Button onClick={() => setOpen(true)}><Upload /> Upload statement</Button> : undefined}
      />
      <DecisionSupportNotice />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Label htmlFor="st-status" className="text-xs text-muted-foreground">Status</Label>
        <select id="st-status" value={status} onChange={e => setStatus(e.target.value)} className="h-9 rounded-md border border-border bg-background px-2 text-sm">
          <option value="">All</option>
          {['received', 'processing', 'parsed', 'analysing', 'analysed', 'needs_manual_review', 'failed'].map(s => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
        </select>
      </div>
      {list.loading ? <TableSkeleton cols={6} />
        : list.error ? <ErrorState error={list.error} onRetry={list.reload} />
          : list.items.length === 0 ? <EmptyState title="No statements" description="Statements appear after an upload here or through POST /v1/customers/{id}/statements, for customers who have consented." />
            : (
              <div className="overflow-x-auto rounded-xl border border-border bg-card">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Statement</TableHead><TableHead>Customer</TableHead><TableHead>Bank / account</TableHead><TableHead>Period</TableHead>
                      <TableHead>Status</TableHead><TableHead>Signals</TableHead><TableHead className="text-right">To review</TableHead><TableHead>Received</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {list.items.map(s => (
                      <TableRow key={s.statementId}>
                        <TableCell><Link className="font-mono text-xs text-primary hover:underline" to={`/console/statements/${s.statementId}`}>{shortId(s.statementId)}</Link></TableCell>
                        <TableCell className="font-mono text-xs">{shortId(s.customerId)}</TableCell>
                        <TableCell className="text-xs">{s.bankDetected ?? '—'} {s.accountMasked ? <span className="font-mono text-muted-foreground">{s.accountMasked}</span> : null}</TableCell>
                        <TableCell className="whitespace-nowrap text-xs">{s.period.start ? `${formatDate(s.period.start)} to ${formatDate(s.period.end)}` : '—'}</TableCell>
                        <TableCell><StatusPill status={s.status} /></TableCell>
                        <TableCell>{s.signalCount === null ? '—' : <span className="inline-flex items-center gap-1.5">{formatNumber(s.signalCount)}{s.integrityLevel && <StatusPill status={s.integrityLevel} tone={LEVEL_TONE[s.integrityLevel] ?? 'grey'} />}</span>}</TableCell>
                        <TableCell className="text-right">{formatNumber(s.unreviewedSignals)}</TableCell>
                        <TableCell className="whitespace-nowrap text-xs">{formatDateTime(s.receivedAt)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
      <LoadMore list={list} />
      {canUpload && <UploadDialog open={open} onOpenChange={setOpen} onDone={list.reload} presetCustomer={customerId} />}
    </div>
  )
}
