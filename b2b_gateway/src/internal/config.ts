import { z } from 'zod'

// How the gateway reaches the backend's internal API (/internal/<service>/*). The gateway never
// reads the backend's tables: everything it needs from the consumer platform comes through here.
//
// INTERNAL_SERVICE_SECRET  must equal the backend's value (min 32 chars); signs the service tokens
// BACKEND_INTERNAL_URL     base URL of the all-in-one backend (or any host serving every service)
// SERVICE_URL_<NAME>       base URL of one service when they run separately (IDENTITY, ACCOUNTS,
//                          COMMERCE, SPEND); wins over BACKEND_INTERNAL_URL. Never the public edge: it
//                          does not forward /internal/*.
// Both are optional at startup (the gateway is deployed before the backend link exists); a call
// without them fails with a 503-style error and the sweeps skip.

const empty = (v: unknown) => (v === '' ? undefined : v)

export const internalApiEnvShape = {
  INTERNAL_SERVICE_SECRET: z.preprocess(empty, z.string().min(32, 'INTERNAL_SERVICE_SECRET must be at least 32 characters').optional()),
  BACKEND_INTERNAL_URL: z.preprocess(empty, z.string().url().optional()),
  SERVICE_URL_IDENTITY: z.preprocess(empty, z.string().url().optional()),
  SERVICE_URL_ACCOUNTS: z.preprocess(empty, z.string().url().optional()),
  SERVICE_URL_COMMERCE: z.preprocess(empty, z.string().url().optional()),
  SERVICE_URL_SPEND: z.preprocess(empty, z.string().url().optional()),
}

export type InternalTarget = 'identity' | 'accounts' | 'commerce' | 'spend'

export function internalSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.INTERNAL_SERVICE_SECRET?.trim() || undefined
}

export function serviceUrl(target: InternalTarget, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`SERVICE_URL_${target.toUpperCase()}`]?.trim() || env.BACKEND_INTERNAL_URL?.trim() || undefined
}

export function internalApiConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!internalSecret(env) && (['identity', 'accounts', 'commerce', 'spend'] as const).some(t => serviceUrl(t, env))
}
