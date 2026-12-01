import type { FastifyRequest } from 'fastify'
import { ApiError } from '../http/errors.js'
import { hashesMatch, parseApiKey, hashApiKey, type Scope } from './apiKeyFormat.js'
import { loadKeyRecord, type ApiKeyRecord } from './apiKeys.js'
import type { Environment } from '../tenancy/context.js'

// Authentication strategies, tried in order. Today: API keys. The interface is the extension
// point for mutual TLS later: an mTLS strategy would read the verified client certificate
// (terminated at the load balancer or by Node's TLS server) and map its fingerprint to a key
// record, returning the same Principal. Nothing downstream changes.

export interface Principal {
  method: 'api_key' | 'mtls'
  keyId: string
  publicId: string
  orgId: string
  environment: Environment
  scopes: Scope[]
  record: ApiKeyRecord
}

export interface AuthStrategy {
  name: string
  /** null = this strategy does not apply to the request (try the next one); throw ApiError to reject. */
  authenticate(req: FastifyRequest): Promise<Principal | null>
}

function presentedKey(req: FastifyRequest): string | null {
  const auth = req.headers.authorization
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim()
  const x = req.headers['x-api-key']
  return (Array.isArray(x) ? x[0] : x)?.trim() || null
}

export const apiKeyStrategy: AuthStrategy = {
  name: 'api_key',
  async authenticate(req) {
    const raw = presentedKey(req)
    if (!raw) return null
    const parsed = parseApiKey(raw)
    if (!parsed) throw new ApiError(401, 'INVALID_API_KEY', 'The API key is not valid')
    const record = await loadKeyRecord(parsed.publicId)
    // Same answer for unknown keys and wrong secrets: never confirm a public id exists
    if (!record || record.environment !== parsed.environment || !hashesMatch(record.keyHash, hashApiKey(raw))) {
      throw new ApiError(401, 'INVALID_API_KEY', 'The API key is not valid')
    }
    // From here the caller holds the real key, so precise reasons are safe and useful
    // (the record rides on the error so the pipeline can audit the rejection in that org's log)
    if (record.revokedAt) throw Object.assign(new ApiError(401, 'API_KEY_REVOKED', 'This API key has been revoked'), { keyRecord: record })
    if (new Date(record.expiresAt).getTime() <= Date.now()) throw Object.assign(new ApiError(401, 'API_KEY_EXPIRED', 'This API key has expired'), { keyRecord: record })
    return {
      method: 'api_key', keyId: record.keyId, publicId: record.publicId, orgId: record.orgId,
      environment: record.environment, scopes: record.scopes, record,
    }
  },
}

export const AUTH_STRATEGIES: AuthStrategy[] = [apiKeyStrategy]

export async function authenticate(req: FastifyRequest, strategies = AUTH_STRATEGIES): Promise<Principal> {
  for (const s of strategies) {
    const p = await s.authenticate(req)
    if (p) return p
  }
  throw new ApiError(401, 'MISSING_CREDENTIALS', 'Send your API key as "Authorization: Bearer <key>"')
}
