// The institution admin console, mounted at /console/* (outside the consumer app's session
// bootstrap). It talks only to the B2B gateway's /console API; see ADR 0011.
import { useEffect, useState, type ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { ErrorBoundary } from '@/errors/ErrorBoundary'
import { PageLoader } from '@/components/loading/PageLoader'
import { api, type Permission, type SessionSummary } from './api'
import { can, useConsoleStore } from './store'
import { ErrorState, EmptyState } from './ui'
import { StepUpDialog } from './StepUpDialog'
import ConsoleLayout from './ConsoleLayout'
import Login from './pages/Login'
import AcceptInvite from './pages/AcceptInvite'
import Overview from './pages/Overview'
import Keys from './pages/Keys'
import Webhooks from './pages/Webhooks'
import Consents from './pages/Consents'
import Customers from './pages/Customers'
import CustomerDetail from './pages/CustomerDetail'
import Assessments from './pages/Assessments'
import AssessmentDetail from './pages/AssessmentDetail'
import Statements from './pages/Statements'
import StatementDetail from './pages/StatementDetail'
import StatementReviewStats from './pages/StatementReviewStats'
import Billing from './pages/Billing'
import Audit from './pages/Audit'
import Team from './pages/Team'
import Branding from './pages/Branding'
import Account from './pages/Account'

/** Loads the session once per page load; sends signed-out members to the sign-in page. */
function RequireSession({ children }: { children: ReactNode }) {
  const status = useConsoleStore(s => s.status)
  const setSummary = useConsoleStore(s => s.setSummary)
  const location = useLocation()
  const [error, setError] = useState<unknown>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (status !== 'unknown') return
    let live = true
    setError(null)
    api.get<SessionSummary>('/session').then(
      s => { if (live) setSummary(s) },
      e => { if (live && (e as { status?: number }).status !== 401) setError(e) },
    )
    return () => { live = false }
  }, [status, setSummary, attempt])

  if (status === 'signed-out') return <Navigate to="/console/login" replace state={{ from: location.pathname + location.search }} />
  if (status === 'unknown') {
    if (error) return <div className="mx-auto max-w-[32rem] px-4 py-16"><ErrorState error={error} onRetry={() => setAttempt(a => a + 1)} /></div>
    return <PageLoader message="Loading console…" fullPage />
  }
  return <>{children}</>
}

/** Hides a page from roles that cannot use it (the gateway refuses the calls anyway). */
function Gate({ permission, children }: { permission: Permission[]; children: ReactNode }) {
  const perms = useConsoleStore(s => s.summary?.member.permissions)
  if (!can(perms, permission)) {
    return <EmptyState title="Your role can’t open this page" description="Ask an owner or admin of your organisation if you need access." />
  }
  return <>{children}</>
}

export default function ConsoleApp() {
  return (
    <ErrorBoundary context="console">
      <Routes>
        <Route path="login" element={<Login />} />
        <Route path="accept-invite" element={<AcceptInvite />} />
        <Route element={<RequireSession><ConsoleLayout /></RequireSession>}>
          <Route index element={<Navigate to="overview" replace />} />
          <Route path="overview" element={<Overview />} />
          <Route path="keys" element={<Gate permission={['keys:manage']}><Keys /></Gate>} />
          <Route path="webhooks" element={<Gate permission={['webhooks:manage']}><Webhooks /></Gate>} />
          <Route path="consents" element={<Gate permission={['consents:read']}><Consents /></Gate>} />
          <Route path="customers" element={<Gate permission={['customers:read']}><Customers /></Gate>} />
          <Route path="customers/:id" element={<Gate permission={['customers:read']}><CustomerDetail /></Gate>} />
          <Route path="assessments" element={<Gate permission={['assessments:read']}><Assessments /></Gate>} />
          <Route path="assessments/:id" element={<Gate permission={['assessments:read']}><AssessmentDetail /></Gate>} />
          <Route path="statements" element={<Gate permission={['statements:view']}><Statements /></Gate>} />
          <Route path="statements/:id" element={<Gate permission={['statements:view']}><StatementDetail /></Gate>} />
          <Route path="statement-review-stats" element={<Gate permission={['statements:view']}><StatementReviewStats /></Gate>} />
          <Route path="billing" element={<Gate permission={['billing:read']}><Billing /></Gate>} />
          <Route path="audit" element={<Gate permission={['audit:read']}><Audit /></Gate>} />
          <Route path="team" element={<Team />} />
          <Route path="branding" element={<Branding />} />
          <Route path="account" element={<Account />} />
          <Route path="*" element={<EmptyState title="Page not found" description="Use the menu to find what you need." />} />
        </Route>
      </Routes>
      <StepUpDialog />
    </ErrorBoundary>
  )
}
