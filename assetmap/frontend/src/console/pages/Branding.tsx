import { useRef, useState } from 'react'
import { ImageUp, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api, ConsoleApiError, logoUrl, type Branding as BrandingData, type SessionSummary } from '../api'
import { useCan, useConsoleStore } from '../store'
import { ConfirmDialog, PageHeader, QueryView, Section, formatDateTime, useAction, useConsoleQuery } from '../ui'

const MAX_LOGO = 200 * 1024
const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const HEX = /^#[0-9a-fA-F]{6}$/
const DEFAULT_PREVIEW = '#4f46e5'

function lum(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }
const textOn = (hex: string) => (contrast(hex, '#ffffff') >= contrast(hex, '#0a0a0a') ? '#ffffff' : '#0a0a0a')

/** Reloads the session so the layout picks up a new colour or logo. */
async function refreshSession() {
  useConsoleStore.getState().setSummary(await api.get<SessionSummary>('/session'))
}

function Preview({ color }: { color: string }) {
  const fg = textOn(color)
  const sample = (bg: string, text: string, name: string) => (
    <div className="rounded-lg border border-border p-4" style={{ backgroundColor: bg, color: text }}>
      <p className="mb-3 text-xs">{name}</p>
      <button type="button" tabIndex={-1} className="rounded-md px-3 py-1.5 text-sm font-medium" style={{ backgroundColor: color, color: fg }}>Sample button</button>
      <p className="mt-3 text-sm underline" style={{ color }}>Sample link</p>
    </div>
  )
  return (
    <div className="grid gap-3 sm:grid-cols-2" aria-label="Colour preview">
      {sample('#ffffff', '#0a0a0a', 'Light background')}
      {sample('#12131c', '#f5f5f5', 'Dark background')}
    </div>
  )
}

