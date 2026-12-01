import Anthropic from '@anthropic-ai/sdk'
import type pg from 'pg'
import { b2bConfig } from '../config/b2bConfig.js'
import { findPii } from '../privacy/piiGuard.js'
import type { TenantContext } from '../tenancy/context.js'
import { beginVendorCall } from '../sandbox/vendorGuard.js'
import { meter } from '../billing/meter.js'
import { llmTokensAvailable } from '../billing/plans.js'
import { breakerFor, CircuitOpenError, TimeoutError, withTimeout } from '../reliability/circuitBreaker.js'

// The only way the gateway uses an LLM: to write a short plain-language narrative of a result that
// deterministic code has ALREADY computed (scores, bands, reason codes). The LLM never decides
// anything, and every result is complete without it.
//
// Safety rules enforced here:
//   * Input is a small object of pseudonymised, aggregated facts (no ids, names, institutions,
//     account references or dates of birth). It is checked with the PII guard before sending;
//     if anything looks like an identifier, nothing is sent.
//   * Sandbox uses the deterministic mock; the vendor ledger (migration 048/050) refuses the real
//     provider in sandbox at the database level.
//   * Calls go through a circuit breaker and a timeout; any failure falls back to the template.
//   * Output is rejected (template used instead) if it contains anything like an identifier, or
//     decision language (approve, reject, decline, sanction, eligible), or is too short or long.
//   * Usage is metered per org: tokens, model, prompt version, outcome. Prompts and responses
//     are never stored or logged.
//   * Zero data retention is an account-level arrangement with the provider, not a request
//     parameter: TODO(verify with vendor docs and the contract) before enabling in production.

export interface LlmCompletion { text: string; inputTokens: number; outputTokens: number; complete: boolean }
export interface LlmProvider {
  /** Name in b2b.vendors */
  vendor: string
  model: string
  complete(req: { system: string; user: string; maxTokens: number }): Promise<LlmCompletion>
}

let anthropicClient: Anthropic | null = null
export function anthropicProvider(): LlmProvider {
  const cfg = b2bConfig().llm
  anthropicClient ??= new Anthropic({ apiKey: cfg.apiKey ?? undefined, timeout: cfg.timeoutMs, maxRetries: 1 })
  return {
    vendor: 'anthropic',
    model: cfg.model,
    async complete({ system, user, maxTokens }) {
      const response = await anthropicClient!.messages.create({
        model: cfg.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
      })
      return {
        text: response.content.map(b => (b.type === 'text' ? b.text : '')).join('').trim(),
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        complete: response.stop_reason === 'end_turn',
      }
    },
  }
}

/** Deterministic stand-in: turns the facts' plain-language reasons into a short paragraph. */
export const mockLlmProvider: LlmProvider = {
  vendor: 'mock_llm',
  model: 'mock-llm-1',
  async complete({ user }) {
    const facts = JSON.parse(user.slice(user.indexOf('{'))) as { headline?: string; reasons?: string[] }
    const text = `[Sandbox narrative from the mock LLM] ${facts.headline ?? ''} ${(facts.reasons ?? []).slice(0, 6).join(' ')}`.replace(/\s+/g, ' ').trim()
    return { text, inputTokens: Math.ceil(user.length / 4), outputTokens: Math.ceil(text.length / 4), complete: true }
  },
}

let providerOverride: ((ctx: TenantContext) => LlmProvider | null) | null = null
/** Tests: replace provider selection. */
export function setLlmProviderForTests(fn: ((ctx: TenantContext) => LlmProvider | null) | null): void { providerOverride = fn }

export function selectProvider(ctx: TenantContext): LlmProvider | null {
  if (providerOverride) return providerOverride(ctx)
  if (ctx.environment === 'sandbox') return mockLlmProvider
  return b2bConfig().llm.enabled ? anthropicProvider() : null
}

const DECISION_WORDS = /\b(approv\w*|reject\w*|declin\w*|sanction\w*|eligib\w*|ineligib\w*|creditworthy|deny|denied)\b/i
const MIN_CHARS = 40
const MAX_CHARS = 2500

export function validateNarrative(text: string): string | null {
  if (text.length < MIN_CHARS || text.length > MAX_CHARS) return 'length'
  if (DECISION_WORDS.test(text)) return 'decision_language'
  if (findPii(text)) return 'identifier'
  return null
}

export interface Narrative {
  text: string
  source: 'llm' | 'template'
  provider: string | null
  model: string | null
  promptVersion: string
}

