import { backendClient, type BackendClient, CLASSIFY_MAX_ITEMS, type ClassifiedItem, type ClassifyItem, type ClassifyResponse, type OrgScope, type StatementClassifier } from '../internal/backendClient.js'

// Classification of statement rows through the backend's classifier (ADR 0014 section 12). The gateway
// has no classifier of its own for statements: it sends the narrations over the signed internal call
// (never the public edge, never logged) and receives labels.

let override: StatementClassifier | null = null
/** Tests: replace the classifier (the backend is not reachable from the test run). */
export function setStatementClassifierForTests(c: StatementClassifier | null): void { override = c }
export const statementClassifier = (): StatementClassifier => override ?? backendClient()

export interface OrgMemoryRecorder { recordOrgMerchantMemory: typeof BackendClient.prototype.recordOrgMerchantMemory }
let orgMemoryOverride: OrgMemoryRecorder | null = null
/** Tests: replace the call that teaches the organisation's merchant memory. */
export function setOrgMemoryRecorderForTests(r: OrgMemoryRecorder | null): void { orgMemoryOverride = r }
export const orgMemoryRecorder = (): OrgMemoryRecorder => orgMemoryOverride ?? backendClient()

export interface ClassifyBatchResult {
  byKey: Map<string, ClassifiedItem>
  aiStatus: ClassifyResponse['aiStatus']
  aiUsage: { inputTokens: number; outputTokens: number; model: string; calls: number } | null
}

/** Classify any number of rows in batches the route accepts. Throws what the client throws (InternalCallError). */
export async function classifyInBatches(items: ClassifyItem[], opts: { ai: boolean; orgScope?: OrgScope }): Promise<ClassifyBatchResult> {
  const byKey = new Map<string, ClassifiedItem>()
  let aiStatus: ClassifyResponse['aiStatus'] = opts.ai ? 'not_needed' : 'disabled'
  let usage: ClassifyBatchResult['aiUsage'] = null
  for (let i = 0; i < items.length; i += CLASSIFY_MAX_ITEMS) {
    const part = items.slice(i, i + CLASSIFY_MAX_ITEMS)
    const r = await statementClassifier().classifyStatementRows(part, opts)
    r.results.forEach((x, k) => byKey.set(part[k].key, { ...x, key: part[k].key }))
    if (opts.ai) {
      if (r.aiStatus === 'unavailable' || aiStatus === 'unavailable') aiStatus = 'unavailable'
      else if (r.aiStatus === 'used') aiStatus = 'used'
    }
    if (r.aiUsage) {
      usage = usage ?? { inputTokens: 0, outputTokens: 0, model: r.aiUsage.model, calls: 0 }
      usage.inputTokens += r.aiUsage.inputTokens; usage.outputTokens += r.aiUsage.outputTokens; usage.calls += r.aiUsage.calls
    }
  }
  return { byKey, aiStatus, aiUsage: usage }
}
