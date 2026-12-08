import { z } from 'zod'
import { internalApiEnvShape } from '../internal/config.js'

// Institution-platform settings. Read lazily (first use) so tests and CLIs can set the
// environment first. Secrets come only from the environment / secrets manager.
//
// B2B_APP_DATABASE_URL  connection as the b2b_app role (row-level security enforced). Required in
//                       production; elsewhere it falls back to DATABASE_URL and the
//                       tenant_db_role health check warns that RLS is not being enforced.
// B2B_KEY_PROVIDER      local (default: B2B_DATA_KEYS) or envelope (B2B_DATA_KEYS_WRAPPED, unwrapped
//                       at startup by the KMS named in B2B_KMS_UNWRAPPER; see crypto/keyProviders.ts)
// B2B_DATA_KEYS         field-encryption keyring: "k1:<64 hex>,k2:<64 hex>" (32-byte AES keys)
// B2B_DATA_ACTIVE_KEY   key ID used for new ciphertexts (others are kept for decryption)
// B2B_HASH_KEY          64 hex: HMAC key for lookup hashes and pseudonymous identifiers
// B2B_LLM_ENABLED       "true" to write pack narratives with the LLM in production (default false:
//                       deterministic text). Sandbox always uses the mock LLM.
// B2B_ANTHROPIC_API_KEY Claude API key for those narratives (separate from the consumer app's key)
// B2B_LLM_MODEL         model id (default claude-opus-5-5); B2B_LLM_TIMEOUT_MS (default 20000)
// B2B_JOB_CONCURRENCY   pack jobs run at once per gateway process (default 4)
// B2B_JOB_PER_ORG_LIMIT pack jobs one organisation may have running at once, all processes (default 2)
// CONSOLE_BASE_URL      where the admin console is served; invite links point here
//                       (default http://localhost:5173)
// CONSOLE_ORIGINS       comma-separated origins allowed to call /console cross-origin (CORS with
//                       credentials). Empty (default) = same origin only, e.g. behind one proxy
// CONSOLE_COOKIE_SECURE "true" (default in production) marks the session cookie Secure
// MAIL_TRANSPORT        log (default outside production: invite links are logged, nothing is
//                       sent) | smtp | none. MAIL_FROM_ADDRESS is AssetMap's verified sender
//                       address; an org's sender name changes only the display name
// SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_SECURE   for MAIL_TRANSPORT=smtp
// INTERNAL_SERVICE_SECRET / BACKEND_INTERNAL_URL / SERVICE_URL_<NAME>   the backend's internal API
//                       (see internal/config.ts); optional at startup
// CONSENT_ORPHAN_SWEEP_MINUTES  worker role: how often legacy consents of erased users are swept
//                       (default 360; also runs at startup)
// STATEMENT_MAX_FILE_MB / STATEMENT_MAX_PAGES / STATEMENT_MAX_ROWS   limits for uploaded bank statements
//                       (defaults 20 MB, 200 pages, 20000 rows; ADR 0014)
// STATEMENT_PARSE_TIMEOUT_MS / STATEMENT_WORKER_MEMORY_MB   wall-clock limit (default 60000) and heap
//                       cap (default 512) of the sandboxed worker thread that unlocks and parses a file
// STATEMENT_VIRUS_SCANNER   none (default; allowed only outside production) | clamd. In production an
//                       upload fails closed (503 VIRUS_SCANNER_UNAVAILABLE) unless a scanner is set
// CLAMD_HOST / CLAMD_PORT / CLAMD_TIMEOUT_MS   the ClamAV daemon for STATEMENT_VIRUS_SCANNER=clamd
// STATEMENT_OCR_LANG_PATH   directory holding eng.traineddata.gz for the local OCR engine (default: the
//                       @tesseract.js-data/eng package). Never downloaded at runtime
// LOG_LEVEL             info (default: two lines per request), or warn/error to log problems only