type Outcome = 'ok' | 'disabled' | 'fallback_error' | 'fallback_timeout' | 'fallback_circuit_open' | 'fallback_rejected_output'

export async function generateNarrative(client: pg.PoolClient, ctx: TenantContext, opts: {
  feature: string
  resourceId: string
  promptVersion: string
  system: string
  /** Pseudonymised facts: `headline` and plain-language `reasons` are expected; no identifiers. */
  facts: { headline: string; reasons: string[] } & Record<string, unknown>
  fallback: string
  requestId?: string | null
  log?: { warn: (o: object, m: string) => void }
}): Promise<Narrative> {
  const template: Narrative = { text: opts.fallback, source: 'template', provider: null, model: null, promptVersion: opts.promptVersion }
  const record = async (provider: string, model: string | null, outcome: Outcome, tokens = { in: 0, out: 0 }, latencyMs: number | null = null) => {
    await client.query(`
      INSERT INTO b2b.llm_usage (org_id, environment, feature, resource_id, provider, model, prompt_version, input_tokens, output_tokens, outcome, latency_ms)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [ctx.orgId, ctx.environment, opts.feature, opts.resourceId, provider, model, opts.promptVersion, tokens.in, tokens.out, outcome, latencyMs])
    if (tokens.in + tokens.out > 0) await meter(client, ctx, 'llm_tokens', model ?? provider, tokens.in + tokens.out)
  }

  const provider = selectProvider(ctx)
  // A hard-capped plan whose monthly token allowance is used up gets template narratives
  if (!provider || !(await llmTokensAvailable(client, ctx))) { await record(provider?.vendor ?? 'none', provider?.model ?? null, 'disabled'); return template }

  // Never send anything that looks like an identifier
  const pii = findPii(opts.facts)
  if (pii) {
    opts.log?.warn({ kind: pii.kind, path: pii.path }, 'LLM facts contained an identifier-like value; nothing was sent')
    await record(provider.vendor, provider.model, 'fallback_error')
    return template
  }
  const breaker = breakerFor(provider.vendor)
  if (breaker.state === 'open') { await record(provider.vendor, provider.model, 'fallback_circuit_open'); return template }

  await beginVendorCall(client, ctx, provider.vendor, `llm.${opts.feature}`, { requestId: opts.requestId ?? null })
  const user = `FACTS (pseudonymised and aggregated; there is no personal data):\n${JSON.stringify(opts.facts)}`
  const started = Date.now()
  let result: LlmCompletion
  try {
    result = await breaker.run(() => withTimeout(() => provider.complete({ system: opts.system, user, maxTokens: 600 }), b2bConfig().llm.timeoutMs))
  } catch (err) {
    const outcome: Outcome = err instanceof CircuitOpenError ? 'fallback_circuit_open' : err instanceof TimeoutError ? 'fallback_timeout' : 'fallback_error'
    // Error class only: provider error bodies could echo the request
    opts.log?.warn({ errorType: (err as Error).name, status: (err as { status?: number }).status }, 'LLM call failed; using the deterministic narrative')
    await record(provider.vendor, provider.model, outcome, undefined, Date.now() - started)
    return template
  }
  const latency = Date.now() - started
  const problem = result.complete ? validateNarrative(result.text) : 'incomplete'
  if (problem) {
    opts.log?.warn({ problem }, 'LLM narrative rejected; using the deterministic narrative')
    await record(provider.vendor, provider.model, 'fallback_rejected_output', { in: result.inputTokens, out: result.outputTokens }, latency)
    return template
  }
  await record(provider.vendor, provider.model, 'ok', { in: result.inputTokens, out: result.outputTokens }, latency)
  return { text: result.text, source: 'llm', provider: provider.vendor, model: provider.model, promptVersion: opts.promptVersion }
}

export const NARRATIVE_SYSTEM_PROMPT = [
  'You write a short plain-language summary for a professional at a regulated financial institution in India.',
  'You are given facts that deterministic rules have already computed. Explain them clearly in 3 to 6 sentences.',
  'Rules: do not decide or recommend a credit, insurance or legal outcome; never say a customer is approved, rejected, declined, sanctioned or eligible.',
  'Use only the facts given; do not invent figures, names or institutions. Write amounts in Indian rupees as given. Mention data-quality caveats when present.',
  'Plain text only, no headings or lists.',
].join(' ')
