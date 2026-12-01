import { z } from 'zod'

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
}).superRefine((env, ctx) => {
  if (env.B2B_KEY_PROVIDER === 'local' && !env.B2B_DATA_KEYS) {
    ctx.addIssue({ code: 'custom', path: ['B2B_DATA_KEYS'], message: 'required with B2B_KEY_PROVIDER=local' })
  }
  if (env.B2B_KEY_PROVIDER === 'envelope' && (!env.B2B_DATA_KEYS_WRAPPED || !env.B2B_KMS_UNWRAPPER)) {
    ctx.addIssue({ code: 'custom', path: ['B2B_DATA_KEYS_WRAPPED'], message: 'B2B_DATA_KEYS_WRAPPED and B2B_KMS_UNWRAPPER are required with B2B_KEY_PROVIDER=envelope' })
  }
  if (env.NODE_ENV === 'production' && !env.B2B_APP_DATABASE_URL) {
    ctx.addIssue({ code: 'custom', path: ['B2B_APP_DATABASE_URL'], message: 'required in production (connect as b2b_app)' })
  }
})

export interface B2BConfig {
  production: boolean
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
  }
  return cached
}

/** Tests only: re-read the environment. */
export function resetB2BConfigForTests(): void {
  cached = null
}
