import { test, expect, type Page } from '@playwright/test'

// Skeleton loading on slow connections (src/components/loading/AppShellSkeleton.tsx). Every API
// call is held back, so each page has to show its shape instead of a blank screen, a spinner or
// misleading zeros. Runs with the responsive audit (MOCK_MODE backend + Vite dev server,
// RESP_BASE as there): npm run test:responsive -- slowLoading

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'
const DELAY_MS = 3_000

async function slowApi(page: Page) {
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    await new Promise((r) => setTimeout(r, DELAY_MS))
    await route.continue().catch(() => {})
  })
}

test('dashboard: page-shaped skeleton while the session loads, then placeholders until the data arrives', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await slowApi(page)
  await page.goto(`${BASE}/dashboard`)

  // Session check: the dashboard's outline, not a spinner
  await expect(page.getByRole('status', { name: 'Loading your dashboard' })).toBeVisible()

  // Session known, assets still loading: cards and header numbers are placeholders, never ₹0
  await expect(page.getByRole('heading', { name: /^Welcome,/ })).toBeVisible({ timeout: DELAY_MS + 10_000 })
  await expect(page.getByRole('status', { name: 'Loading your assets' })).toBeVisible()
  await expect(page.getByText('₹0', { exact: true })).toHaveCount(0)

  // Data in: the skeletons are gone
  await expect(page.getByRole('status', { name: 'Loading your assets' })).toHaveCount(0, { timeout: 4 * DELAY_MS + 10_000 })
  await expect(page.getByRole('status', { name: 'Loading your dashboard' })).toHaveCount(0)
})

test('property tab: a skeleton while loading, not the "Provide consent" prompt', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await slowApi(page)
  await page.goto(`${BASE}/dashboard?tab=land`)
  await expect(page.getByRole('status', { name: 'Loading properties' })).toBeVisible({ timeout: DELAY_MS + 10_000 })
  await expect(page.getByText('Provide consent')).toHaveCount(0)
  await expect(page.getByRole('status', { name: 'Loading properties' })).toHaveCount(0, { timeout: 4 * DELAY_MS + 10_000 })
})

test('other pages: a page skeleton during the session check, and the report page while its plan loads', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await slowApi(page)
  await page.goto(`${BASE}/settings`)
  await expect(page.getByRole('status', { name: 'Loading page' })).toBeVisible()

  await page.goto(`${BASE}/report`)
  await expect(page.getByRole('status', { name: /^Loading (page|report)$/ })).toBeVisible()
  await expect(page.getByRole('status', { name: 'Loading report' })).toBeVisible({ timeout: DELAY_MS + 10_000 })
  await expect(page.getByRole('status', { name: 'Loading report' })).toHaveCount(0, { timeout: 4 * DELAY_MS + 10_000 })
})
