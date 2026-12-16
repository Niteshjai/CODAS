import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The website shows one contact address, support@codas.co.in (src/lib/contact.ts), for support
// (Help page "Contact support") and sales (Pricing page "Contact sales"). It used to show
// support@assetmap.in (the old name) and sales@codas.com (not our domain).
// The first test needs no server; the second runs with the responsive audit (MOCK_MODE backend +
// Vite dev server, RESP_BASE as there): npm run test:responsive -- contactEmail

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'
const SUPPORT = 'support@codas.co.in'
// Form placeholders and fake test data, not addresses anyone is meant to write to
const PLACEHOLDER = /@(example\.(com|org)|email\.com)$/i

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : /\.(tsx?|jsx?)$/.test(e.name) ? [path.join(dir, e.name)] : [])
}

test('the app shows no email address but support@codas.co.in', () => {
  const found: string[] = []
  for (const file of sourceFiles(SRC)) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi)) {
      if (m[0] !== SUPPORT && !PLACEHOLDER.test(m[0])) found.push(`${path.relative(SRC, file)}: ${m[0]}`)
    }
  }
  expect(found).toEqual([])
  expect(fs.readFileSync(path.join(SRC, 'lib', 'contact.ts'), 'utf8')).toContain(`'${SUPPORT}'`)
})

test('the Help page contact dialog offers support@codas.co.in', async ({ page }) => {
  await page.goto(BASE + '/help')
  await page.getByRole('button', { name: /Contact support/ }).first().click({ timeout: 15_000 })
  const link = page.getByRole('link', { name: /Write to / })
  await expect(link).toContainText(SUPPORT)
  expect(await link.getAttribute('href')).toMatch(new RegExp(`^mailto:${SUPPORT.replace(/\./g, '\\.')}\\?subject=`))
})
