import { runHealthChecks, type CheckResult, type CheckStatus } from './checks.js'

// Public status-page data (GET /status): the health checks folded into customer-facing components.
// It says what works, never why: no check names, hosts, counts or error text. Results are cached
// so a public, unauthenticated endpoint cannot be used to load the database.

export type ComponentStatus = 'operational' | 'degraded' | 'outage'
export type OverallStatus = 'operational' | 'degraded' | 'major_outage' | 'maintenance'

interface Component { id: string; name: string; description: string; checks: string[] }

/** Which checks each component depends on. A check missing from a run is ignored. */
export const COMPONENTS: Component[] = [
  {
    id: 'api', name: 'API', description: 'Authenticated /v1 requests: customers, consents, data and results',
    checks: ['database', 'redis', 'schema_version', 'rls_coverage', 'api_key_store', 'tenant_role_confined', 'tenant_db_role'],
  },
  { id: 'console', name: 'Admin console', description: 'Sign-in and console pages', checks: ['database', 'redis', 'schema_version'] },
  { id: 'async_jobs', name: 'Assessments and estate reports', description: 'Asynchronous use-case pack processing', checks: ['database', 'job_queue'] },
  { id: 'statements', name: 'Bank statement analysis', description: 'Statement upload processing and analysis (scanned statements need the OCR engine)', checks: ['database', 'statement_queue', 'statement_ocr'] },
  { id: 'webhooks', name: 'Webhook delivery', description: 'Event notifications to institution endpoints', checks: ['database', 'webhook_queue'] },
]

const CACHE_MS = 30_000

/** Any failing dependency is an outage of the component; any warning degrades it. */
function componentStatus(results: CheckResult[]): ComponentStatus {
  if (results.some(r => r.status === 'fail')) return 'outage'
  if (results.some(r => r.status === 'warn')) return 'degraded'
  return 'operational'
}

export interface StatusPage {
  status: OverallStatus
  components: { id: string; name: string; description: string; status: ComponentStatus }[]
  updatedAt: string
}

export function buildStatus(results: CheckResult[], now = new Date()): StatusPage {
  const byName = new Map(results.map(r => [r.name, r]))
  const components = COMPONENTS.map(c => ({
    id: c.id, name: c.name, description: c.description,
    status: componentStatus(c.checks.map(n => byName.get(n)).filter((r): r is CheckResult => !!r)),
  }))
  const overall: CheckStatus = results.some(r => r.critical && r.status === 'fail') ? 'fail'
    : components.some(c => c.status !== 'operational') ? 'warn' : 'pass'
  return {
    status: overall === 'fail' ? 'major_outage' : overall === 'warn' ? 'degraded' : 'operational',
    components,
    updatedAt: now.toISOString(),
  }
}

let cached: { at: number; page: StatusPage } | null = null
let inflight: Promise<StatusPage> | null = null

/** The current status page, recomputed at most every 30 seconds (concurrent callers share one run). */
export async function currentStatus(): Promise<StatusPage> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.page
  inflight ??= runHealthChecks({ timeoutMs: 3000 })
    .then(r => {
      const page = buildStatus(r.checks)
      cached = { at: Date.now(), page }
      return page
    })
    .finally(() => { inflight = null })
  return inflight
}

export function maintenanceStatus(now = new Date()): StatusPage {
  return {
    status: 'maintenance',
    components: COMPONENTS.map(c => ({ id: c.id, name: c.name, description: c.description, status: 'degraded' as const })),
    updatedAt: now.toISOString(),
  }
}

export function resetStatusCacheForTests(): void {
  cached = null
}

export const STATUS_CACHE_SECONDS = CACHE_MS / 1000
