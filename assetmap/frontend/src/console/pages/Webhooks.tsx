import { useState } from 'react'
import { Pencil, Plus, RotateCw, Send, Trash2, Webhook as WebhookIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api } from '../api'
import { useConsoleStore } from '../store'
import {
  ConfirmDialog, EmptyState, EnvBadge, ErrorState, LoadMore, PageHeader, QueryView, SecretReveal, StatusPill, TableSkeleton,
  formatDateTime, shortId, useAction, useConsoleQuery, useCursorList,
} from '../ui'

interface Endpoint {
  id: string; url: string; description: string | null; eventTypes: string[]; status: 'active' | 'disabled'
  disabledReason: string | null; previousSecretValidUntil: string | null; createdAt: string; updatedAt: string
}
interface EventType { type: string; description: string }
interface EndpointsData { endpoints: Endpoint[]; eventTypes: EventType[] }
interface Delivery {
  id: string; eventId: string; eventType: string; endpointId: string; status: string; attempts: number
  lastAttemptAt: string | null; lastStatusCode: number | null; lastErrorCode: string | null; deliveredAt: string | null
  replayOf: string | null; createdAt: string
}
interface DeliveryDetail extends Delivery {
  payload: Record<string, unknown>
  attemptLog: { attempt: number; attemptedAt: string; statusCode: number | null; errorCode: string | null; durationMs: number | null }[]
}

// ── Endpoints ────────────────────────────────────────────────────────────────────────────────

