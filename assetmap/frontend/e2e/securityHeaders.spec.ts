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

// Vercel serves app.html for unknown paths (the SPA), but never for /assets/*: a stylesheet or script
// that is missing (for a moment during a deploy) must be a 404, not HTML. The HTML fallback also got
// the year-long immutable asset header, so Cloudflare kept serving it as the site's CSS (Dec 2026).
// Cloudflare-CDN-Cache-Control bounds how long Cloudflare keeps any asset response; browsers still
// get the year-long Cache-Control.
test('vercel.json: no SPA fallback for /assets, and a short Cloudflare lifetime for asset responses', () => {
  const cfg = JSON.parse(read('vercel.json'))
  const fallback = cfg.rewrites.find((r: { destination: string }) => r.destination === '/app.html')
  const matches = (p: string) => new RegExp(`^${fallback.source}$`).test(p)
  expect(matches('/dashboard')).toBe(true)
  expect(matches('/waitlist')).toBe(true)
  expect(matches('/assets/index-abc123.css')).toBe(false)
  expect(matches('/assets/index-abc123.js')).toBe(false)
  const assetHeaders = cfg.headers.find((h: { source: string }) => h.source === '/assets/(.*)').headers
  const value = (k: string) => assetHeaders.find((h: { key: string }) => h.key === k)?.value
  expect(value('Cache-Control')).toBe('public, max-age=31536000, immutable')
  expect(Number(value('Cloudflare-CDN-Cache-Control')?.match(/max-age=(\d+)/)?.[1])).toBeLessThanOrEqual(600)
})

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
