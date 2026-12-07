import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ThemeToggle } from '@/components/ui/ThemeToggle'
import { api, errorMessage, type SessionSummary } from '../api'
import { useConsoleStore } from '../store'
import { CodeInput } from '../StepUpDialog'

export function AuthShell({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <div className="flex justify-end p-4"><ThemeToggle size="sm" /></div>
      <main className="flex flex-1 items-start justify-center px-4 pb-16 sm:items-center">
        <div className="w-full max-w-[24rem]">
          <p className="mb-6 text-xs font-semibold uppercase tracking-widest text-muted-foreground">AssetMap institution console</p>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="mt-1.5 text-sm text-muted-foreground">{subtitle}</p>}
          <div className="mt-6">{children}</div>
        </div>
      </main>
    </div>
  )
}

export default function Login() {
  const navigate = useNavigate()
  const location = useLocation()
  const reason = useConsoleStore(s => s.signedOutReason)
  const setSummary = useConsoleStore(s => s.setSummary)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!email || !password || !code) { setError('Enter your email, password and authenticator code.'); return }
    setPending(true)
    setError(null)
    try {
      const s = await api.post<SessionSummary & { recoveryCodesLeft: number }>('/login', { email: email.trim(), password, code })
      setSummary(s)
      const from = (location.state as { from?: string } | null)?.from
      navigate(from && from.startsWith('/console/') && !from.startsWith('/console/login') ? from : '/console/overview', { replace: true })
    } catch (err) {
      setError(errorMessage(err))
      setCode('')
    } finally {
      setPending(false)
    }
  }

  return (
    <AuthShell title="Sign in" subtitle="Use the email your organisation invited, your password and a code from your authenticator app.">
      {reason && <p role="status" className="mb-4 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">{reason}</p>}
      <form onSubmit={submit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="email">Work email</Label>
          <Input id="email" type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} autoFocus />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="password">Password</Label>
          <Input id="password" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="code">Authenticator code</Label>
          <CodeInput id="code" value={code} onChange={setCode} allowRecovery />
          <p className="text-xs text-muted-foreground">Lost your phone? Enter one of your recovery codes instead.</p>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={pending}>{pending ? 'Signing in…' : 'Sign in'}</Button>
      </form>
      <p className="mt-6 text-xs text-muted-foreground">
        No account yet? Ask an owner or admin of your organisation to invite you. If every owner is locked out, contact AssetMap support.
      </p>
    </AuthShell>
  )
}
