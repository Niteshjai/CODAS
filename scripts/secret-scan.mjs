#!/usr/bin/env node
// Secret scan, no dependencies. Used by the pre-commit hook (.githooks/pre-commit) and CI.
//
//   node scripts/secret-scan.mjs --staged      files staged for commit (pre-commit hook)
//   node scripts/secret-scan.mjs --tracked     every tracked file (CI)
//   node scripts/secret-scan.mjs <files...>
//
// Exit 1 when a finding is not allowlisted. Findings print file, line and rule, never the secret.
// Allowlist (.secretscan-allow): one "<file>:<rule>:<sha256 of the matched text, first 16 hex>"
// per line, for verified non-secrets (test fixtures, placeholders). Prefer fixing over allowlisting.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'

const RULES = [
  ['private-key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['assetmap-api-key', /\bam_(?:live|test)_[A-Za-z0-9]{12}_[A-Za-z0-9]{40}\b/],
  ['assetmap-webhook-secret', /\bwhsec_[A-Za-z0-9]{40}\b/],
  ['assetmap-signing-secret', /\bamsig_[A-Za-z0-9]{40,}\b/],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['slack-token', /\bxox[abpors]-[A-Za-z0-9-]{10,}/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  // A password inside a connection string, unless it is an obvious placeholder
  ['connection-string-password', /\b(?:postgres(?:ql)?|redis|rediss|mongodb(?:\+srv)?|amqps?):\/\/[^:\s/@'"]+:(?!(?:password|change-me|changeme|postgres|example|xxx+|\*+|<[^>]+>|\$\{[^}]+\})@)[^@\s'"]{6,}@/i],
  // key = "long literal" for secret-looking names
  ['hardcoded-secret', /\b[A-Za-z0-9_]*(?:SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY)[A-Za-z0-9_]*\s*[:=]\s*['"](?![0-9a-f]{8}-[0-9a-f]{4}-)([^'"\s$<{]{16,})['"]/i],
]
const ENV_FILE = /(^|\/)\.env(\.[A-Za-z0-9_-]+)?$/
const ENV_OK = /(^|\/)\.env\.(example|sample|template)$/
const SKIP = /(^|\/)(node_modules|dist|build|coverage|\.git)\/|\.(png|jpe?g|gif|ico|pdf|zip|gz|woff2?|ttf|lock)$|package-lock\.json$/

function files() {
  const args = process.argv.slice(2)
  if (args.includes('--staged')) return git(['diff', '--cached', '--name-only', '--diff-filter=ACM'])
  if (args.includes('--tracked')) return git(['ls-files'])
  return args.filter(a => !a.startsWith('--'))
}
function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\n').map(s => s.trim()).filter(Boolean)
}

const allow = new Set(existsSync('.secretscan-allow')
  ? readFileSync('.secretscan-allow', 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  : [])
const fingerprint = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)

const findings = []
for (const file of files()) {
  const path = file.replace(/\\/g, '/')
  if (SKIP.test(path)) continue
  if (ENV_FILE.test(path) && !ENV_OK.test(path)) { findings.push({ file: path, line: 0, rule: 'env-file-committed', fp: 'file' }); continue }
  if (!existsSync(path) || statSync(path).size > 2_000_000) continue
  const text = readFileSync(path, 'utf8')
  if (text.includes('\u0000')) continue                     // binary
  text.split('\n').forEach((line, i) => {
    for (const [rule, re] of RULES) {
      const m = re.exec(line)
      if (!m) continue
      if (line.includes('secret-scan: allow')) continue      // inline marker for deliberate fixtures
      findings.push({ file: path, line: i + 1, rule, fp: fingerprint(m[0]) })
    }
  })
}

const blocking = findings.filter(f => !allow.has(`${f.file}:${f.rule}:${f.fp}`))
for (const f of blocking) console.error(`${f.file}:${f.line}  ${f.rule}  (allowlist id ${f.file}:${f.rule}:${f.fp})`)
if (blocking.length) {
  console.error(`\nsecret-scan: ${blocking.length} possible secret(s). Remove them (and rotate any real secret), or allowlist verified non-secrets in .secretscan-allow.`)
  process.exit(1)
}
console.log(`secret-scan: no secrets found (${findings.length - blocking.length} allowlisted)`)
