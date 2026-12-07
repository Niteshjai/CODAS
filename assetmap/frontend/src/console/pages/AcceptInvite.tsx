import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { QRCodeSVG } from 'qrcode.react'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Skeleton } from '@/components/ui/skeleton'
import { api, errorMessage, type SessionSummary } from '../api'
import { useConsoleStore } from '../store'
import { CodeInput } from '../StepUpDialog'
import { CopyButton, formatDateTime } from '../ui'
import { AuthShell } from './Login'

interface InviteInfo { organization: string; role: string; email: string; expiresAt: string; resetsExistingSignIn: boolean }

// The invitation token travels in the URL fragment (never sent to a server or kept in logs). It is
// read once, then removed from the address bar and history.
function readToken(): string | null {
  const raw = window.location.hash.replace(/^#/, '')
  return /^ami_[A-Za-z0-9_-]{43}$/.test(raw) ? raw : null
}

export function RecoveryCodes({ codes }: { codes: string[] }) {
  const text = codes.join('\n')
  return (
    <div className="space-y-3">
      <ul data-testid="recovery-codes" className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted p-3 font-mono text-sm">
        {codes.map(c => <li key={c}>{c}</li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton value={text} label="Copy codes" />
        <Button
          type="button" variant="outline" size="sm"
          onClick={() => {
            const url = URL.createObjectURL(new Blob([`AssetMap console recovery codes\nEach code works once.\n\n${text}\n`], { type: 'text/plain' }))
            const a = document.createElement('a')
            a.href = url
            a.download = 'assetmap-recovery-codes.txt'
            a.click()
            setTimeout(() => URL.revokeObjectURL(url), 1000)
          }}
        >
          <Download /> Download
        </Button>
      </div>
    </div>
  )
}

export default function AcceptInvite() {
  const navigate = useNavigate()
  const setSummary = useConsoleStore(s => s.setSummary)
  const [token] = useState(readToken)
  const [info, setInfo] = useState<InviteInfo | null>(null)
  const [loadError, setLoadError] = useState<string | null>(token ? null : 'This invitation link is incomplete. Open the full link from your email, or ask for a new one.')
  const [totp, setTotp] = useState<{ secret: string; otpauthUri: string } | null>(null)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [codes, setCodes] = useState<string[] | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname)
  }, [])

  useEffect(() => {
    if (!token) return
    api.post<InviteInfo>('/invites/inspect', { token }).then(setInfo, e => setLoadError(errorMessage(e)))
  }, [token])

  async function startSetup() {
    setPending(true)
    setError(null)
    try {
      setTotp(await api.post<{ secret: string; otpauthUri: string }>('/invites/totp-setup', { token }))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setPending(false)
    }
  }

  async function accept(e: React.FormEvent) {
    e.preventDefault()
    if (password.length < 12) { setError('Use at least 12 characters.'); return }
    if (password !== confirm) { setError('The passwords do not match.'); return }
    if (code.length !== 6) { setError('Enter the 6-digit code your authenticator app shows for AssetMap.'); return }
    setPending(true)
    setError(null)
    try {
      const r = await api.post<SessionSummary & { recoveryCodes: string[] }>('/invites/accept', { token, password, code })
      setSummary(r)
      setCodes(r.recoveryCodes)
    } catch (err) {
      setError(errorMessage(err))
      setCode('')
    } finally {
      setPending(false)
    }
  }

  if (loadError) {
    return (
      <AuthShell title="Invitation unavailable">
        <p role="alert" className="text-sm text-muted-foreground">{loadError}</p>
        <p className="mt-4 text-sm"><Link className="underline" to="/console/login">Go to sign in</Link></p>
      </AuthShell>
    )
  }

  if (codes) {
    return (
      <AuthShell title="Save your recovery codes" subtitle="If you lose your phone, each of these codes signs you in once. They are shown only now.">
        <RecoveryCodes codes={codes} />
        <label className="mt-5 flex items-start gap-2 text-sm">
          <Checkbox checked={saved} onCheckedChange={v => setSaved(v === true)} aria-label="I have saved my recovery codes" />
          <span>I have stored these codes somewhere safe, away from my phone.</span>
        </label>
        <Button className="mt-5 w-full" disabled={!saved} onClick={() => navigate('/console/overview', { replace: true })}>Continue to the console</Button>
      </AuthShell>
    )
  }

  if (!info) {
    return (
      <AuthShell title="Checking your invitation…">
        <div className="space-y-3" aria-busy="true"><Skeleton className="h-5 w-3/4" /><Skeleton className="h-5 w-1/2" /><Skeleton className="h-9 w-full" /></div>
      </AuthShell>
    )
  }

  return (
    <AuthShell
      title={info.resetsExistingSignIn ? 'Reset your sign-in' : `Join ${info.organization}`}
      subtitle={`${info.email} · ${info.role} · link valid until ${formatDateTime(info.expiresAt)}`}
    >
      {info.resetsExistingSignIn && (
        <p className="mb-4 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          This replaces your current password and authenticator, and signs you out everywhere else.
        </p>
      )}
      {!totp ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Every member signs in with a password and a code from an authenticator app (for example Google Authenticator, Microsoft Authenticator or 1Password). Have the app ready.
          </p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button className="w-full" onClick={startSetup} disabled={pending}>{pending ? 'Preparing…' : 'Set up authenticator'}</Button>
        </div>
      ) : (
        <form onSubmit={accept} noValidate className="space-y-5">
          <div>
            <p className="text-sm font-medium">1. Scan this code with your authenticator app</p>
            <div data-testid="totp-qr" className="mt-3 flex justify-center rounded-lg bg-white p-4">
              <QRCodeSVG value={totp.otpauthUri} size={168} title="Authenticator setup code" />
            </div>
            <details className="mt-2 text-xs text-muted-foreground">
              <summary className="cursor-pointer">Can’t scan? Enter this key instead</summary>
              <div className="mt-2 flex items-center gap-2">
                <code data-testid="totp-secret" className="break-all font-mono text-foreground">{totp.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
                <CopyButton value={totp.secret} />
              </div>
            </details>
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">2. Choose a password</p>
            <Label htmlFor="new-password" className="sr-only">Password</Label>
            <Input id="new-password" type="password" autoComplete="new-password" placeholder="At least 12 characters" value={password} onChange={e => setPassword(e.target.value)} />
            <Label htmlFor="confirm-password" className="sr-only">Repeat password</Label>
            <Input id="confirm-password" type="password" autoComplete="new-password" placeholder="Repeat password" value={confirm} onChange={e => setConfirm(e.target.value)} />
            <p className="text-xs text-muted-foreground">12–128 characters. A long phrase is easiest. Don’t use your email address.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="setup-code" className="text-sm font-medium">3. Enter the code your app shows</Label>
            <CodeInput id="setup-code" value={code} onChange={setCode} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full" disabled={pending}>{pending ? 'Finishing…' : 'Finish setup'}</Button>
        </form>
      )}
    </AuthShell>
  )
}
