import type { FastifyReply, FastifyRequest } from 'fastify'
import { b2bConfig } from '../config/b2bConfig.js'
import { SESSION_COOKIE, ABSOLUTE_MS, type ConsoleSession } from './sessions.js'

// Shared helpers for the console routes (see index.ts for the request guard).

export type Permission =
  | 'org:manage' | 'members:manage' | 'keys:manage' | 'webhooks:manage' | 'consents:manage' | 'consents:read'
  | 'customers:read' | 'assessments:manage' | 'assessments:read' | 'billing:read' | 'audit:read'
  | 'statements:view' | 'statements:upload' | 'statements:review'

export interface ConsoleRouteConfig {
  /** No session needed (sign-in and invitation endpoints) */
  public?: boolean
  /** The member needs at least one of these */
  permission?: Permission[]
  /** Environment-scoped data: sets request.tenant from X-Console-Environment */
  env?: boolean
  /** Fresh authenticator code required: always, or only in production */
  stepUp?: 'always' | 'production'
  /** Accepts a multipart/form-data body (the statement upload) */
  multipart?: boolean
}

declare module 'fastify' {
  interface FastifyRequest {
    consoleSession?: ConsoleSession
  }
  interface FastifyContextConfig {
    console?: ConsoleRouteConfig
  }
}

export const meta = (req: FastifyRequest) => ({ requestId: req.id, sourceIp: req.ip ?? null })
export const session = (req: FastifyRequest): ConsoleSession => req.consoleSession!

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'strict', secure: b2bConfig().console.cookieSecure, path: '/', maxAge: Math.floor(ABSOLUTE_MS / 1000),
  })
}
export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: b2bConfig().console.cookieSecure, path: '/' })
}

export function hasPermission(s: ConsoleSession, perms: Permission[]): boolean {
  return perms.some(p => s.permissions.includes(p)
    // Managing implies reading
    || (p === 'consents:read' && s.permissions.includes('consents:manage'))
    || (p === 'assessments:read' && s.permissions.includes('assessments:manage')))
}
