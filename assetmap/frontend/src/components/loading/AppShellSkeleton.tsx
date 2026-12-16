/**
 * Page-shaped placeholders for slow connections: shown while the session is checked
 * (ProtectedRoute) and while a page's first data loads, so the layout appears at once
 * instead of a blank screen or a spinner.
 */

/** A grey bar or block on the dashboard's metallic background. */
function Bar({ className = '' }: { className?: string }) {
  return <div aria-hidden="true" className={`rounded-full bg-zinc-900/[0.08] dark:bg-white/[0.09] ${className}`} />;
}

/** A card outline matching the dashboard's cards. */
function Card({ className = '', children }: { className?: string; children?: React.ReactNode }) {
  return (
    <div aria-hidden="true" className={`rounded-[24px] bg-white/45 ring-1 ring-zinc-300/70 p-6 dark:bg-white/[0.035] dark:ring-white/[0.08] ${className}`}>
      {children}
    </div>
  );
}

const pulse = 'animate-pulse motion-reduce:animate-none';

/** The overview's stat cards (also used inside the dashboard while its data loads). */
export function OverviewCardsSkeleton() {
  return (
    <div className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-6 items-start ${pulse}`}>
      <Card className="min-h-[220px] flex flex-col justify-between">
        <Bar className="h-3 w-40" />
        <div className="space-y-3"><Bar className="h-10 w-48" /><Bar className="h-3 w-28" /></div>
      </Card>
      <Card className="min-h-[220px] flex flex-col justify-between">
        <Bar className="h-3 w-32" />
        <div className="flex gap-2">{[0, 1, 2, 3].map((i) => <Bar key={i} className="size-9" />)}</div>
        <Bar className="h-3 w-24" />
      </Card>
      <Card className="min-h-[220px] md:col-span-2 lg:col-span-1 lg:row-span-2 lg:min-h-[460px] space-y-4">
        <Bar className="h-3 w-36" />
        <Bar className="h-24 w-full !rounded-2xl" />
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center gap-3"><Bar className="size-8" /><Bar className="h-3 flex-1" /><Bar className="h-3 w-14" /></div>
        ))}
      </Card>
      <Card className="min-h-[140px] space-y-3"><Bar className="h-3 w-28" /><Bar className="h-8 w-40" /><Bar className="h-3 w-3/4" /></Card>
      <Card className="min-h-[220px] space-y-3"><Bar className="h-3 w-32" /><Bar className="h-28 w-full !rounded-2xl" /></Card>
    </div>
  );
}

/** Placeholder numbers for the dashboard's top-bar KPIs (net worth, accounts). */
export function KpiSkeleton() {
  return (
    <div aria-hidden="true" className={`flex items-center gap-4 ${pulse}`}>
      <div className="flex items-end gap-2"><Bar className="h-9 w-36 !rounded-xl" /><div className="space-y-1.5"><Bar className="h-2 w-16" /><Bar className="h-2 w-10" /></div></div>
      <div className="h-10 w-px bg-zinc-300/70 dark:bg-zinc-600/70" />
      <div className="flex items-end gap-2"><Bar className="h-9 w-10 !rounded-xl" /><div className="space-y-1.5"><Bar className="h-2 w-14" /><Bar className="h-2 w-10" /></div></div>
    </div>
  );
}

/** Property tab while records and consents load (instead of a "provide consent" prompt). */
export function PropertyTabSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading properties" className={pulse}>
      <div className="flex items-center justify-between mb-4"><Bar className="h-6 w-48" /><Bar className="h-8 w-44" /></div>
      <Card className="h-[320px] !p-0 overflow-hidden"><div className="size-full bg-zinc-900/[0.04] dark:bg-white/[0.03]" /></Card>
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        {[0, 1].map((i) => <Card key={i} className="space-y-3"><Bar className="h-4 w-40" /><Bar className="h-3 w-56" /><Bar className="h-3 w-24" /></Card>)}
      </div>
      <span className="sr-only">Loading properties…</span>
    </div>
  );
}

/** The whole dashboard (sidebar rail, top bar, heading, cards) before the session is known. */
export function DashboardShellSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading your dashboard"
      className="min-h-screen bg-[linear-gradient(145deg,#e4e4e7_0%,#d4d4d8_30%,#a1a1aa_60%,#d4d4d8_80%,#71717a_100%)] dark:bg-[linear-gradient(to_bottom_right,#0F1117,#151825,#0F1117)]"
    >
      <div className={`flex ${pulse}`}>
        {/* Collapsed sidebar rail */}
        <div aria-hidden="true" className="hidden md:flex fixed left-2 top-4 h-[calc(100vh-32px)] w-16 flex-col items-center gap-2 pt-4">
          <Bar className="size-9 !rounded-xl" />
          <Bar className="size-8 !rounded-lg" />
          <div className="my-2 h-px w-8 bg-zinc-900/10 dark:bg-white/10" />
          {Array.from({ length: 11 }, (_, i) => <Bar key={i} className="size-10 !rounded-xl opacity-70" />)}
        </div>

        <div className="flex-1 min-w-0 px-4 sm:px-6 md:px-10 md:ml-[76px] pt-2 md:pt-4 pb-10">
          {/* Top bar */}
          <div aria-hidden="true" className="flex items-center justify-between gap-3 mb-8 min-h-[48px]">
            <div className="flex flex-1 md:flex-none items-center gap-2.5">
              <Bar className="size-9 !rounded-xl md:hidden" />
              <div className="h-10 flex-1 md:w-[340px] rounded-full bg-zinc-900/80 dark:bg-black/40" />
            </div>
            <div className="flex items-center gap-3">
              <div className="hidden xl:block"><KpiSkeleton /></div>
              <Bar className="size-10" />
              <Bar className="h-10 w-10 sm:w-28" />
            </div>
          </div>

          {/* Heading and report button */}
          <div aria-hidden="true" className="flex flex-wrap items-center justify-between gap-4 mb-8">
            <Bar className="h-12 sm:h-14 w-64 sm:w-96 !rounded-2xl" />
            <Bar className="h-10 w-full sm:w-52" />
          </div>

          <OverviewCardsSkeleton />
        </div>
      </div>
      <span className="sr-only">Loading your dashboard…</span>
    </div>
  );
}

/** Any other signed-in page: back link, title, and a couple of cards. */
export function PageSkeleton({ label = 'Loading page' }: { label?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="page-gradient-bg min-h-screen px-4 py-6 md:px-8">
      <div className={`mx-auto max-w-3xl ${pulse}`}>
        <Bar className="h-8 w-24 mb-10" />
        <div aria-hidden="true" className="flex flex-col items-center gap-3 mb-10">
          <Bar className="h-8 w-64 !rounded-xl" />
          <Bar className="h-3 w-80 max-w-full" />
        </div>
        <div aria-hidden="true" className="space-y-5">
          <Card className="space-y-4"><Bar className="h-4 w-40" /><Bar className="h-3 w-full" /><Bar className="h-3 w-5/6" /><Bar className="h-10 w-full !rounded-xl" /></Card>
          <Card className="space-y-4"><Bar className="h-4 w-32" />{[0, 1, 2].map((i) => <div key={i} className="flex items-center gap-3"><Bar className="size-9" /><Bar className="h-3 flex-1" /></div>)}</Card>
        </div>
      </div>
      <span className="sr-only">{label}…</span>
    </div>
  );
}

/** Picks the skeleton that matches the page being opened. */
export function RouteSkeleton({ pathname }: { pathname: string }) {
  return pathname === '/dashboard' ? <DashboardShellSkeleton /> : <PageSkeleton />;
}
