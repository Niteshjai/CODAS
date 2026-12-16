import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The site's Content-Security-Policy is set in three places, one per host: vercel.json (the
// current demo), nginx/security-headers.conf (the GCP image) and staticwebapp.config.json (Azure
// Static Web Apps). They must stay identical. Cloudflare sits in front of the domain and injects
// its Web Analytics beacon, which loads from static.cloudflareinsights.com and reports to
// cloudflareinsights.com, so both must be allowed; inline and eval'd scripts must not be.
// No server needed: npm run test:responsive -- securityHeaders

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')

function policies(): Record<string, string> {
  const vercel = JSON.parse(read('vercel.json')).headers
    .flatMap((h: { headers: { key: string; value: string }[] }) => h.headers)
    .find((h: { key: string }) => h.key === 'Content-Security-Policy').value
  const swa = JSON.parse(read('staticwebapp.config.json')).globalHeaders['Content-Security-Policy']
  const nginx = read('nginx/security-headers.conf').match(/add_header Content-Security-Policy "([^"]+)"/)![1]
  return { vercel, swa, nginx }
}

const directives = (csp: string) =>
  Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]))

test('the three hosting configs send the same Content-Security-Policy', () => {
  const { vercel, swa, nginx } = policies()
  expect(swa).toBe(vercel)
  expect(nginx).toBe(vercel)
})

test('the policy allows Cloudflare Web Analytics and Razorpay, and no inline or eval\'d scripts', () => {
  const d = directives(policies().vercel)
  expect(d['script-src']).toEqual(expect.arrayContaining(["'self'", 'https://checkout.razorpay.com', 'https://static.cloudflareinsights.com']))
  expect(d['script-src']).not.toContain("'unsafe-inline'")
  expect(d['script-src']).not.toContain("'unsafe-eval'")
  // The beacon reports to https://cloudflareinsights.com/cdn-cgi/rum
  expect(d['connect-src'].some((s: string) => s === 'https:' || s === 'https://cloudflareinsights.com')).toBe(true)
  expect(d['frame-ancestors']).toEqual(["'none'"])
})
