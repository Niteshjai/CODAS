// Health-check registry shared by the /health endpoint and `npm run health-check`.
// Each phase of the institution platform registers its own checks here (API key store, webhook
// queue depth, row-level security coverage, audit-chain integrity, ...).
//
// - critical: a failure makes the service unhealthy (HTTP 503, CLI exit code 1)
// - non-critical: reported as a warning; the service keeps serving

export type CheckStatus = 'pass' | 'warn' | 'fail'

export interface HealthCheck {
  name: string
  critical: boolean
  /** Shown by the CLI only, never by the public endpoint */
  description: string
  run: () => Promise<{ status: CheckStatus; detail?: string }>
}

export interface CheckResult {
  name: string
  critical: boolean
  status: CheckStatus
  durationMs: number
  detail?: string
}

export interface HealthReport {
  status: CheckStatus
  checks: CheckResult[]
}

const registry = new Map<string, HealthCheck>()
const DEFAULT_TIMEOUT_MS = 3000

export function registerHealthCheck(check: HealthCheck): void {
  registry.set(check.name, check)
}

export function listHealthChecks(): HealthCheck[] {
  return [...registry.values()]
}

async function runOne(check: HealthCheck, timeoutMs: number): Promise<CheckResult> {
  const start = Date.now()
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
    })
    const r = await Promise.race([check.run(), timeout])
    return { name: check.name, critical: check.critical, status: r.status, detail: r.detail, durationMs: Date.now() - start }
  } catch (err) {
    return {
      name: check.name, critical: check.critical, status: 'fail',
      detail: (err as Error).message, durationMs: Date.now() - start,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Overall status: fail if any critical check fails; warn if anything else is not passing. */
export function summarise(checks: CheckResult[]): CheckStatus {
  if (checks.some(c => c.critical && c.status === 'fail')) return 'fail'
  if (checks.some(c => c.status !== 'pass')) return 'warn'
  return 'pass'
}

export async function runHealthChecks(opts: { criticalOnly?: boolean; timeoutMs?: number; checks?: HealthCheck[] } = {}): Promise<HealthReport> {
  const selected = (opts.checks ?? listHealthChecks()).filter(c => !opts.criticalOnly || c.critical)
  const checks = await Promise.all(selected.map(c => runOne(c, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)))
  return { status: summarise(checks), checks }
}