function Editor({ data, canEdit, onChanged }: { data: BrandingData; canEdit: boolean; onChanged: () => void }) {
  const [color, setColor] = useState(data.primaryColor ?? '')
  const [sender, setSender] = useState(data.emailSenderName ?? '')
  const [contrastInfo, setContrastInfo] = useState<{ contrastLight: number; contrastDark: number; minimum: number } | null>(null)
  const [removing, setRemoving] = useState(false)
  const [logoKey, setLogoKey] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)
  const { pending, run } = useAction()
  const colorValid = color === '' || HEX.test(color)
  const url = logoUrl(data)
  const dirty = color !== (data.primaryColor ?? '') || sender.trim() !== (data.emailSenderName ?? '')

  // LOW_CONTRAST details are also shown inline (useAction still toasts the message)
  const saveWithDetails = async () => {
    setContrastInfo(null)
    const body: Record<string, string | null> = {}
    if (color !== (data.primaryColor ?? '')) body.primaryColor = color === '' ? null : color.toLowerCase()
    if (sender.trim() !== (data.emailSenderName ?? '')) body.emailSenderName = sender.trim() === '' ? null : sender.trim()
    const ok = await run(async () => {
      try {
        await api.put('/branding', body)
      } catch (e) {
        if (e instanceof ConsoleApiError && e.code === 'LOW_CONTRAST' && e.details) {
          setContrastInfo({
            contrastLight: Number(e.details.contrastLight), contrastDark: Number(e.details.contrastDark), minimum: Number(e.details.minimum),
          })
        }
        throw e
      }
      await refreshSession()
    }, 'Branding saved')
    if (ok) onChanged()
  }

  const onFile = async (file: File | undefined) => {
    if (fileRef.current) fileRef.current.value = ''
    if (!file) return
    if (!LOGO_TYPES.includes(file.type)) { toast.error('The logo must be a PNG, JPEG or WebP image. SVG is not accepted.'); return }
    if (file.size > MAX_LOGO) { toast.error(`The logo is ${Math.ceil(file.size / 1024)} KB. The limit is 200 KB.`); return }
    if (await run(async () => { await api.upload('/branding/logo', file); await refreshSession() }, 'Logo updated')) { setLogoKey(k => k + 1); onChanged() }
  }
  const removeLogo = async () => {
    if (await run(async () => { await api.del('/branding/logo'); await refreshSession() }, 'Logo removed')) { setRemoving(false); onChanged() }
  }

  return (
    <div className="space-y-6">
      {!canEdit && <p className="rounded-lg border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">Only an owner can change branding. You can see the current settings here.</p>}

      <Section title="Primary colour" description="Used for buttons and links in the console. It must stay readable on light and dark backgrounds.">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="color-picker">Pick a colour</Label>
            <input
              id="color-picker" type="color" disabled={!canEdit} value={HEX.test(color) ? color : DEFAULT_PREVIEW}
              onChange={e => { setColor(e.target.value); setContrastInfo(null) }}
              className="h-9 w-14 cursor-pointer rounded-md border border-border bg-background p-1 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="color-hex">Hex value</Label>
            <Input id="color-hex" className="w-32 font-mono" disabled={!canEdit} value={color} maxLength={7} placeholder="#1a2b3c" aria-invalid={!colorValid}
              onChange={e => { setColor(e.target.value.trim()); setContrastInfo(null) }} />
          </div>
          {canEdit && color !== '' && <Button type="button" variant="ghost" size="sm" onClick={() => setColor('')}>Use default colour</Button>}
        </div>
        {!colorValid && <p role="alert" className="mt-2 text-xs text-destructive">Enter a colour like #1a2b3c.</p>}
        {contrastInfo && (
          <div role="alert" className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground">
            <p className="font-medium">This colour is hard to see in {contrastInfo.contrastLight < contrastInfo.minimum ? 'light' : 'dark'} mode.</p>
            <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
              <li>Contrast on light background: {contrastInfo.contrastLight}:1{contrastInfo.contrastLight < contrastInfo.minimum && ' (too low)'}</li>
              <li>Contrast on dark background: {contrastInfo.contrastDark}:1{contrastInfo.contrastDark < contrastInfo.minimum && ' (too low)'}</li>
              <li>Needed on both: at least {contrastInfo.minimum}:1. A mid-tone colour usually works.</li>
            </ul>
          </div>
        )}
        <div className="mt-4"><Preview color={HEX.test(color) ? color : DEFAULT_PREVIEW} /></div>
        {!color && <p className="mt-2 text-xs text-muted-foreground">No colour is set, so the default theme is used. The preview shows a sample.</p>}
      </Section>

      <Section title="Email sender name" description="Emails to your people show as the name below, sent via AssetMap.">
        <div className="max-w-[24rem] space-y-1.5">
          <Label htmlFor="sender">Sender name</Label>
          <Input id="sender" disabled={!canEdit} value={sender} maxLength={50} placeholder="Acme Bank" onChange={e => setSender(e.target.value)} />
          <p className="text-xs text-muted-foreground">2 to 50 letters, numbers, spaces or . , &amp; ( ) -. Leave empty to use the default.</p>
        </div>
      </Section>

      {canEdit && (
        <div className="flex items-center gap-3">
          <Button onClick={() => void saveWithDetails()} disabled={pending || !dirty || !colorValid}>{pending ? 'Saving…' : 'Save changes'}</Button>
          {dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
        </div>
      )}

      <Section title="Logo" description="PNG, JPEG or WebP, up to 200 KB.">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex h-20 w-40 items-center justify-center rounded-lg border border-border bg-muted">
            {url ? <img key={logoKey} src={url} alt="Current logo" className="max-h-16 max-w-36 object-contain" /> : <span className="text-xs text-muted-foreground">No logo</span>}
          </div>
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <input ref={fileRef} id="logo-file" type="file" accept={LOGO_TYPES.join(',')} className="sr-only" onChange={e => void onFile(e.target.files?.[0])} />
              <Button type="button" variant="outline" disabled={pending} onClick={() => fileRef.current?.click()}><ImageUp /> {url ? 'Replace logo' : 'Upload logo'}</Button>
              {url && <Button type="button" variant="outline" disabled={pending} onClick={() => setRemoving(true)}><Trash2 /> Remove</Button>}
            </div>
          )}
        </div>
        {data.logo && <p className="mt-2 text-xs text-muted-foreground">Updated {formatDateTime(data.logo.updatedAt)}</p>}
      </Section>

      <ConfirmDialog
        open={removing} onOpenChange={setRemoving} title="Remove the logo?"
        description="The console and emails go back to the default AssetMap mark."
        confirmLabel="Remove logo" destructive pending={pending} onConfirm={removeLogo}
      />
    </div>
  )
}

export default function Branding() {
  const canEdit = useCan('org:manage')
  const q = useConsoleQuery(() => api.get<BrandingData>('/branding'))
  return (
    <div>
      <PageHeader title="Branding" description="How your organisation looks in the console and in emails." />
      <QueryView q={q}>
        {(d) => <Editor key={`${d.updatedAt ?? ''}${d.logo?.sha256 ?? ''}`} data={d} canEdit={canEdit} onChanged={q.reload} />}
      </QueryView>
    </div>
  )
}
