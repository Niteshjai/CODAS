import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { evaluateSet, renderEvalReport } from '../statements/integrity/evaluate.js'

// npm run statements:eval-integrity [-- --stdout]
// Runs every integrity detector over the labelled synthetic set and writes docs/statement-integrity-eval.md.
// Needs no database and no network. Results on synthetic data do not predict real-world performance.

const outcomes = await evaluateSet()
const report = renderEvalReport(outcomes)
if (process.argv.includes('--stdout')) {
  console.log(report)
} else {
  const target = fileURLToPath(new URL('../../docs/statement-integrity-eval.md', import.meta.url))
  writeFileSync(target, report, 'utf8')
  console.log(`wrote ${target} (${outcomes.length} cases)`)
}
process.exit(0)
