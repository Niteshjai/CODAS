import { test, expect, type Page, type Request } from '@playwright/test'

// Every backend call must go to the API host (VITE_API_URL). In production the site and the API
// are different hosts, and the site answers any path with index.html, so a relative
// fetch('/api/...') "succeeds" with HTML and the feature silently breaks. Locally Vite proxies
// /api, which hides it: run this with VITE_API_URL set to the backend's own origin, e.g.
//   backend: MOCK_MODE=true PORT=3100 FRONTEND_URL=http://localhost:5174 npm run dev
//   frontend: VITE_API_URL=http://localhost:3100 npx vite --port 5174
//   RESP_BASE=http://localhost:5174 npm run test:responsive -- apiHost
// Covers the calls that used a relative URL: the manual-asset categories (Add Asset) and the
// server logout the login page sends when it opens for a signed-in user.

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'

function watch(page: Page) {
  const site = new URL(BASE).origin
  const onSite: string[] = []
  const toApi: string[] = []
  page.on('request', (req: Request) => {
    const url = new URL(req.url())
    if (!url.pathname.startsWith('/api/')) return
    if (url.origin === site) onSite.push(`${req.method()} ${url.pathname}`)
    else toApi.push(`${req.method()} ${url.pathname}`)
  })
  return { onSite, toApi }
}

// The Add Asset button is on the dashboard's Asset Discovery tab
async function openDiscovery(page: Page) {
  await page.goto(BASE + '/dashboard')
  await page.getByRole('button', { name: 'Asset Discovery' }).click({ timeout: 15_000 })
  await expect(page.getByRole('button', { name: /Add Asset/ })).toBeVisible({ timeout: 15_000 })
}

test('Add Asset loads its categories and form from the API host', async ({ page }) => {
  const seen = watch(page)
  await openDiscovery(page)
  await page.getByRole('button', { name: /Add Asset/ }).click()
  test.skip(seen.toApi.length === 0, 'VITE_API_URL is not set: every call is relative, so this check cannot tell them apart')

  const firstCategory = page.locator('button.text-left').first()
  await expect(firstCategory).toBeVisible({ timeout: 15_000 })
  await firstCategory.click()
  await expect(page.getByText('Asset name *')).toBeVisible({ timeout: 15_000 })

  expect(seen.toApi).toContain('GET /api/manual')
  expect(seen.onSite, 'calls that went to the website instead of the API').toEqual([])
})

// A new tab on the login page while the session cookie is still valid: the session check signs
// the user in, and the page then logs them out (store and server) so they go through OTP again.
test('the login page ends the server session through the API host', async ({ page }) => {
  const seen = watch(page)
  const logout = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/auth/logout', { timeout: 15_000 })
  await page.goto(BASE + '/login')
  const req = await logout
  test.skip(seen.toApi.length === 0, 'VITE_API_URL is not set: every call is relative, so this check cannot tell them apart')

  expect(new URL(req.url()).origin).not.toBe(new URL(BASE).origin)
  expect(seen.onSite, 'calls that went to the website instead of the API').toEqual([])
})
