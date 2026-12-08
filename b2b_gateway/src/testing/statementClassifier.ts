import { InternalCallError, type ClassifiedItem, type ClassifyItem, type ClassifyResponse, type StatementClassifier } from '../internal/backendClient.js'
import { TRUTH, type StatementPersona } from '../sandbox/statementPersonas.js'
import { setStatementClassifierForTests } from '../statements/classify.js'

// Test doubles for the backend's statement classifier (the gateway cannot reach the backend from a
// test run). They answer from a persona's answer key, record every call, and never log anything.

export interface ClassifierCall { size: number; ai: boolean; narrations: string[] }

export interface StubOptions {
  /** Fail the first n calls as an unreachable backend */
  failFirst?: number
  /** The AI tier answers 'unavailable' (rule labels only) */
  aiUnavailable?: boolean
  /** Tokens reported per AI call */
  tokens?: { inputTokens: number; outputTokens: number }
  model?: string
}

export class TruthClassifier implements StatementClassifier {
  readonly calls: ClassifierCall[] = []
  private failures = 0
  constructor(private readonly persona: StatementPersona | null = null, private readonly opts: StubOptions = {}) {}

  get aiCalls(): ClassifierCall[] { return this.calls.filter(c => c.ai) }

  async classifyStatementRows(items: ClassifyItem[], { ai }: { ai: boolean }): Promise<ClassifyResponse> {
    this.calls.push({ size: items.length, ai, narrations: items.map(i => i.narration) })
    if (this.failures < (this.opts.failFirst ?? 0)) { this.failures++; throw new InternalCallError('spend', 503, 'spend service is not reachable (network error)') }
    let aiLabelled = 0
    const results: ClassifiedItem[] = items.map(i => {
      const kind = this.persona?.kindOf(i.narration)
      const t = kind ? TRUTH[kind] : null
      if (t) {
        if (ai && t.ai && !this.opts.aiUnavailable) { aiLabelled++; return { key: i.key, category: t.ai.category, subcategory: t.ai.subcategory, categoryGroup: t.ai.categoryGroup, confidence: t.ai.confidence, layer: 'ai', classifiedBy: 'claude_ai', isRecurring: false, isEmi: false, needsReview: false, merchantName: 'Studio Nine', mode: i.mode ?? null } }
        return { key: i.key, category: t.category, subcategory: t.subcategory, categoryGroup: t.categoryGroup, confidence: t.confidence, layer: t.layer, classifiedBy: 'rule_engine', isRecurring: t.isRecurring, isEmi: t.isEmi, needsReview: t.confidence < 70, merchantName: 'Test Merchant', mode: i.mode ?? null }
      }
      // A narration nobody scripted: unsettled by the rules, like an unknown merchant
      const credit = i.type === 'credit'
      return { key: i.key, category: credit ? 'OTHER_INCOME' : 'OTHER_EXPENSE', subcategory: 'Other', categoryGroup: credit ? 'revenue' : 'expense', confidence: 20, layer: 'fallback', classifiedBy: 'rule_engine', isRecurring: false, isEmi: false, needsReview: true, merchantName: 'Unknown', mode: i.mode ?? null }
    })
    return {
      results,
      aiStatus: !ai ? 'disabled' : this.opts.aiUnavailable ? 'unavailable' : aiLabelled ? 'used' : 'not_needed',
      aiUsage: ai && !this.opts.aiUnavailable && aiLabelled ? { ...(this.opts.tokens ?? { inputTokens: 410, outputTokens: 95 }), model: this.opts.model ?? 'claude-haiku-5-5', calls: 1 } : null,
    }
  }
}

/** Install a classifier for the rest of the test file; returns it for assertions. */
export function useClassifier(persona: StatementPersona | null = null, opts: StubOptions = {}): TruthClassifier {
  const c = new TruthClassifier(persona, opts)
  setStatementClassifierForTests(c)
  return c
}