function SecretDialog({ secret, onClose }: { secret: { value: string; note: string } | null; onClose: () => void }) {
  return (
    <Dialog open={!!secret} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent onInteractOutside={(e) => e.preventDefault()} onEscapeKeyDown={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Signing secret</DialogTitle>
          <DialogDescription>Use it to verify the signature on every delivery. It cannot be shown again.</DialogDescription>
        </DialogHeader>
        {secret && <SecretReveal title="Webhook signing secret" value={secret.value} note={secret.note} />}
        <DialogFooter><Button onClick={onClose}>I have saved it</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EndpointForm({ open, onOpenChange, editing, eventTypes, onSaved }: {
  open: boolean; onOpenChange: (o: boolean) => void; editing: Endpoint | null; eventTypes: EventType[]
  onSaved: (secret: string | null) => void
}) {
  const { pending, run } = useAction()
  const [url, setUrl] = useState(editing?.url ?? '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [picked, setPicked] = useState<string[]>(editing?.eventTypes ?? [])
  const [enabled, setEnabled] = useState(editing ? editing.status === 'active' : true)

  const submit = async () => {
    let secret: string | null = null
    const ok = await run(async () => {
      if (editing) {
        await api.patch(`/webhooks/${editing.id}`, {
          url: url.trim(), eventTypes: picked, description: description.trim() || null, status: enabled ? 'active' : 'disabled',
        })
      } else {
        const body: Record<string, unknown> = { url: url.trim(), eventTypes: picked }
        if (description.trim()) body.description = description.trim()
        const created = await api.post<{ secret: string }>('/webhooks', body)
        secret = created.secret
      }
    }, editing ? 'Endpoint updated' : undefined)
    if (ok) { onOpenChange(false); onSaved(secret) }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? 'Edit endpoint' : 'Add endpoint'}</DialogTitle>
          <DialogDescription>Deliveries are signed and sent to an https URL. Only the events you pick are sent.</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit() }}>
          <div className="space-y-1.5">
            <Label htmlFor="wh-url">Endpoint URL</Label>
            <Input id="wh-url" type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://example.com/hooks/assetmap" required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wh-desc">Description (optional)</Label>
            <Input id="wh-desc" value={description} maxLength={200} onChange={e => setDescription(e.target.value)} />
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">Events</legend>
            <div className="max-h-56 space-y-2 overflow-y-auto rounded-md border border-border p-3">
              {eventTypes.map(t => (
                <div key={t.type} className="flex items-start gap-2">
                  <Checkbox
                    id={`ev-${t.type}`} className="mt-0.5" checked={picked.includes(t.type)}
                    onCheckedChange={(c) => setPicked(p => c === true ? [...p, t.type] : p.filter(x => x !== t.type))}
                  />
                  <Label htmlFor={`ev-${t.type}`} className="flex flex-col items-start gap-0.5 font-normal">
                    <span className="font-mono text-xs">{t.type}</span>
                    <span className="text-xs text-muted-foreground">{t.description}</span>
                  </Label>
                </div>
              ))}
            </div>
          </fieldset>
          {editing && (
            <div className="flex items-center gap-2">
              <Switch id="wh-enabled" checked={enabled} onCheckedChange={setEnabled} />
              <Label htmlFor="wh-enabled">Enabled</Label>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>Cancel</Button>
            <Button type="submit" disabled={pending || !url.trim() || picked.length === 0}>{pending ? 'Saving…' : editing ? 'Save changes' : 'Add endpoint'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Endpoints() {
  const environment = useConsoleStore(s => s.environment)
  const q = useConsoleQuery(() => api.get<EndpointsData>('/webhooks'))
  const [form, setForm] = useState<{ editing: Endpoint | null } | null>(null)
  const [secret, setSecret] = useState<{ value: string; note: string } | null>(null)
  const [del, setDel] = useState<Endpoint | null>(null)
  const [rot, setRot] = useState<Endpoint | null>(null)
  const [overlap, setOverlap] = useState('24')
  const { pending, run } = useAction()

  const doDelete = async () => {
    if (!del) return
    if (await run(() => api.del(`/webhooks/${del.id}`), 'Endpoint deleted')) { setDel(null); q.reload() }
  }
  const doRotate = async () => {
    if (!rot) return
    let value: string | null = null
    const hrs = overlap.trim() === '' ? undefined : Number(overlap)
    const ok = await run(async () => { value = (await api.post<{ secret: string }>(`/webhooks/${rot.id}/rotate-secret`, hrs === undefined ? {} : { overlapHours: hrs })).secret })
    if (ok && value) {
      setRot(null)
      setSecret({ value, note: hrs ? `The old secret also signs deliveries for ${hrs} more hour(s). Shown once.` : 'The old secret stopped working. Shown once.' })
      q.reload()
    }
  }
  const doTest = (e: Endpoint) => run(() => api.post(`/webhooks/${e.id}/test`), 'Test event queued. Check the Deliveries tab.')

  return (
    <div>
      <div className="mb-4 flex justify-end">
        <Button onClick={() => setForm({ editing: null })}><Plus /> Add endpoint</Button>
      </div>
      <QueryView q={q}>
        {(d) => (
          <>
            {d.endpoints.length === 0 ? (
              <EmptyState
                title="No webhook endpoints"
                description={`Add an https endpoint to be told when consents, assessments and other events change in ${environment}.`}
                action={<Button onClick={() => setForm({ editing: null })}><WebhookIcon /> Add your first endpoint</Button>}
              />
            ) : (
              <div className="overflow-x-auto rounded-xl border border-border bg-card">
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>URL</TableHead><TableHead>Events</TableHead><TableHead>Status</TableHead><TableHead>Created</TableHead><TableHead className="text-right">Actions</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.endpoints.map(e => (
                      <TableRow key={e.id}>
                        <TableCell className="max-w-72 whitespace-normal break-all">
                          <div className="font-medium">{e.url}</div>
                          {e.description && <div className="text-xs text-muted-foreground">{e.description}</div>}
                          {e.previousSecretValidUntil && <div className="text-xs text-muted-foreground">Previous secret valid until {formatDateTime(e.previousSecretValidUntil)}</div>}
                        </TableCell>
                        <TableCell className="max-w-64 whitespace-normal text-xs text-muted-foreground">{e.eventTypes.join(', ')}</TableCell>
                        <TableCell>
                          <StatusPill status={e.status} />
                          {e.disabledReason && <div className="mt-1 text-xs text-muted-foreground">{e.disabledReason}</div>}
                        </TableCell>
                        <TableCell>{formatDateTime(e.createdAt)}</TableCell>
                        <TableCell className="text-right">
                          <div className="flex flex-wrap justify-end gap-2">
                            <Button size="sm" variant="outline" aria-label={`Send test event to ${e.url}`} disabled={pending || e.status !== 'active'} onClick={() => void doTest(e)}><Send /> Test</Button>
                            <Button size="sm" variant="outline" aria-label={`Edit ${e.url}`} onClick={() => setForm({ editing: e })}><Pencil /> Edit</Button>
                            <Button size="sm" variant="outline" aria-label={`Rotate secret for ${e.url}`} onClick={() => { setOverlap('24'); setRot(e) }}><RotateCw /> Secret</Button>
                            <Button size="sm" variant="outline" aria-label={`Delete ${e.url}`} onClick={() => setDel(e)}><Trash2 /> Delete</Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {form && (
              <EndpointForm
                key={form.editing?.id ?? 'new'} open editing={form.editing} eventTypes={d.eventTypes}
                onOpenChange={(o) => { if (!o) setForm(null) }}
                onSaved={(s) => { q.reload(); if (s) setSecret({ value: s, note: 'Shown once. Store it somewhere safe now.' }) }}
              />
            )}
          </>
        )}
      </QueryView>

      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={!!del} onOpenChange={(o) => { if (!o) setDel(null) }} title="Delete this endpoint?"
        description={`${del?.url ?? ''} will stop receiving events and its queued deliveries are cancelled. This cannot be undone.`}
        confirmLabel="Delete endpoint" destructive pending={pending} onConfirm={doDelete}
      />
      <ConfirmDialog
        open={!!rot} onOpenChange={(o) => { if (!o) setRot(null) }} title="Rotate the signing secret?"
        description="A new secret is generated. Update your receiver before the overlap ends or signature checks will fail."
        confirmLabel="Rotate secret" pending={pending} onConfirm={doRotate}
      >
        <div className="space-y-1.5">
          <Label htmlFor="wh-overlap">Overlap (hours, 0 to 72)</Label>
          <Input id="wh-overlap" type="number" min={0} max={72} value={overlap} onChange={e => setOverlap(e.target.value)} />
        </div>
      </ConfirmDialog>
    </div>
  )
}

// ── Deliveries ───────────────────────────────────────────────────────────────────────────────

function DeliveryDialog({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const q = useConsoleQuery(() => (id ? api.get<DeliveryDetail>(`/webhook-deliveries/${id}`) : Promise.resolve(undefined)), [id])
  const { pending, run } = useAction()
  const replay = async () => {
    if (id && await run(() => api.post(`/webhook-deliveries/${id}/replay`), 'Replay queued')) { onChanged(); onClose() }
  }
  return (
    <Dialog open={!!id} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Delivery {shortId(id)}</DialogTitle>
          <DialogDescription>Payload and every attempt made for this delivery.</DialogDescription>
        </DialogHeader>
        {q.loading && !q.data ? <TableSkeleton rows={3} cols={3} /> : q.error ? <ErrorState error={q.error} onRetry={q.reload} /> : q.data && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <StatusPill status={q.data.status} />
              <span className="font-mono text-xs">{q.data.eventType}</span>
              <span className="text-muted-foreground">{q.data.attempts} attempt(s)</span>
              {q.data.replayOf && <span className="text-muted-foreground">Replay of {shortId(q.data.replayOf)}</span>}
            </div>
            <div>
              <h3 className="mb-1 text-xs font-semibold text-foreground">Payload</h3>
              <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-muted p-3 text-xs text-foreground">{JSON.stringify(q.data.payload, null, 2)}</pre>
            </div>
            <div>
              <h3 className="mb-1 text-xs font-semibold text-foreground">Attempts</h3>
              {q.data.attemptLog.length === 0 ? <p className="text-xs text-muted-foreground">No attempts yet.</p> : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <Table>
                    <TableHeader><TableRow><TableHead>#</TableHead><TableHead>When</TableHead><TableHead>Status</TableHead><TableHead>Error</TableHead><TableHead>Duration</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {q.data.attemptLog.map(a => (
                        <TableRow key={a.attempt}>
                          <TableCell>{a.attempt}</TableCell><TableCell>{formatDateTime(a.attemptedAt)}</TableCell>
                          <TableCell>{a.statusCode ?? '—'}</TableCell><TableCell>{a.errorCode ?? '—'}</TableCell>
                          <TableCell>{a.durationMs === null ? '—' : `${a.durationMs} ms`}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button onClick={() => void replay()} disabled={pending || !q.data}><RotateCw /> {pending ? 'Replaying…' : 'Replay'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const STATUSES = ['pending', 'retrying', 'delivered', 'dead', 'cancelled']

function Deliveries() {
  const [status, setStatus] = useState('all')
  const [endpointId, setEndpointId] = useState('all')
  const [open, setOpen] = useState<string | null>(null)
  const endpoints = useConsoleQuery(() => api.get<EndpointsData>('/webhooks'))
  const list = useCursorList<Delivery>(
    (cursor) => api.page<Delivery>('/webhook-deliveries', {
      cursor, limit: 50, status: status === 'all' ? undefined : status, endpointId: endpointId === 'all' ? undefined : endpointId,
    }),
    [status, endpointId],
  )
  const urlOf = (id: string) => endpoints.data?.endpoints.find(e => e.id === id)?.url ?? shortId(id)

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="d-status">Status</Label>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger id="d-status" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              {STATUSES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="d-endpoint">Endpoint</Label>
          <Select value={endpointId} onValueChange={setEndpointId}>
            <SelectTrigger id="d-endpoint" className="w-64"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All endpoints</SelectItem>
              {(endpoints.data?.endpoints ?? []).map(e => <SelectItem key={e.id} value={e.id}>{e.url}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <Button variant="outline" onClick={list.reload}><RotateCw /> Refresh</Button>
      </div>
      {list.loading ? <TableSkeleton /> : list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : list.items.length === 0 ? (
        <EmptyState title="No deliveries" description="Deliveries appear here once an event is sent. Use Test on an endpoint to send one now, or clear the filters." />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <Table>
              <TableHeader>
                <TableRow><TableHead>Event</TableHead><TableHead>Endpoint</TableHead><TableHead>Status</TableHead><TableHead>Attempts</TableHead><TableHead>Last response</TableHead><TableHead>Created</TableHead><TableHead className="text-right">Details</TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {list.items.map(d => (
                  <TableRow key={d.id}>
                    <TableCell className="font-mono text-xs">{d.eventType}</TableCell>
                    <TableCell className="max-w-56 truncate text-xs">{urlOf(d.endpointId)}</TableCell>
                    <TableCell><StatusPill status={d.status} /></TableCell>
                    <TableCell>{d.attempts}</TableCell>
                    <TableCell className="text-xs">{d.lastStatusCode ?? d.lastErrorCode ?? '—'}</TableCell>
                    <TableCell>{formatDateTime(d.createdAt)}</TableCell>
                    <TableCell className="text-right"><Button size="sm" variant="outline" onClick={() => setOpen(d.id)} aria-label={`View delivery ${shortId(d.id)}`}>View</Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <LoadMore list={list} />
        </>
      )}
      <DeliveryDialog id={open} onClose={() => setOpen(null)} onChanged={list.reload} />
    </div>
  )
}

export default function Webhooks() {
  const environment = useConsoleStore(s => s.environment)
  return (
    <div>
      <PageHeader
        title="Webhooks"
        description={<span className="inline-flex items-center gap-2">Event notifications for the <EnvBadge env={environment} /> environment.</span>}
      />
      <Tabs defaultValue="endpoints">
        <TabsList>
          <TabsTrigger value="endpoints">Endpoints</TabsTrigger>
          <TabsTrigger value="deliveries">Deliveries</TabsTrigger>
        </TabsList>
        <TabsContent value="endpoints" className="mt-4"><Endpoints /></TabsContent>
        <TabsContent value="deliveries" className="mt-4"><Deliveries /></TabsContent>
      </Tabs>
    </div>
  )
}
