import { z } from 'zod'

// Institution-platform settings. Read lazily (first use) so tests and CLIs can set the
// environment first. Secrets come only from the environment / secrets manager.
//
// B2B_APP_DATABASE_URL  connection as the b2b_app role (row-level security enforced). Required in
//                       production; elsewhere it falls back to DATABASE_URL and the
//                       tenant_db_role health check warns that RLS is not being enforced.
// B2B_DATA_KEYS         field-encryption keyring: "k1:<64 hex>,k2:<64 hex>" (32-byte AES keys)
// B2B_DATA_ACTIVE_KEY   key ID used for new ciphertexts (others are kept for decryption)
// B2B_HASH_KEY          64 hex: HMAC key for lookup hashes and pseudonymous identifiers

const hex32 = /^[0-9a-fA-F]{64}$/

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  DATABASE_URL: z.string().min(1),
  B2B_APP_DATABASE_URL: z.string().min(1).optional(),
  B2B_DATA_KEYS: z.string().min(1),
  B2B_DATA_ACTIVE_KEY: z.string().regex(/^[a-z0-9]{1,16}$/),
  B2B_HASH_KEY: z.string().regex(hex32, 'B2B_HASH_KEY must be 64 hex characters'),
}).superRefine((env, ctx) => {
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
  dataKeys: Map<string, Buffer>
  activeKeyId: string
  hashKey: Buffer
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
  for (const entry of env.B2B_DATA_KEYS.split(',').map(s => s.trim()).filter(Boolean)) {
    const [kid, hex] = entry.split(':')
    if (!kid || !/^[a-z0-9]{1,16}$/.test(kid) || !hex || !hex32.test(hex)) {
      throw new Error('B2B_DATA_KEYS must look like "k1:<64 hex>,k2:<64 hex>"')
    }
    dataKeys.set(kid, Buffer.from(hex, 'hex'))
  }
  if (!dataKeys.has(env.B2B_DATA_ACTIVE_KEY)) {
    throw new Error(`B2B_DATA_ACTIVE_KEY "${env.B2B_DATA_ACTIVE_KEY}" is not in B2B_DATA_KEYS`)
  }
  cached = {
    production: env.NODE_ENV === 'production',
    databaseUrl: env.DATABASE_URL,
    tenantDatabaseUrl: env.B2B_APP_DATABASE_URL ?? env.DATABASE_URL,
    tenantPoolIsFallback: !env.B2B_APP_DATABASE_URL,
    dataKeys,
    activeKeyId: env.B2B_DATA_ACTIVE_KEY,
    hashKey: Buffer.from(env.B2B_HASH_KEY, 'hex'),
  }
  return cached
}

/** Tests only: re-read the environment. */
export function resetB2BConfigForTests(): void {
  cached = null
}
