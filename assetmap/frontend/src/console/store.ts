import { create } from 'zustand'
import type { Environment, Permission, SessionSummary } from './api'

// Console session state. Nothing here is persisted except the chosen environment: the session is
// the httpOnly cookie, and the summary is reloaded from GET /console/session on every page load.

const ENV_KEY = 'assetmap.console.environment'

function readEnv(): Environment {
  try {
    return localStorage.getItem(ENV_KEY) === 'production' ? 'production' : 'sandbox'
  } catch {
    return 'sandbox'
  }
}

interface StepUpRequest { resolve: (ok: boolean) => void }

interface ConsoleState {
  summary: SessionSummary | null
  csrfToken: string | null
  /** 'unknown' until the first GET /session answers. */
  status: 'unknown' | 'signed-in' | 'signed-out'
  signedOutReason: string | null
  environment: Environment
  stepUp: StepUpRequest | null

  setSummary: (s: SessionSummary) => void
  signedOut: (reason?: string | null) => void
  setEnvironment: (env: Environment) => void
  /** Opens the step-up dialog; resolves true once a code was accepted, false if cancelled. */
  requestStepUp: () => Promise<boolean>
  finishStepUp: (ok: boolean, validUntil?: string) => void
}

export const useConsoleStore = create<ConsoleState>((set, get) => ({
  summary: null,
  csrfToken: null,
  status: 'unknown',
  signedOutReason: null,
  environment: readEnv(),
  stepUp: null,

  setSummary: (s) => {
    // Fall back to sandbox when production is not (or no longer) available to this org
    const env = get().environment === 'production' && !s.organization.environments.production ? 'sandbox' : get().environment
    set({ summary: s, csrfToken: s.csrfToken, status: 'signed-in', signedOutReason: null, environment: env })
  },
  signedOut: (reason = null) => {
    get().stepUp?.resolve(false)
    set({ summary: null, csrfToken: null, status: 'signed-out', signedOutReason: reason, stepUp: null })
  },
  setEnvironment: (env) => {
    try { localStorage.setItem(ENV_KEY, env) } catch { /* private mode: keep it for this page only */ }
    set({ environment: env })
  },
  requestStepUp: () => {
    get().stepUp?.resolve(false)
    return new Promise<boolean>((resolve) => set({ stepUp: { resolve } }))
  },
  finishStepUp: (ok, validUntil) => {
    const req = get().stepUp
    const s = get().summary
    if (ok && validUntil && s) set({ summary: { ...s, session: { ...s.session, stepUpValidUntil: validUntil } } })
    set({ stepUp: null })
    req?.resolve(ok)
  },
}))

const IMPLIES: Partial<Record<Permission, Permission>> = { 'consents:manage': 'consents:read', 'assessments:manage': 'assessments:read' }

/** Same rule as the gateway: managing implies reading. An empty list means any member. */
export function can(perms: readonly Permission[] | undefined, needed: readonly Permission[] = []): boolean {
  if (!perms) return false
  if (!needed.length) return true
  const have = new Set<Permission>(perms)
  for (const p of perms) { const i = IMPLIES[p]; if (i) have.add(i) }
  return needed.some(n => have.has(n))
}

export function useCan(...needed: Permission[]): boolean {
  return can(useConsoleStore(s => s.summary?.member.permissions), needed)
}