const hex32 = /^[0-9a-fA-F]{64}$/

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  DATABASE_URL: z.string().min(1),
  B2B_APP_DATABASE_URL: z.string().min(1).optional(),
  B2B_KEY_PROVIDER: z.enum(['local', 'envelope']).default('local'),
  B2B_DATA_KEYS: z.string().min(1).optional(),
  B2B_DATA_KEYS_WRAPPED: z.string().min(1).optional(),
  B2B_KMS_UNWRAPPER: z.string().min(1).optional(),
  B2B_DATA_ACTIVE_KEY: z.string().regex(/^[a-z0-9]{1,16}$/),
  B2B_HASH_KEY: z.string().regex(hex32, 'B2B_HASH_KEY must be 64 hex characters'),
  B2B_LLM_ENABLED: z.enum(['true', 'false']).default('false'),
  B2B_ANTHROPIC_API_KEY: z.string().min(1).optional(),
  B2B_LLM_MODEL: z.string().regex(/^[a-z0-9.-]{3,64}$/).default('claude-opus-5-5'),
  B2B_LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
  B2B_JOB_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  B2B_JOB_PER_ORG_LIMIT: z.coerce.number().int().min(1).max(64).default(2),
  CONSOLE_BASE_URL: z.string().url().default('http://localhost:5173'),
  CONSOLE_ORIGINS: z.string().default(''),
  CONSOLE_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  MAIL_TRANSPORT: z.enum(['log', 'smtp', 'none']).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  MAIL_FROM_ADDRESS: z.string().email().optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_SECURE: z.enum(['true', 'false']).default('false'),
  CONSENT_ORPHAN_SWEEP_MINUTES: z.coerce.number().int().min(1).max(10080).default(360),
  STATEMENT_MAX_FILE_MB: z.coerce.number().min(0.01).max(100).default(20),
  STATEMENT_MAX_PAGES: z.coerce.number().int().min(1).max(2000).default(200),
  STATEMENT_MAX_ROWS: z.coerce.number().int().min(100).max(200_000).default(20_000),
  STATEMENT_PARSE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(60_000),
  STATEMENT_WORKER_MEMORY_MB: z.coerce.number().int().min(64).max(4096).default(512),
  STATEMENT_VIRUS_SCANNER: z.enum(['none', 'clamd']).default('none'),
  CLAMD_HOST: z.string().min(1).default('127.0.0.1'),
  CLAMD_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  CLAMD_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  STATEMENT_OCR_LANG_PATH: z.string().min(1).optional(),
  ...internalApiEnvShape,
}).superRefine((env, ctx) => {
  if (env.B2B_KEY_PROVIDER === 'local' && !env.B2B_DATA_KEYS) {
    ctx.addIssue({ code: 'custom', path: ['B2B_DATA_KEYS'], message: 'required with B2B_KEY_PROVIDER=local' })
  }
  if (env.B2B_KEY_PROVIDER === 'envelope' && (!env.B2B_DATA_KEYS_WRAPPED || !env.B2B_KMS_UNWRAPPER)) {
    ctx.addIssue({ code: 'custom', path: ['B2B_DATA_KEYS_WRAPPED'], message: 'B2B_DATA_KEYS_WRAPPED and B2B_KMS_UNWRAPPER are required with B2B_KEY_PROVIDER=envelope' })
  }
  if (env.MAIL_TRANSPORT === 'smtp' && (!env.SMTP_HOST || !env.MAIL_FROM_ADDRESS)) {
    ctx.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'SMTP_HOST and MAIL_FROM_ADDRESS are required with MAIL_TRANSPORT=smtp' })
  }
  for (const o of env.CONSOLE_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)) {
    if (!/^https?:\/\/[^/\s]+$/.test(o)) ctx.addIssue({ code: 'custom', path: ['CONSOLE_ORIGINS'], message: `"${o}" is not an origin (scheme://host[:port])` })
  }
  if (env.NODE_ENV === 'production' && !env.B2B_APP_DATABASE_URL) {
    ctx.addIssue({ code: 'custom', path: ['B2B_APP_DATABASE_URL'], message: 'required in production (connect as b2b_app)' })
  }
})

export interface B2BConfig {
  production: boolean
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
  databaseUrl: string
  tenantDatabaseUrl: string
  /** true when the tenant pool reuses DATABASE_URL (development only) */
  tenantPoolIsFallback: boolean
  keyProvider: 'local' | 'envelope'
  /** Plain keys (local provider only; empty with envelope) */
  dataKeys: Map<string, Buffer>
  wrappedDataKeys: string | null
  kmsUnwrapper: string | null
  activeKeyId: string
  hashKey: Buffer
  llm: { enabled: boolean; apiKey: string | null; model: string; timeoutMs: number }
  jobs: { concurrency: number; perOrgLimit: number }
  /** How often the worker role deletes legacy consents of users that no longer exist */
  orphanSweepMinutes: number
  statements: {
    maxFileBytes: number; maxPages: number; maxRows: number; parseTimeoutMs: number; workerMemoryMb: number
    virusScanner: 'none' | 'clamd'; clamd: { host: string; port: number; timeoutMs: number }; ocrLangPath: string | null
  }
  console: { baseUrl: string; origins: string[]; cookieSecure: boolean }
  mail: { transport: 'log' | 'smtp' | 'none'; fromAddress: string; smtp: { host: string; port: number; user: string | null; pass: string | null; secure: boolean } | null }
}

