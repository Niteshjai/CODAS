// Shared building blocks for console pages: data loading, page chrome, empty/error/loading states,
// confirmations and small formatters. Pages should use these instead of re-implementing them.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Check, Copy, Inbox, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { cn } from '@/lib/utils'
import { errorMessage, type Page } from './api'
import { useConsoleStore } from './store'

// ── Data loading ───────────────────────────────────────────────────────────────────────────────

export interface Query<T> { data: T | undefined; error: unknown; loading: boolean; reload: () => void }

/**
 * Loads `fn` on mount and whenever `deps` or the console environment change. Stale responses
 * (from an earlier environment or filter) are ignored.
 */
export function useConsoleQuery<T>(fn: () => Promise<T>, deps: readonly unknown[] = []): Query<T> {
  const environment = useConsoleStore(s => s.environment)
  const [state, setState] = useState<{ data?: T; error: unknown; loading: boolean }>({ error: null, loading: true })
  const [tick, setTick] = useState(0)
  const fnRef = useRef(fn)
  fnRef.current = fn
  useEffect(() => {
    let live = true
    setState(s => ({ ...s, loading: true, error: null }))
    fnRef.current().then(
      data => { if (live) setState({ data, error: null, loading: false }) },
      error => { if (live) setState({ data: undefined, error, loading: false }) },
    )
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environment, tick, ...deps])
  const reload = useCallback(() => setTick(t => t + 1), [])
  return { data: state.data, error: state.error, loading: state.loading, reload }
}

export interface CursorList<T> {
  items: T[]; loading: boolean; loadingMore: boolean; error: unknown; hasMore: boolean
  loadMore: () => void; reload: () => void
}

/** A keyset-paginated list ("Load more"), reset when `deps` or the environment change. */
export function useCursorList<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>, deps: readonly unknown[] = []): CursorList<T> {
  const environment = useConsoleStore(s => s.environment)
  const [items, setItems] = useState<T[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  const gen = useRef(0)
  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage

  useEffect(() => {
    const g = ++gen.current
    setLoading(true); setError(null); setItems([]); setCursor(null)
    fetchRef.current(undefined).then(
      p => { if (g === gen.current) { setItems(p.items); setCursor(p.nextCursor); setLoading(false) } },
      e => { if (g === gen.current) { setError(e); setLoading(false) } },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environment, tick, ...deps])

  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return
    const g = gen.current
    setLoadingMore(true)
    fetchRef.current(cursor).then(
      p => { if (g === gen.current) { setItems(prev => [...prev, ...p.items]); setCursor(p.nextCursor) } },
      e => { if (g === gen.current) toast.error(errorMessage(e)) },
    ).finally(() => { if (g === gen.current) setLoadingMore(false) })
  }, [cursor, loadingMore])

  return { items, loading, loadingMore, error, hasMore: !!cursor, loadMore, reload: () => setTick(t => t + 1) }
}

/** Runs an action with a pending flag and toasts; returns whether it succeeded. */
export function useAction() {
  const [pending, setPending] = useState(false)
  const run = useCallback(async (fn: () => Promise<unknown>, success?: string): Promise<boolean> => {
    setPending(true)
    try {
      await fn()
      if (success) toast.success(success)
      return true
    } catch (e) {
      // A cancelled step-up is the member's choice, not an error worth shouting about
      if ((e as { code?: string })?.code === 'STEP_UP_CANCELLED') toast.message(errorMessage(e))
      else toast.error(errorMessage(e))
      return false
    } finally {
      setPending(false)
    }
  }, [])
  return { pending, run }
}

// ── Page chrome and states ────────────────────────────────────────────────────────────────────

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  )
}

export function Section({ title, description, actions, children, className }: { title?: string; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('rounded-xl border border-border bg-card p-4 sm:p-5', className)}>
      {(title || actions) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
          <div>
            {title && <h2 className="text-sm font-semibold text-foreground">{title}</h2>}
            {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  )
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-6 py-10 text-center">
      <AlertTriangle className="h-6 w-6 text-destructive" aria-hidden="true" />
      <p className="max-w-[28rem] text-sm text-foreground">{errorMessage(error)}</p>
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry}><RefreshCw /> Try again</Button>
      )}
    </div>
  )
}

export function EmptyState({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-6 py-12 text-center">
      <Inbox className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="max-w-[28rem] text-sm text-muted-foreground">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

export function TableSkeleton({ rows = 5, cols = 4 }: { rows?: number; cols?: number }) {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="flex gap-3">
          {Array.from({ length: cols }, (_, c) => <Skeleton key={c} className="h-8 flex-1" />)}
        </div>
      ))}
    </div>
  )
}

