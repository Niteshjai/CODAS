import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Download } from 'lucide-react'
import { api, downloadFile } from '../api'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { CardsSkeleton, PageHeader, QueryView, Section, StatusPill, TableSkeleton, formatNumber, formatPaise, useAction, useConsoleQuery } from '../ui'

interface Plan {
  code: string; name: string; monthlyFeePaise: number; overageRule: 'hard_cap' | 'bill'
  monthlyApiCalls: number | null; monthlyAssessments: number | null; monthlyEstateReports: number | null; monthlyLlmTokens: number | null
  perKeyPerMinute: number; perOrgPerMinute: number; dailyQuota: number; hasOverrides: boolean
  overage: { per1000CallsPaise: number; perAssessmentPaise: number; perEstateReportPaise: number; per1000TokensPaise: number }
}
interface PlanSummary {
  plan: Plan; month: string
  monthToDate: { apiCalls: number; apiErrors: number; assessments: number; estateReports: number; llmTokens: number; vendorCalls: number; vendorCostPaise: number }
  remaining: Record<string, number | null>
}
interface Line { code: string; description: string; unit: string; used: number | null; included: number | null; billable: number | null; unitPricePaise: number | null; amountPaise: number }
interface Statement {
  month: string; status: 'provisional' | 'final'; environment: string; plan: { name: string; overageRule: string }; currency: string
  lines: Line[]; subtotalPaise: number; taxNote: string; generatedAt: string
  usage: {
    apiCallsByOperation: { operation: string; calls: number; errors: number }[]
    llmTokensByModel: { model: string; tokens: number }[]
    vendorCallsByVendor: { vendor: string; calls: number; costPaise: number }[]
  }
}

const selectCls = 'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'

/** The last n months by the IST calendar, which is how the gateway bills (not the browser's clock). */
function lastMonths(n: number): string[] {
  const ist = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).formatToParts(new Date())
  const year = Number(ist.find(p => p.type === 'year')?.value)
  const month = Number(ist.find(p => p.type === 'month')?.value) - 1
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.UTC(year, month - i, 1))
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  })
}
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })

