import { useState } from 'react'
import { Link2, UserPlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api } from '../api'
import { useCan } from '../store'
import { ConfirmDialog, CopyButton, PageHeader, QueryView, Section, StatusPill, formatDateTime, useAction, useConsoleQuery } from '../ui'

interface Member {
  id: string; email: string; role: string; status: string; createdAt: string | null; lastLoginAt: string | null
  signInEnabled: boolean; locked: boolean; pendingInviteExpiresAt: string | null; isYou: boolean
}
interface Role { role: string; description: string; permissions: string[]; readOnly: boolean }
interface TeamData { members: Member[]; roles: Role[] }
interface InviteResult { memberId: string; inviteUrl: string; expiresAt: string; emailed: boolean }

const label = (s: string) => s.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())

function InviteLinkDialog({ result, email, onClose }: { result: InviteResult | null; email: string; onClose: () => void }) {
  return (
    <Dialog open={!!result} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Sign-in link for {email}</DialogTitle>
          <DialogDescription>
            {result?.emailed ? 'We emailed this link to them. You can also share it yourself.' : 'The email could not be sent, so share this link with them yourself.'}
            {' '}It expires {formatDateTime(result?.expiresAt)} and works once.
          </DialogDescription>
        </DialogHeader>
        {result && (
          <div className="space-y-2">
            <Label htmlFor="invite-url">Invitation link</Label>
            <Input id="invite-url" readOnly value={result.inviteUrl} onFocus={e => e.currentTarget.select()} className="font-mono text-xs" />
            <CopyButton value={result.inviteUrl} label="Copy link" />
          </div>
        )}
        <DialogFooter><Button onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default function Team() {
  const q = useConsoleQuery(() => api.get<TeamData>('/team'))
  const canManage = useCan('members:manage')
  const isOwner = useCan('org:manage')
  const { pending, run } = useAction()
  const [invite, setInvite] = useState(false)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('')
  const [link, setLink] = useState<{ result: InviteResult; email: string } | null>(null)
  const [confirm, setConfirm] = useState<{ member: Member; kind: 'disable' | 'enable' | 'reset' } | null>(null)

  const roles = q.data?.roles ?? []
  // Only owners may hand out the owner role
  const assignable = roles.filter(r => r.role !== 'owner' || isOwner)
  const canAct = (m: Member) => canManage && !m.isYou && (m.role !== 'owner' || isOwner)

  const sendInvite = async () => {
    let result: InviteResult | null = null
    const ok = await run(async () => { result = await api.post<InviteResult>('/team', { email: email.trim(), role }) })
    if (ok && result) { setInvite(false); setLink({ result, email: email.trim() }); setEmail(''); setRole(''); q.reload() }
  }
  const changeRole = async (m: Member, next: string) => {
    if (next !== m.role && await run(() => api.patch(`/team/${m.id}`, { role: next }), `${m.email} is now ${label(next)}`)) q.reload()
  }
  const doConfirm = async () => {
    if (!confirm) return
    const { member, kind } = confirm
    if (kind === 'reset') {
      let result: InviteResult | null = null
      const ok = await run(async () => { result = await api.post<InviteResult>(`/team/${member.id}/invite`) })
      if (ok && result) { setConfirm(null); setLink({ result, email: member.email }); q.reload() }
      return
    }
    const ok = await run(() => api.patch(`/team/${member.id}`, { status: kind === 'disable' ? 'disabled' : 'active' }), kind === 'disable' ? 'Member disabled' : 'Member re-enabled')
    if (ok) { setConfirm(null); q.reload() }
  }

  return (
    <div>
      <PageHeader
        title="Team"
        description="People who can sign in to this console, and what each role can do."
        actions={canManage && <Button onClick={() => { setRole(''); setInvite(true) }}><UserPlus /> Invite member</Button>}
      />
      <QueryView q={q}>
        {(d) => (
          <div className="space-y-6">
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Member</TableHead><TableHead>Role</TableHead><TableHead>Status</TableHead><TableHead>Last sign-in</TableHead>
                    {canManage && <TableHead className="text-right">Actions</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {d.members.map(m => (
                    <TableRow key={m.id}>
                      <TableCell className="font-medium">
                        {m.email}{m.isYou && <span className="ml-2 text-xs font-normal text-muted-foreground">(you)</span>}
                      </TableCell>
                      <TableCell>
                        {canAct(m) && m.status !== 'invited' ? (
                          <Select value={m.role} onValueChange={(v) => void changeRole(m, v)} disabled={pending}>
                            <SelectTrigger className="w-40" aria-label={`Role for ${m.email}`}><SelectValue /></SelectTrigger>
                            <SelectContent>{assignable.map(r => <SelectItem key={r.role} value={r.role}>{label(r.role)}</SelectItem>)}</SelectContent>
                          </Select>
                        ) : label(m.role)}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusPill status={m.status} tone={m.status === 'invited' ? 'amber' : undefined} />
                          {m.locked && <StatusPill status="locked" />}
                        </div>
                        {m.pendingInviteExpiresAt && <div className="mt-1 text-xs text-muted-foreground">Invite expires {formatDateTime(m.pendingInviteExpiresAt)}</div>}
                        {!m.signInEnabled && !m.pendingInviteExpiresAt && <div className="mt-1 text-xs text-muted-foreground">Has not set up sign-in</div>}
                      </TableCell>
                      <TableCell>{formatDateTime(m.lastLoginAt)}</TableCell>
                      {canManage && (
                        <TableCell className="text-right">
                          {canAct(m) ? (
                            <div className="flex flex-wrap justify-end gap-2">
                              <Button size="sm" variant="outline" onClick={() => setConfirm({ member: m, kind: 'reset' })}>
                                <Link2 /> {m.status === 'invited' ? 'New invite link' : 'Reset sign-in'}
                              </Button>
                              {m.status === 'active' && <Button size="sm" variant="outline" onClick={() => setConfirm({ member: m, kind: 'disable' })}>Disable</Button>}
                              {m.status === 'disabled' && <Button size="sm" variant="outline" onClick={() => setConfirm({ member: m, kind: 'enable' })}>Re-enable</Button>}
                            </div>
                          ) : <span className="text-xs text-muted-foreground">{m.isYou ? 'Ask another admin' : 'Owners only'}</span>}
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <Section title="Roles" description="What each role can do.">
              <dl className="grid gap-3 md:grid-cols-2">
                {d.roles.map(r => (
                  <div key={r.role} className="rounded-lg border border-border p-3">
                    <dt className="text-sm font-medium text-foreground">{label(r.role)}{r.readOnly && <span className="ml-2 text-xs font-normal text-muted-foreground">read only</span>}</dt>
                    <dd className="mt-1 text-xs text-muted-foreground">{r.description}</dd>
                    <dd className="mt-1 font-mono text-[11px] text-muted-foreground">{r.permissions.join(', ') || 'no extra permissions'}</dd>
                  </div>
                ))}
              </dl>
            </Section>
          </div>
        )}
      </QueryView>

      <Dialog open={invite} onOpenChange={setInvite}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Invite a member</DialogTitle>
            <DialogDescription>They get a one-time link to set a password and an authenticator app. Confirming asks for a fresh authenticator code.</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void sendInvite() }}>
            <div className="space-y-1.5">
              <Label htmlFor="invite-email">Email</Label>
              <Input id="invite-email" type="email" autoComplete="off" value={email} onChange={e => setEmail(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invite-role">Role</Label>
              <Select value={role} onValueChange={setRole}>
                <SelectTrigger id="invite-role"><SelectValue placeholder="Choose a role" /></SelectTrigger>
                <SelectContent>
                  {assignable.map(r => <SelectItem key={r.role} value={r.role}>{label(r.role)}</SelectItem>)}
                </SelectContent>
              </Select>
              {role && <p className="text-xs text-muted-foreground">{roles.find(r => r.role === role)?.description}</p>}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setInvite(false)} disabled={pending}>Cancel</Button>
              <Button type="submit" disabled={pending || !email.trim() || !role}>{pending ? 'Inviting…' : 'Send invite'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <InviteLinkDialog result={link?.result ?? null} email={link?.email ?? ''} onClose={() => setLink(null)} />

      <ConfirmDialog
        open={!!confirm} onOpenChange={(o) => { if (!o) setConfirm(null) }}
        title={confirm?.kind === 'disable' ? `Disable ${confirm.member.email}?` : confirm?.kind === 'enable' ? `Re-enable ${confirm.member.email}?` : `Issue a new sign-in link for ${confirm?.member.email ?? ''}?`}
        description={
          confirm?.kind === 'disable' ? 'They are signed out and cannot sign in until re-enabled.'
            : confirm?.kind === 'enable' ? 'They can sign in again.'
              : 'Any earlier link stops working. For an active member this also resets their password and authenticator.'
        }
        confirmLabel={confirm?.kind === 'disable' ? 'Disable' : confirm?.kind === 'enable' ? 'Re-enable' : 'Issue link'}
        destructive={confirm?.kind === 'disable'} pending={pending} onConfirm={doConfirm}
      />
    </div>
  )
}
