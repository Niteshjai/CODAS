import { useState, type CSSProperties } from 'react'
import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import { LogOut, Menu } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { ThemeToggle } from '@/components/ui/ThemeToggle'
import { cn } from '@/lib/utils'
import { api, errorMessage, logoUrl, type Environment } from './api'
import { can, useConsoleStore } from './store'
import { NAV } from './nav'

function OrgMark() {
  const summary = useConsoleStore(s => s.summary)!
  const logo = logoUrl(summary.branding)
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {logo
        ? <img src={logo} alt="" className="h-8 w-8 shrink-0 rounded-md object-contain" />
        : <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary text-sm font-semibold text-primary-foreground">{summary.organization.name.slice(0, 1).toUpperCase()}</div>}
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-foreground" title={summary.organization.name}>{summary.organization.name}</p>
        <p className="text-xs text-muted-foreground">AssetMap console</p>
      </div>
    </div>
  )
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const perms = useConsoleStore(s => s.summary?.member.permissions)
  return (
    <nav aria-label="Console" className="flex flex-col gap-0.5">
      {NAV.filter(n => can(perms, n.permission)).map(n => (
        <NavLink
          key={n.path} to={`/console/${n.path}`} onClick={onNavigate}
          className={({ isActive }) => cn(
            'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors',
            isActive ? 'bg-primary/10 font-medium text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
          )}
        >
          <n.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
          {n.label}
        </NavLink>
      ))}
    </nav>
  )
}

export function EnvironmentSwitch() {
  const env = useConsoleStore(s => s.environment)
  const setEnv = useConsoleStore(s => s.setEnvironment)
  const available = useConsoleStore(s => s.summary?.organization.environments)
  const options: { value: Environment; label: string }[] = [{ value: 'sandbox', label: 'Sandbox' }, { value: 'production', label: 'Production' }]
  return (
    <div role="radiogroup" aria-label="Environment" className="inline-flex rounded-full border border-border bg-muted p-0.5">
      {options.map(o => {
        const disabled = !available?.[o.value]
        const active = env === o.value
        return (
          <button
            key={o.value} type="button" role="radio" aria-checked={active} disabled={disabled}
            title={disabled ? (o.value === 'production' ? 'Production is not enabled for your organisation yet' : 'Unavailable while the organisation is suspended') : undefined}
            onClick={() => setEnv(o.value)}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
              active ? (o.value === 'production' ? 'bg-red-600 text-white' : 'bg-background text-foreground shadow-sm') : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

export default function ConsoleLayout() {
  const summary = useConsoleStore(s => s.summary)!
  const env = useConsoleStore(s => s.environment)
  const signedOut = useConsoleStore(s => s.signedOut)
  const navigate = useNavigate()
  const [menuOpen, setMenuOpen] = useState(false)

  // White-label: the organisation's colour drives primary buttons and accents in the console.
  // The gateway only accepts colours with enough contrast against both themes' backgrounds.
  // (index.css resolves --color-* at :root, so the utility variables are overridden directly.)
  const brand = summary.branding.primaryColor
  const fg = summary.branding.primaryForeground ?? '#ffffff'
  const style = brand
    ? ({ '--primary': brand, '--primary-foreground': fg, '--ring': brand, '--color-primary': brand, '--color-primary-foreground': fg, '--color-ring': brand } as CSSProperties)
    : undefined

  async function signOut() {
    try {
      await api.post('/logout')
    } catch (e) {
      toast.error(errorMessage(e))
    }
    signedOut(null)
    navigate('/console/login', { replace: true })
  }

  return (
    <div className="min-h-screen bg-background text-foreground" style={style}>
      <a href="#console-main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-background focus:px-3 focus:py-2">Skip to content</a>
      <aside className="fixed inset-y-0 left-0 hidden w-60 flex-col border-r border-border bg-sidebar px-3 py-4 lg:flex">
        <div className="px-1"><OrgMark /></div>
        <div className="mt-6 flex-1 overflow-y-auto"><NavLinks /></div>
        <p className="px-2 text-[11px] text-muted-foreground">{summary.member.email} · {summary.member.role}</p>
      </aside>

      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="w-64 bg-sidebar p-4">
          <SheetHeader className="mb-4 p-0 text-left">
            <SheetTitle className="sr-only">Console menu</SheetTitle>
            <SheetDescription className="sr-only">Pages available to your role</SheetDescription>
            <OrgMark />
          </SheetHeader>
          <NavLinks onNavigate={() => setMenuOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className="lg:pl-60">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-border bg-background/95 px-4 backdrop-blur sm:px-6">
          <Button variant="ghost" size="icon" className="lg:hidden" aria-label="Open menu" onClick={() => setMenuOpen(true)}><Menu /></Button>
          <div className="lg:hidden"><span className="text-sm font-semibold">{summary.organization.name}</span></div>
          <div className="ml-auto flex items-center gap-2 sm:gap-3">
            <EnvironmentSwitch />
            <ThemeToggle size="sm" />
            <Button variant="ghost" size="sm" onClick={signOut} aria-label="Sign out"><LogOut /><span className="hidden sm:inline">Sign out</span></Button>
          </div>
        </header>
        {env === 'production' && (
          <div role="status" className="border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-center text-xs font-medium text-red-700 sm:px-6 dark:text-red-300">
            You are working in production: changes affect live customers and are billed.
          </div>
        )}
        {summary.organization.status !== 'active' && (
          <div role="status" className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-center text-xs text-amber-800 sm:px-6 dark:text-amber-200">
            Organisation status: {summary.organization.status.replace(/_/g, ' ')}. {summary.organization.status === 'pending_review' ? 'Sandbox is available while AssetMap reviews your organisation.' : 'Contact AssetMap support.'}
          </div>
        )}
        <main id="console-main" className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