export function CardsSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }, (_, i) => <Skeleton key={i} className="h-28 rounded-xl" />)}
    </div>
  )
}

/** Renders loading / error / content for a query. */
export function QueryView<T>({ q, skeleton, children }: { q: Query<T>; skeleton?: ReactNode; children: (data: T) => ReactNode }) {
  if (q.loading && q.data === undefined) return <>{skeleton ?? <TableSkeleton />}</>
  if (q.error) return <ErrorState error={q.error} onRetry={q.reload} />
  if (q.data === undefined) return null
  return <>{children(q.data)}</>
}

export function LoadMore({ list }: { list: CursorList<unknown> }) {
  if (!list.hasMore) return null
  return (
    <div className="mt-4 flex justify-center">
      <Button variant="outline" size="sm" onClick={list.loadMore} disabled={list.loadingMore}>
        {list.loadingMore ? 'Loading…' : 'Load more'}
      </Button>
    </div>
  )
}

// ── Small pieces ──────────────────────────────────────────────────────────────────────────────

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      type="button" variant="outline" size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setDone(true)
          setTimeout(() => setDone(false), 1500)
        } catch {
          toast.error('Could not copy. Select the text and copy it manually.')
        }
      }}
    >
      {done ? <Check /> : <Copy />} {done ? 'Copied' : label}
    </Button>
  )
}

/** A value shown once (a new API key, a webhook secret, recovery codes). */
export function SecretReveal({ title, value, note }: { title: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
      <p className="text-xs font-semibold text-foreground">{title}</p>
      <code data-testid="secret-value" className="mt-2 block break-all rounded bg-background px-2 py-1.5 font-mono text-xs text-foreground">{value}</code>
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{note ?? 'Shown once. Store it somewhere safe now.'}</p>
        <CopyButton value={value} />
      </div>
    </div>
  )
}

export function ConfirmDialog({
  open, onOpenChange, title, description, confirmLabel = 'Confirm', destructive, pending, onConfirm, children,
}: {
  open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: ReactNode; confirmLabel?: string
  destructive?: boolean; pending?: boolean; onConfirm: () => void; children?: ReactNode
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            className={destructive ? 'bg-destructive text-white hover:bg-destructive/90' : undefined}
            onClick={(e) => { e.preventDefault(); onConfirm() }}
          >
            {pending ? 'Working…' : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const TONES = {
  green: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  red: 'bg-red-500/15 text-red-700 dark:text-red-300',
  blue: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  grey: 'bg-muted text-muted-foreground',
} as const
export type Tone = keyof typeof TONES

/** A status pill. Pass a tone, or let common status words pick one. */
export function StatusPill({ status, tone }: { status: string; tone?: Tone }) {
  const t: Tone = tone ?? (
    /^(active|succeeded|delivered|completed|granted|paid|healthy|ok|enabled|valid)$/i.test(status) ? 'green'
      : /^(pending|queued|retrying|in_progress|running|paused|pending_review|needs_review|draft)$/i.test(status) ? 'amber'
        : /^(revoked|failed|expired|disabled|suspended|rejected|dead|error|locked)$/i.test(status) ? 'red'
          : 'grey')
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', TONES[t])}>{status.replace(/_/g, ' ')}</span>
}

const dtf = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
const df = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' })

export function formatDateTime(v: string | null | undefined): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : dtf.format(d)
}

export function formatDate(v: string | null | undefined): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : df.format(d)
}

export function formatNumber(n: number | null | undefined): string {
  return typeof n === 'number' ? n.toLocaleString('en-IN') : '—'
}

/** Paise to rupees, e.g. 123456 -> "₹1,234.56". */
export function formatPaise(p: number | null | undefined): string {
  if (typeof p !== 'number') return '—'
  return (p / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR' })
}

/** First 8 characters of a UUID; other identifiers (operator names) are shown whole. */
export function shortId(id: string | null | undefined): string {
  if (!id) return '—'
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 8) : id
}

/** Visible environment marker, so nobody mistakes production for sandbox. */
export function EnvBadge({ env }: { env: string }) {
  return env === 'production'
    ? <span className="inline-flex items-center rounded-full bg-red-500/15 px-2 py-0.5 text-xs font-semibold text-red-700 dark:text-red-300">Production</span>
    : <span className="inline-flex items-center rounded-full bg-sky-500/15 px-2 py-0.5 text-xs font-semibold text-sky-700 dark:text-sky-300">Sandbox</span>
}
