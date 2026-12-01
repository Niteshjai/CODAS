import { useState } from 'react'
import { KeyRound, Plus, RotateCw, Ban } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api } from '../api'
import { useConsoleStore } from '../store'
import {
  ConfirmDialog, EmptyState, EnvBadge, PageHeader, QueryView, SecretReveal, StatusPill, formatDate, formatDateTime,
  useAction, useConsoleQuery,
} from '../ui'

interface ApiKey {
  id: string; name: string; prefix: string; scopes: string[]; ipAllowlist: string[]; signingRequired: boolean
  status: 'active' | 'expiring' | 'expired' | 'revoked'; expiresAt: string; revokedAt: string | null
  lastUsedAt: string | null; createdAt: string; rotatedFromId: string | null
}
interface KeysData { keys: ApiKey[]; availableScopes: string[] }
interface Created { id: string; apiKey: string; signingSecret?: string | null; prefix: string; scopes: string[]; expiresAt: string; oldKeyExpiresAt?: string }

function RevealDialog({ created, title, onClose }: { created: Created | null; title: string; onClose: () => void }) {
  return (
    <Dialog open={!!created} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        data-testid="key-reveal"
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Copy these now. They cannot be shown again; if you lose them, rotate the key.</DialogDescription>
        </DialogHeader>
        {created && (
          <div className="space-y-3">
            <SecretReveal title="API key" value={created.apiKey} />
            {created.signingSecret && <SecretReveal title="Request signing secret" value={created.signingSecret} />}
            <p className="text-xs text-muted-foreground">
              Expires {formatDate(created.expiresAt)}.
              {created.oldKeyExpiresAt && ` The previous key keeps working until ${formatDateTime(created.oldKeyExpiresAt)}.`}
            </p>
          </div>
        )}
        <DialogFooter><Button onClick={onClose}>I have saved it</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CreateDialog({ open, onOpenChange, scopes, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; scopes: string[]; onCreated: (c: Created) => void }) {
  const environment = useConsoleStore(s => s.environment)
  const { pending, run } = useAction()
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [ips, setIps] = useState('')
  const [signing, setSigning] = useState(false)
  const [days, setDays] = useState('')

  const submit = async () => {
    const body: Record<string, unknown> = { name: name.trim(), scopes: picked }
    const list = ips.split(/[\s,]+/).filter(Boolean)
    if (list.length) body.ipAllowlist = list
    if (signing) body.signingRequired = true
    if (days.trim()) body.expiresInDays = Number(days)
    let created: Created | null = null
    const ok = await run(async () => { created = await api.post<Created>('/keys', body) })
    if (ok && created) {
      onOpenChange(false)
      setName(''); setPicked([]); setIps(''); setSigning(false); setDays('')
      onCreated(created)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Create API key <EnvBadge env={environment} /></DialogTitle>
          <DialogDescription>
            {environment === 'production' ? 'Production keys ask for a fresh authenticator code.' : 'Sandbox keys only see synthetic data.'}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit() }}>
          <div className="space-y-1.5">
            <Label htmlFor="key-name">Name</Label>
            <Input id="key-name" data-testid="key-name" value={name} maxLength={100} onChange={e => setName(e.target.value)} placeholder="e.g. Underwriting service" required />
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">Scopes</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {scopes.map(s => (
                <div key={s} className="flex items-center gap-2">
                  <Checkbox
                    id={`scope-${s}`} checked={picked.includes(s)}
                    onCheckedChange={(c) => setPicked(p => c === true ? [...p, s] : p.filter(x => x !== s))}
                  />
                  <Label htmlFor={`scope-${s}`} className="font-mono text-xs">{s}</Label>
                </div>
              ))}
            </div>
          </fieldset>
          <div className="space-y-1.5">
            <Label htmlFor="key-ips">Allowed IP addresses or CIDR ranges (optional)</Label>
            <Textarea id="key-ips" value={ips} onChange={e => setIps(e.target.value)} placeholder="203.0.113.0/24, one per line or comma separated" rows={2} />
            <p className="text-xs text-muted-foreground">Leave empty to allow any address.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="key-days">Expires in days (optional)</Label>
            <Input id="key-days" type="number" min={1} max={730} value={days} onChange={e => setDays(e.target.value)} placeholder="365" />
          </div>
          <div className="flex items-center gap-2">
            <Switch id="key-signing" checked={signing} onCheckedChange={setSigning} />
            <Label htmlFor="key-signing">Require signed requests (HMAC)</Label>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>Cancel</Button>
            <Button type="submit" data-testid="create-key-submit" disabled={pending || !name.trim() || picked.length === 0}>
              {pending ? 'Creating…' : 'Create key'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default function Keys() {
  const environment = useConsoleStore(s => s.environment)
  const q = useConsoleQuery(() => api.get<KeysData>('/keys'))
  const [creating, setCreating] = useState(false)
  const [revealed, setRevealed] = useState<{ created: Created; title: string } | null>(null)
  const [rotate, setRotate] = useState<ApiKey | null>(null)
  const [revoke, setRevoke] = useState<ApiKey | null>(null)
  const [overlap, setOverlap] = useState('24')
  const [reason, setReason] = useState('')
  const { pending, run } = useAction()

  const doRotate = async () => {
    if (!rotate) return
    let created: Created | null = null
    const ok = await run(async () => {
      const hrs = overlap.trim() === '' ? undefined : Number(overlap)
      created = await api.post<Created>(`/keys/${rotate.id}/rotate`, hrs === undefined ? {} : { overlapHours: hrs })
    })
    if (ok && created) { setRotate(null); setRevealed({ created, title: 'New API key' }); q.reload() }
  }
  const doRevoke = async () => {
    if (!revoke) return
    const ok = await run(() => api.post(`/keys/${revoke.id}/revoke`, reason.trim() ? { reason: reason.trim() } : {}), 'Key revoked')
    if (ok) { setRevoke(null); setReason(''); q.reload() }
  }

  return (
    <div>
      <PageHeader
        title="API keys"
        description={<span className="inline-flex items-center gap-2">Keys for the <EnvBadge env={environment} /> environment. Switch environments in the header.</span>}
        actions={<Button data-testid="create-key" onClick={() => setCreating(true)}><Plus /> Create key</Button>}
      />
      <QueryView q={q}>
        {(d) => d.keys.length === 0 ? (
          <EmptyState
            title="No API keys yet"
            description="Create a key to call the AssetMap API from your systems."
            action={<Button onClick={() => setCreating(true)}><KeyRound /> Create your first key</Button>}
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead><TableHead>Key</TableHead><TableHead>Scopes</TableHead><TableHead>Status</TableHead>
                  <TableHead>Expires</TableHead><TableHead>Last used</TableHead><TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.keys.map(k => {
                  const live = k.status === 'active' || k.status === 'expiring'
                  return (
                    <TableRow key={k.id} data-testid="key-row">
                      <TableCell className="font-medium">
                        {k.name}
                        {k.signingRequired && <span className="ml-2 text-xs text-muted-foreground">signed</span>}
                        {k.ipAllowlist.length > 0 && <div className="text-xs text-muted-foreground">{k.ipAllowlist.length} allowed IP range(s)</div>}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{k.prefix}…</TableCell>
                      <TableCell className="max-w-64 whitespace-normal text-xs text-muted-foreground">{k.scopes.join(', ') || '—'}</TableCell>
                      <TableCell><StatusPill status={k.status} tone={k.status === 'expiring' ? 'amber' : undefined} /></TableCell>
                      <TableCell>{formatDate(k.expiresAt)}</TableCell>
                      <TableCell>{formatDateTime(k.lastUsedAt)}</TableCell>
                      <TableCell className="text-right">
                        {live ? (
                          <div className="flex justify-end gap-2">
                            <Button size="sm" variant="outline" onClick={() => { setOverlap('24'); setRotate(k) }} aria-label={`Rotate ${k.name}`}><RotateCw /> Rotate</Button>
                            <Button size="sm" variant="outline" onClick={() => setRevoke(k)} aria-label={`Revoke ${k.name}`}><Ban /> Revoke</Button>
                          </div>
                        ) : <span className="text-xs text-muted-foreground">{k.revokedAt ? `Revoked ${formatDate(k.revokedAt)}` : '—'}</span>}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </QueryView>

      <CreateDialog
        open={creating} onOpenChange={setCreating} scopes={q.data?.availableScopes ?? []}
        onCreated={(c) => { setRevealed({ created: c, title: 'API key created' }); q.reload() }}
      />
      <RevealDialog created={revealed?.created ?? null} title={revealed?.title ?? ''} onClose={() => setRevealed(null)} />

      <ConfirmDialog
        open={!!rotate} onOpenChange={(o) => { if (!o) setRotate(null) }}
        title={`Rotate "${rotate?.name ?? ''}"?`}
        description="A new key is issued. The old key keeps working for the overlap period so you can switch over without downtime."
        confirmLabel="Rotate key" pending={pending} onConfirm={doRotate}
      >
        <div className="space-y-1.5">
          <Label htmlFor="overlap">Overlap (hours, 0 to 168)</Label>
          <Input id="overlap" type="number" min={0} max={168} value={overlap} onChange={e => setOverlap(e.target.value)} />
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={!!revoke} onOpenChange={(o) => { if (!o) setRevoke(null) }}
        title={`Revoke "${revoke?.name ?? ''}"?`}
        description="Requests using this key stop working immediately. This cannot be undone."
        confirmLabel="Revoke key" destructive pending={pending} onConfirm={doRevoke}
      >
        <div className="space-y-1.5">
          <Label htmlFor="revoke-reason">Reason (optional)</Label>
          <Input id="revoke-reason" value={reason} maxLength={200} onChange={e => setReason(e.target.value)} />
        </div>
      </ConfirmDialog>
    </div>
  )
}
