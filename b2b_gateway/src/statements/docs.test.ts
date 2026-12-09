// Wording and claims checks over the statement documentation (ADR 0014, Phase 6).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { FORBIDDEN_WORDING } from './report/disclaimer.js'

const doc = (rel: string) => readFileSync(fileURLToPath(new URL(`../../docs/${rel}`, import.meta.url)), 'utf8')
const DOCS = ['statement-parsing.md', 'statement-formats.md', 'statement-responsible-use.md', 'statement-verification-status.md', 'statement-testing.md', 'statement-performance.md']

test('the statement docs avoid the forbidden wording', () => {
  for (const d of DOCS) assert.doesNotMatch(doc(d), FORBIDDEN_WORDING, d)
})

test('no statement doc or control row claims a certification', () => {
  const blank = /\r?\n\s*\r?\n/
  for (const d of [...DOCS, 'compliance/controls-mapping.md']) {
    for (const para of doc(d).split(blank)) {
      if (!/ISO 27001|SOC ?2/i.test(para)) continue
      assert.match(para, /\b(not|no|without|never|neither|nor)\b|mapping|aligned|reference/i, `${d}: ${para.slice(0, 80)}`)
    }
  }
})

test('the verification status states the sandbox is process-level and lists what is unverified', () => {
  const v = doc('statement-verification-status.md')
  assert.match(v, /process-level/i)
  assert.match(v, /OS-level/i)
  assert.match(v, /real/i)
})