let cached: B2BConfig | null = null

export function b2bConfig(): B2BConfig {
  if (cached) return cached
  const parsed = schema.safeParse(process.env)
  if (!parsed.success) {
    const problems = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid institution-platform configuration: ${problems}`)
  }
  const env = parsed.data
  const dataKeys = new Map<string, Buffer>()
  for (const entry of (env.B2B_DATA_KEYS ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [kid, hex] = entry.split(':')
    if (!kid || !/^[a-z0-9]{1,16}$/.test(kid) || !hex || !hex32.test(hex)) {
      throw new Error('B2B_DATA_KEYS must look like "k1:<64 hex>,k2:<64 hex>"')
    }
    dataKeys.set(kid, Buffer.from(hex, 'hex'))
  }
  if (env.B2B_KEY_PROVIDER === 'local' && !dataKeys.has(env.B2B_DATA_ACTIVE_KEY)) {
    throw new Error(`B2B_DATA_ACTIVE_KEY "${env.B2B_DATA_ACTIVE_KEY}" is not in B2B_DATA_KEYS`)
  }
  cached = {
    production: env.NODE_ENV === 'production',
    logLevel: env.LOG_LEVEL ?? 'info',
    databaseUrl: env.DATABASE_URL,
    tenantDatabaseUrl: env.B2B_APP_DATABASE_URL ?? env.DATABASE_URL,
    tenantPoolIsFallback: !env.B2B_APP_DATABASE_URL,
    keyProvider: env.B2B_KEY_PROVIDER,
    dataKeys,
    wrappedDataKeys: env.B2B_DATA_KEYS_WRAPPED ?? null,
    kmsUnwrapper: env.B2B_KMS_UNWRAPPER ?? null,
    activeKeyId: env.B2B_DATA_ACTIVE_KEY,
    hashKey: Buffer.from(env.B2B_HASH_KEY, 'hex'),
    llm: { enabled: env.B2B_LLM_ENABLED === 'true' && !!env.B2B_ANTHROPIC_API_KEY, apiKey: env.B2B_ANTHROPIC_API_KEY ?? null, model: env.B2B_LLM_MODEL, timeoutMs: env.B2B_LLM_TIMEOUT_MS },
    jobs: { concurrency: env.B2B_JOB_CONCURRENCY, perOrgLimit: env.B2B_JOB_PER_ORG_LIMIT },
    orphanSweepMinutes: env.CONSENT_ORPHAN_SWEEP_MINUTES,
    statements: {
      maxFileBytes: Math.floor(env.STATEMENT_MAX_FILE_MB * 1024 * 1024), maxPages: env.STATEMENT_MAX_PAGES, maxRows: env.STATEMENT_MAX_ROWS,
      parseTimeoutMs: env.STATEMENT_PARSE_TIMEOUT_MS, workerMemoryMb: env.STATEMENT_WORKER_MEMORY_MB,
      virusScanner: env.STATEMENT_VIRUS_SCANNER, clamd: { host: env.CLAMD_HOST, port: env.CLAMD_PORT, timeoutMs: env.CLAMD_TIMEOUT_MS },
      ocrLangPath: env.STATEMENT_OCR_LANG_PATH ?? null,
    },
    console: {
      baseUrl: env.CONSOLE_BASE_URL.replace(/\/+$/, ''),
      origins: env.CONSOLE_ORIGINS.split(',').map(s => s.trim()).filter(Boolean),
      cookieSecure: env.CONSOLE_COOKIE_SECURE ? env.CONSOLE_COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    },
    mail: {
      // Production never logs invite links: without an explicit transport, nothing is sent
      transport: env.MAIL_TRANSPORT ?? (env.NODE_ENV === 'production' ? 'none' : 'log'),
      fromAddress: env.MAIL_FROM_ADDRESS ?? 'no-reply@localhost',
      smtp: env.SMTP_HOST ? { host: env.SMTP_HOST, port: env.SMTP_PORT, user: env.SMTP_USER || null, pass: env.SMTP_PASS || null, secure: env.SMTP_SECURE === 'true' } : null,
    },
  }
  return cached
}

/** Tests only: re-read the environment. */
export function resetB2BConfigForTests(): void {
  cached = null
}
