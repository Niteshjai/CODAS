// `npm run health-check`: runs every registered check directly against the configured database
// and Redis (critical and non-critical), then probes a running gateway's /health endpoint.
// Exit code 1 when any critical check fails, so CI and deploy scripts can gate on it.
//
//   GATEWAY_URL=http://localhost:3001 npm run health-check      (default URL shown)
//   CONSOLE_URL / WORKER_HEALTH_URL also probe the console and worker roles when run separately
//   npm run health-check -- --json                              (machine-readable output)
import 'dotenv/config'
import { pool } from '../db/connection.js'
import { redis } from '../db/redis.js'
import { registerHealthCheck, runHealthChecks, type CheckResult } from '../health/checks.js'
import { registerBuiltinChecks } from '../health/builtinChecks.js'
import { registerTenancyChecks } from '../health/tenancyChecks.js'
import { closeB2BPools } from '../db/tenantPool.js'
import { initKeyProvider } from '../crypto/keyProviders.js'

const gatewayUrl = (process.env.GATEWAY_URL ?? 'http://localhost:3001').replace(/\/+$/, '')
const asJson = process.argv.includes('--json')

await initKeyProvider()
registerBuiltinChecks({ pool, redis, includePlatformChecks: true })
registerTenancyChecks({ includePlatformChecks: true })

// A running gateway is optional (CI runs this before starting one), so it only warns
registerHealthCheck({
  name: 'gateway_http',
  critical: false,
  description: `${gatewayUrl}/health responds healthy`,
  run: async () => {
    try {
      const res = await fetch(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(2500) })
      const body = await res.json().catch(() => null) as { data?: { status?: string } } | null
      if (res.ok && body?.data?.status === 'healthy') return { status: 'pass', detail: gatewayUrl }
      return { status: 'warn', detail: `HTTP ${res.status} ${body?.data?.status ?? ''}`.trim() }
    } catch {
      return { status: 'warn', detail: `not reachable at ${gatewayUrl} (not running?)` }
    }
  },
})

// Separately started roles (ADR 0013) are optional too: probed only when their URL is set
for (const [name, envName, label] of [['console_http', 'CONSOLE_URL', 'console'], ['worker_http', 'WORKER_HEALTH_URL', 'worker']] as const) {
  const url = process.env[envName]?.replace(/\/+$/, '')
  if (!url) continue
  registerHealthCheck({
    name,
    critical: false,
    description: `${url}/health responds healthy (${label} role)`,
    run: async () => {
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) })
        const body = await res.json().catch(() => null) as { data?: { status?: string } } | null
        if (res.ok && body?.data?.status === 'healthy') return { status: 'pass', detail: url }
        return { status: 'warn', detail: `HTTP ${res.status} ${body?.data?.status ?? ''}`.trim() }
      } catch {
        return { status: 'warn', detail: `not reachable at ${url} (not running?)` }
      }
    },
  })
}

const report = await runHealthChecks({ timeoutMs: 5000 })

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const icon = (c: CheckResult) => c.status === 'pass' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL'
  console.log('\nAssetMap B2B gateway health check')
  console.log('-'.repeat(78))
  for (const c of report.checks) {
    const tag = c.critical ? 'critical' : 'advisory'
    console.log(`${icon(c)}  ${c.name.padEnd(16)} ${tag.padEnd(9)} ${String(c.durationMs).padStart(5)}ms  ${c.detail ?? ''}`)
  }
  console.log('-'.repeat(78))
  console.log(`Overall: ${report.status.toUpperCase()}${report.status === 'fail' ? ' (a critical check failed)' : ''}\n`)
}

await pool.end().catch(() => {})
await closeB2BPools()
redis.disconnect()
process.exit(report.status === 'fail' ? 1 : 0)
