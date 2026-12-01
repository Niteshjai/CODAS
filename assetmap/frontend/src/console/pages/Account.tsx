import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { api } from '../api'
import { useConsoleStore } from '../store'
import { ConfirmDialog, PageHeader, Section, formatDateTime, useAction } from '../ui'
import { RecoveryCodes } from './AcceptInvite'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-center sm:justify-between">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium text-foreground">{children}</dd>
    </div>
  )
}

export default function Account() {
  const summary = useConsoleStore(s => s.summary)
  const { pending, run } = useAction()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [changed, setChanged] = useState(false)
  const [confirmCodes, setConfirmCodes] = useState(false)
  const [codes, setCodes] = useState<string[] | null>(null)

  if (!summary) return null
  const { member, organization, session } = summary
  const mismatch = again !== '' && next !== again

  const changePassword = async () => {
    if (await run(() => api.post('/account/password', { currentPassword: current, newPassword: next }))) {
      setCurrent(''); setNext(''); setAgain(''); setChanged(true)
    }
  }
  const regenerate = async () => {
    let result: string[] | null = null
    const ok = await run(async () => { result = (await api.post<{ recoveryCodes: string[] }>('/account/recovery-codes')).recoveryCodes })
    if (ok && result) {
      setConfirmCodes(false); setCodes(result)
      // Refresh the "codes left" count shown on this page
      try { useConsoleStore.getState().setSummary(await api.get('/session')) } catch { /* the count refreshes on next load */ }
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Your account" description="Your sign-in details and security settings." />

      <Section title="Details">
        <dl className="divide-y divide-border">
          <Row label="Email">{member.email}</Row>
          <Row label="Role">{member.role.replace(/_/g, ' ')}</Row>
          <Row label="Organisation">{organization.name}</Row>
          <Row label="Recovery codes left">{member.recoveryCodesLeft}</Row>
          <Row label="Session expires">{formatDateTime(session.expiresAt)}</Row>
          <Row label="Signed out if idle after">{formatDateTime(session.idleExpiresAt)}</Row>
        </dl>
      </Section>

      <Section title="Change password" description="You are asked for a fresh authenticator code to confirm.">
        <form className="max-w-[24rem] space-y-4" onSubmit={(e) => { e.preventDefault(); void changePassword() }}>
          <div className="space-y-1.5">
            <Label htmlFor="pw-current">Current password</Label>
            <Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={e => { setCurrent(e.target.value); setChanged(false) }} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pw-new">New password</Label>
            <Input id="pw-new" type="password" autoComplete="new-password" value={next} onChange={e => { setNext(e.target.value); setChanged(false) }} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pw-again">Confirm new password</Label>
            <Input id="pw-again" type="password" autoComplete="new-password" value={again} aria-invalid={mismatch} onChange={e => setAgain(e.target.value)} required />
            {mismatch && <p role="alert" className="text-xs text-destructive">The passwords do not match.</p>}
          </div>
          <Button type="submit" disabled={pending || !current || !next || next !== again}>{pending ? 'Changing…' : 'Change password'}</Button>
          {changed && <p role="status" className="text-sm text-muted-foreground">Password changed. Your other sessions were signed out; this one stays signed in.</p>}
        </form>
      </Section>

      <Section title="Recovery codes" description="Single-use codes that let you sign in if you lose your authenticator.">
        <p className="mb-3 text-sm text-muted-foreground">You have {member.recoveryCodesLeft} unused code(s). Generating new codes makes the old ones stop working.</p>
        <Button variant="outline" onClick={() => setConfirmCodes(true)}>Generate new recovery codes</Button>
      </Section>

      <ConfirmDialog
        open={confirmCodes} onOpenChange={setConfirmCodes} title="Generate new recovery codes?"
        description="Your existing recovery codes stop working immediately. You are asked for a fresh authenticator code to confirm."
        confirmLabel="Generate codes" pending={pending} onConfirm={regenerate}
      />
      <Dialog open={!!codes} onOpenChange={(o) => { if (!o) setCodes(null) }}>
        <DialogContent onInteractOutside={(e) => e.preventDefault()} onEscapeKeyDown={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>Your new recovery codes</DialogTitle>
            <DialogDescription>Each code works once. They are shown only now, so save them somewhere safe.</DialogDescription>
          </DialogHeader>
          {codes && <RecoveryCodes codes={codes} />}
          <DialogFooter><Button onClick={() => setCodes(null)}>I have saved them</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