function UsageBar({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const pct = limit === null ? 0 : limit === 0 ? (used > 0 ? 100 : 0) : Math.min(100, (used / limit) * 100)
  const over = limit !== null && used > limit
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-sm">
        <span className="text-foreground">{label}</span>
        <span className="text-xs text-muted-foreground">{formatNumber(used)} of {limit === null ? 'unlimited' : formatNumber(limit)}</span>
      </div>
      <div
        role="progressbar" aria-label={`${label} used`} aria-valuemin={0} aria-valuemax={limit ?? undefined} aria-valuenow={used}
        className="h-2 overflow-hidden rounded-full bg-muted"
      >
        {limit !== null && <div className={cn('h-full rounded-full', over ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-primary')} style={{ width: `${pct}%` }} />}
      </div>
    </div>
  )
}

function PlanSection() {
  const q = useConsoleQuery(() => api.get<PlanSummary>('/billing/plan'))
  return (
    <QueryView q={q} skeleton={<CardsSkeleton count={2} />}>
      {s => {
        const p = s.plan, u = s.monthToDate
        const overage = p.overageRule === 'bill'
          ? 'Usage above the allowance is billed at the overage rates.'
          : 'Usage above the allowance is blocked (hard cap) rather than billed.'
        return (
          <div className="grid gap-4 lg:grid-cols-2">
            <Section title={`${p.name} plan`} description={`Usage so far in ${monthLabel(s.month)} (IST calendar month)`} actions={<StatusPill status={p.overageRule === 'bill' ? 'overage billed' : 'hard cap'} tone={p.overageRule === 'bill' ? 'blue' : 'grey'} />}>
              <div className="space-y-4">
                <UsageBar label="API calls" used={u.apiCalls} limit={p.monthlyApiCalls} />
                <UsageBar label="Lending assessments" used={u.assessments} limit={p.monthlyAssessments} />
                <UsageBar label="Estate reports" used={u.estateReports} limit={p.monthlyEstateReports} />
                <UsageBar label="AI narrative tokens" used={u.llmTokens} limit={p.monthlyLlmTokens} />
              </div>
              <p className="mt-4 text-xs text-muted-foreground">{overage}</p>
            </Section>
            <Section title="Plan details">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted-foreground">Monthly fee</dt><dd>{formatPaise(p.monthlyFeePaise)}</dd>
                <dt className="text-muted-foreground">Rate limit</dt><dd>{formatNumber(p.perKeyPerMinute)} / min per key, {formatNumber(p.perOrgPerMinute)} / min per org</dd>
                <dt className="text-muted-foreground">Daily quota</dt><dd>{formatNumber(p.dailyQuota)} calls</dd>
                <dt className="text-muted-foreground">API errors this month</dt><dd>{formatNumber(u.apiErrors)} (not billed)</dd>
                <dt className="text-muted-foreground">Vendor calls</dt><dd>{formatNumber(u.vendorCalls)} · {formatPaise(u.vendorCostPaise)} at cost</dd>
                {p.overageRule === 'bill' && <>
                  <dt className="text-muted-foreground">Overage rates</dt>
                  <dd className="text-xs">{formatPaise(p.overage.per1000CallsPaise)} / 1,000 calls · {formatPaise(p.overage.perAssessmentPaise)} / assessment · {formatPaise(p.overage.perEstateReportPaise)} / estate report · {formatPaise(p.overage.per1000TokensPaise)} / 1,000 tokens</dd>
                </>}
              </dl>
              {p.hasOverrides && <p className="mt-3 text-xs text-muted-foreground">Your organisation has custom limits that override the standard plan.</p>}
            </Section>
          </div>
        )
      }}
    </QueryView>
  )
}

export default function Billing() {
  const months = useMemo(() => lastMonths(12), [])
  const [params, setParams] = useSearchParams()
  const requested = params.get('month')
  const month = requested && months.includes(requested) ? requested : months[0]
  const q = useConsoleQuery(() => api.get<Statement>('/billing/statement', { month }), [month])
  const dl = useAction()
  const [busy, setBusy] = useState<string | null>(null)

  const download = async (format: 'csv' | 'pdf') => {
    setBusy(format)
    await dl.run(() => downloadFile('/billing/statement', { month, format }, `statement-${month}.${format}`))
    setBusy(null)
  }

  return (
    <div>
      <PageHeader title="Usage and billing" description="Your plan, this month's usage and monthly statements for the selected environment." />
      <div className="mb-6 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-foreground">
        Prices shown here are placeholders and are not final. Statements are pre-tax: GST is added on the invoice.
      </div>
      <PlanSection />

      <Section
        className="mt-6" title="Monthly statement"
        actions={
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-1.5">
              <Label htmlFor="stmt-month" className="sr-only">Month</Label>
              <select id="stmt-month" className={selectCls} value={month} onChange={e => setParams(e.target.value === months[0] ? {} : { month: e.target.value }, { replace: true })}>
                {months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </div>
            <Button variant="outline" size="sm" disabled={!!busy} onClick={() => download('csv')}><Download /> {busy === 'csv' ? 'Preparing…' : 'CSV'}</Button>
            <Button variant="outline" size="sm" disabled={!!busy} onClick={() => download('pdf')}><Download /> {busy === 'pdf' ? 'Preparing…' : 'PDF'}</Button>
          </div>
        }
      >
        <QueryView q={q} skeleton={<TableSkeleton cols={5} />}>
          {s => (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <StatusPill status={s.status} tone={s.status === 'final' ? 'green' : 'amber'} />
                <span>{s.plan.name} plan, current plan applied to the whole month (no proration)</span>
              </div>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Item</TableHead><TableHead className="text-right">Used</TableHead><TableHead className="text-right">Included</TableHead>
                      <TableHead className="text-right">Billable</TableHead><TableHead className="text-right">Unit price</TableHead><TableHead className="text-right">Amount</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {s.lines.map(l => (
                      <TableRow key={l.code}>
                        <TableCell>{l.description}<div className="text-xs text-muted-foreground">{l.unit}</div></TableCell>
                        <TableCell className="text-right">{l.used === null ? '—' : formatNumber(l.used)}</TableCell>
                        <TableCell className="text-right">{l.included === null ? '—' : formatNumber(l.included)}</TableCell>
                        <TableCell className="text-right">{l.billable === null ? '—' : formatNumber(l.billable)}</TableCell>
                        <TableCell className="text-right">{l.unitPricePaise === null ? '—' : formatPaise(l.unitPricePaise)}</TableCell>
                        <TableCell className="text-right font-medium">{formatPaise(l.amountPaise)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableFooter>
                    <TableRow>
                      <TableCell colSpan={5}>Subtotal <span className="text-xs font-normal text-muted-foreground">{s.taxNote}</span></TableCell>
                      <TableCell className="text-right font-semibold">{formatPaise(s.subtotalPaise)}</TableCell>
                    </TableRow>
                  </TableFooter>
                </Table>
              </div>
              {s.usage.apiCallsByOperation.length > 0 && (
                <div>
                  <h3 className="mb-2 text-xs font-semibold text-foreground">API calls by operation</h3>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader><TableRow><TableHead>Operation</TableHead><TableHead className="text-right">Calls</TableHead><TableHead className="text-right">Errors</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {s.usage.apiCallsByOperation.map(o => (
                          <TableRow key={o.operation}><TableCell className="font-mono text-xs">{o.operation}</TableCell><TableCell className="text-right">{formatNumber(o.calls)}</TableCell><TableCell className="text-right">{formatNumber(o.errors)}</TableCell></TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
              {s.usage.vendorCallsByVendor.length > 0 && (
                <div>
                  <h3 className="mb-2 text-xs font-semibold text-foreground">Third-party data by vendor</h3>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader><TableRow><TableHead>Vendor</TableHead><TableHead className="text-right">Calls</TableHead><TableHead className="text-right">Cost</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {s.usage.vendorCallsByVendor.map(v => (
                          <TableRow key={v.vendor}><TableCell>{v.vendor}</TableCell><TableCell className="text-right">{formatNumber(v.calls)}</TableCell><TableCell className="text-right">{formatPaise(v.costPaise)}</TableCell></TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </div>
          )}
        </QueryView>
      </Section>
    </div>
  )
}
