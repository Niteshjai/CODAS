import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Progress } from '@/components/ui/progress'
import { useConsoleStore } from '../store'
import { api } from '../api'
import {
  CardsSkeleton, EnvBadge, PageHeader, QueryView, Section, formatNumber, formatPaise, useConsoleQuery,
} from '../ui'

interface PlanInfo {
  code: string; name: string; monthlyFeePaise: number
  monthlyApiCalls: number | null; monthlyAssessments: number | null; monthlyEstateReports: number | null; monthlyLlmTokens: number | null
}
interface OverviewData {
  environment: string
  customers: { active: number } | null
  consents: { active: number; expiringIn7Days: number; revokedLast30Days: number } | null
  assessments: { assessmentsLast30Days: number; estateReportsLast30Days: number; inProgress: number; needsReview: number } | null
  keys: { active: number; expiringIn14Days: number } | null
  webhooks: { activeEndpoints: number; disabledEndpoints: number; deadLast7Days: number } | null
  usage: {
    plan: PlanInfo; month: string
    monthToDate: { apiCalls: number; apiErrors: number; assessments: number; estateReports: number; llmTokens: number; vendorCalls: number; vendorCostPaise: number }
    remaining: { apiCalls: number | null; assessments: number | null; estateReports: number | null; llmTokens: number | null }
  } | null
}

function StatCard({ title, value, to, children, warn }: { title: string; value: ReactNode; to: string; children?: ReactNode; warn?: boolean }) {
  return (
    <Link to={to} className="rounded-xl border border-border bg-card p-4 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      <p className="mt-1 text-2xl font-semibold text-foreground">{value}</p>
      <div className={warn ? 'mt-2 text-xs font-medium text-amber-700 dark:text-amber-300' : 'mt-2 text-xs text-muted-foreground'}>{children}</div>
    </Link>
  )
}

function UsageRow({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs">
        <span className="text-foreground">{label}</span>
        <span className="text-muted-foreground">{formatNumber(used)} / {limit === null ? 'unlimited' : formatNumber(limit)}</span>
      </div>
      {limit !== null && <Progress value={pct} aria-label={`${label} used`} />}
    </div>
  )
}

export default function Overview() {
  const environment = useConsoleStore(s => s.environment)
  const q = useConsoleQuery(() => api.get<OverviewData>('/overview'))
  return (
    <div>
      <PageHeader
        title="Overview"
        description="What is happening in this environment."
        actions={<EnvBadge env={environment} />}
      />
      <QueryView q={q} skeleton={<CardsSkeleton count={6} />}>
        {(d) => {
          const none = !d.customers && !d.consents && !d.assessments && !d.keys && !d.webhooks && !d.usage
          return (
            <div className="space-y-6">
              {none && <p className="text-sm text-muted-foreground">Your role has no overview sections. Use the menu to open the pages you can access.</p>}
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {d.customers && <StatCard title="Active customers" value={formatNumber(d.customers.active)} to="/console/customers" />}
                {d.consents && (
                  <StatCard title="Active consents" value={formatNumber(d.consents.active)} to="/console/consents" warn={d.consents.expiringIn7Days > 0}>
                    {formatNumber(d.consents.expiringIn7Days)} expiring in 7 days · {formatNumber(d.consents.revokedLast30Days)} revoked in 30 days
                  </StatCard>
                )}
                {d.assessments && (
                  <StatCard title="Assessments (30 days)" value={formatNumber(d.assessments.assessmentsLast30Days)} to="/console/assessments" warn={d.assessments.needsReview > 0}>
                    {formatNumber(d.assessments.inProgress)} in progress · {formatNumber(d.assessments.needsReview)} need review · {formatNumber(d.assessments.estateReportsLast30Days)} estate reports
                  </StatCard>
                )}
                {d.keys && (
                  <StatCard title="Active API keys" value={formatNumber(d.keys.active)} to="/console/keys" warn={d.keys.expiringIn14Days > 0}>
                    {formatNumber(d.keys.expiringIn14Days)} expiring in 14 days
                  </StatCard>
                )}
                {d.webhooks && (
                  <StatCard title="Webhook endpoints" value={formatNumber(d.webhooks.activeEndpoints)} to="/console/webhooks" warn={d.webhooks.disabledEndpoints > 0 || d.webhooks.deadLast7Days > 0}>
                    {formatNumber(d.webhooks.disabledEndpoints)} disabled · {formatNumber(d.webhooks.deadLast7Days)} failed deliveries in 7 days
                  </StatCard>
                )}
              </div>
              {d.usage && (
                <Section
                  title={`Usage this month (${d.usage.month})`}
                  description={`Plan: ${d.usage.plan.name}`}
                  actions={<Link to="/console/billing" className="text-xs font-medium text-primary underline-offset-4 hover:underline">Usage and billing</Link>}
                >
                  <div className="grid gap-4 md:grid-cols-2">
                    <UsageRow label="API calls" used={d.usage.monthToDate.apiCalls} limit={d.usage.plan.monthlyApiCalls} />
                    <UsageRow label="Assessments" used={d.usage.monthToDate.assessments} limit={d.usage.plan.monthlyAssessments} />
                    <UsageRow label="Estate reports" used={d.usage.monthToDate.estateReports} limit={d.usage.plan.monthlyEstateReports} />
                    <UsageRow label="AI tokens" used={d.usage.monthToDate.llmTokens} limit={d.usage.plan.monthlyLlmTokens} />
                  </div>
                  <p className="mt-4 text-xs text-muted-foreground">
                    {formatNumber(d.usage.monthToDate.apiErrors)} API errors · vendor cost so far {formatPaise(d.usage.monthToDate.vendorCostPaise)}
                  </p>
                </Section>
              )}
            </div>
          )
        }}
      </QueryView>
    </div>
  )
}
