import { test, expect, type Page } from '@playwright/test'

// Pre-launch lock (src/services/prelaunch.ts, App.tsx PrelaunchGate, pages/landing/Access.tsx).
// While the API is locked, a browser without the access code never sees the app, login included,
// and lands on the waitlist; the hidden /access page unlocks it. The prelaunch API is mocked here
// (the backend side is tests/identity/prelaunchGate.test.ts). Runs with the responsive audit
// (MOCK_MODE backend + Vite dev server, RESP_BASE as there): npm run test:responsive -- prelaunch

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'
const CODE = 'right-code-0123456789'

async function mockLock(page: Page, opts: { locked: boolean; unlocked?: boolean }) {
  let unlocked = opts.unlocked ?? false
  await page.route((url) => url.pathname === '/api/prelaunch/status', (route) =>
    route.fulfill({ json: { success: true, data: { locked: opts.locked, unlocked: !opts.locked || unlocked } } }))
  await page.route((url) => url.pathname === '/api/prelaunch/unlock', async (route) => {
    const ok = route.request().postDataJSON().key === CODE
    if (ok) unlocked = true
    await route.fulfill(ok
      ? { json: { success: true, data: { unlocked: true } } }
      : { status: 403, json: { success: false, error: { code: 'AUTH_009', message: 'That access code is not right.' } } })
  })
}

test('while locked, /login and every app page send visitors to the waitlist', async ({ page }) => {
  await mockLock(page, { locked: true })
  for (const path of ['/login', '/dashboard', '/settings', '/nowhere']) {
    await page.goto(`${BASE}${path}`)
    await expect(page).toHaveURL(/\/waitlist$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Codas is almost ready' })).toBeVisible()
  }
  await expect(page.getByRole('heading', { name: 'Welcome Back' })).toHaveCount(0)
})

test('the hidden /access page rejects a wrong code and lets the right one through to sign in', async ({ page }) => {
  await mockLock(page, { locked: true })
  await page.goto(`${BASE}/access`)
  const input = page.getByLabel('Access code')
  await expect(input).toHaveAttribute('type', 'password')

  await input.fill('wrong-code')
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('alert')).toHaveText('That access code is not right.')
  await expect(input).toHaveValue('')

  await input.fill(CODE)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible()
})

test('an unlocked browser, or an unlocked API, gets the login page as before', async ({ page }) => {
  await mockLock(page, { locked: true, unlocked: true })
  await page.goto(`${BASE}/login`)
  await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible()

  await page.unrouteAll()
  await mockLock(page, { locked: false })
  await page.goto(`${BASE}/access`)
  await expect(page).toHaveURL(/\/login$/)
})

test('a request refused by the lock mid-session sends the browser to the waitlist', async ({ page }) => {
  await mockLock(page, { locked: true, unlocked: true })
  await page.route((url) => url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/prelaunch/'), (route) =>
    route.fulfill({ status: 403, json: { success: false, error: { code: 'AUTH_009', message: 'Codas is not open yet.' } } }))
  await page.goto(`${BASE}/dashboard`)
  await expect(page).toHaveURL(/\/waitlist$/, { timeout: 15_000 })
})
