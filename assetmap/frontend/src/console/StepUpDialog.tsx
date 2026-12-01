import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { consoleRequest, errorMessage } from './api'
import { useConsoleStore } from './store'

/** A six-digit authenticator code (or a recovery code where allowed). */
export function CodeInput({ id, value, onChange, allowRecovery = false, autoFocus }: {
  id: string; value: string; onChange: (v: string) => void; allowRecovery?: boolean; autoFocus?: boolean
}) {
  return (
    <Input
      id={id} value={value} autoFocus={autoFocus} autoComplete="one-time-code" spellCheck={false}
      inputMode={allowRecovery ? 'text' : 'numeric'} maxLength={allowRecovery ? 16 : 6}
      placeholder={allowRecovery ? '123456 or recovery code' : '123456'}
      className="font-mono tracking-widest"
      onChange={(e) => onChange(allowRecovery ? e.target.value.trim() : e.target.value.replace(/\D/g, ''))}
    />
  )
}

/**
 * Opened by the API client when the gateway answers STEP_UP_REQUIRED: the member confirms with a
 * fresh authenticator code, then the original request is retried.
 */
export function StepUpDialog() {
  const request = useConsoleStore(s => s.stepUp)
  const finish = useConsoleStore(s => s.finishStepUp)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  useEffect(() => { if (request) { setCode(''); setError(null) } }, [request])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (code.length !== 6) { setError('Enter the 6-digit code from your authenticator app.'); return }
    setPending(true)
    setError(null)
    try {
      // Sent directly (not through the retrying client) so a wrong code shows here
      const r = await consoleRequest<{ stepUpValidUntil: string }>('POST', '/session/step-up', { body: { code }, retried: true })
      finish(true, r.stepUpValidUntil)
    } catch (err) {
      setError(errorMessage(err))
      setCode('')
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={!!request} onOpenChange={(o) => { if (!o && !pending) finish(false) }}>
      <DialogContent className="sm:max-w-[24rem]">
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5" aria-hidden="true" /> Confirm it’s you</DialogTitle>
            <DialogDescription>
              This action needs a fresh code from your authenticator app. You won’t be asked again for 5 minutes.
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-2">
            <Label htmlFor="step-up-code">Authenticator code</Label>
            <CodeInput id="step-up-code" value={code} onChange={setCode} autoFocus />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => finish(false)} disabled={pending}>Cancel</Button>
            <Button type="submit" disabled={pending}>{pending ? 'Checking…' : 'Confirm'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
