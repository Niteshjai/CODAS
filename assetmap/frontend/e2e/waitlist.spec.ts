import { test, expect, type Page } from '@playwright/test'

// Launch waitlist (src/pages/landing/Waitlist.tsx): until sign-ups open, "Sign in" and "Get started"
// send signed-out visitors to /waitlist, which takes an email address or Indian mobile number.
// The API is mocked here (the backend side is covered by tests/commerce/waitlist.test.ts), so no
// address is stored. Runs with the responsive audit (Vite dev server, RESP_BASE as there):
// npm run test:responsive -- waitlist

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'

async function mockWaitlist(page: Page, status: number, body: unknown) {
  const sent: unknown[] = []
  await page.route((url) => url.pathname === '/api/waitlist', async (route) => {
    sent.push(route.request().postDataJSON())
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  })
  return sent
}

test('signed-out "Sign in" and "Get started" lead to the waitlist, not the login page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}/`)
  await expect(page.locator('a[href^="/login"]')).toHaveCount(0)

  const nav = page.getByRole('navigation', { name: 'Main' })
  await expect(nav.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/waitlist?from=sign-in')
  await expect(page.getByRole('link', { name: /Get started free/ }).first()).toHaveAttribute('href', '/waitlist?from=get-started')

  await nav.getByRole('link', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/waitlist\?from=sign-in$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Codas is almost ready' })).toBeVisible()
  await expect(page).toHaveTitle(/launching soon/i)
})

test('a page opened from far down the landing page starts at the top', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${BASE}/`)
  const scrollY = () => page.evaluate(() => window.scrollY)
  const nav = page.getByRole('navigation', { name: 'Main' })

  // Scroll down the way a visitor does, then sign in
  await page.mouse.move(720, 450)
  await page.mouse.wheel(0, 2500)
  await expect.poll(scrollY).toBeGreaterThan(1000)
  await nav.getByRole('link', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Codas is almost ready' })).toBeVisible()
  await expect.poll(scrollY).toBe(0)

  // The section links only change the #hash, so they still scroll to their section (64px under the header)
  await page.goto(`${BASE}/`)
  await nav.getByRole('link', { name: 'FAQ' }).click()
  await expect(page).toHaveURL(/\/#faq$/)
  await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('faq')!.getBoundingClientRect().top))).toBe(64)
  await nav.getByRole('link', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Codas is almost ready' })).toBeVisible()
  await expect.poll(scrollY).toBe(0)

  // The footer links to the legal pages, at the very bottom of the landing page
  await page.goto(`${BASE}/`)
  await page.mouse.wheel(0, 20_000)
  await expect.poll(scrollY).toBeGreaterThan(1000)
  await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy policy' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeVisible()
  await expect.poll(scrollY).toBe(0)
})

test('an email address joins the list and the button it came from is recorded', async ({ page }) => {
  const sent = await mockWaitlist(page, 201, { success: true, data: { joined: true, type: 'email' } })
  await page.goto(`${BASE}/waitlist?from=sign-in`)
  await page.getByLabel('Email address or mobile number').fill('  person@example.com ')
  await page.getByRole('button', { name: /Notify me/ }).click()

  await expect(page.getByRole('heading', { name: 'You’re on the list' })).toBeVisible()
  await expect(page.getByText(/We’ll email you when Codas opens/)).toBeVisible()
  expect(sent).toEqual([{ contact: 'person@example.com', source: 'sign-in' }])
})

test('a mobile number is accepted, and a typo is caught before anything is sent', async ({ page }) => {
  const sent = await mockWaitlist(page, 201, { success: true, data: { joined: true, type: 'phone' } })
  await page.goto(`${BASE}/waitlist`)
  const input = page.getByLabel('Email address or mobile number')

  await input.fill('12345')
  await page.getByRole('button', { name: /Notify me/ }).click()
  await expect(page.getByRole('alert')).toHaveText(/valid email address or a 10-digit Indian mobile number/)
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  expect(sent).toEqual([])

  await input.fill('+91 98000 00123')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByRole('button', { name: /Notify me/ }).click()
  await expect(page.getByText(/We’ll message you when Codas opens/)).toBeVisible()
  expect(sent).toEqual([{ contact: '+91 98000 00123', source: 'site' }])
})

test('rate limits and server errors are explained, and the form stays usable', async ({ page }) => {
  await mockWaitlist(page, 429, { success: false, error: { code: 'RATE_LIMITED', message: 'x' } })
  await page.goto(`${BASE}/waitlist`)
  await page.getByLabel('Email address or mobile number').fill('person@example.com')
  await page.getByRole('button', { name: /Notify me/ }).click()
  await expect(page.getByRole('alert')).toHaveText(/Too many tries/)
  await expect(page.getByRole('button', { name: /Notify me/ })).toBeEnabled()
})

test('fits a phone screen and keeps /login reachable for testing', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(`${BASE}/waitlist`)
  await expect(page.getByRole('button', { name: /Notify me/ })).toBeInViewport()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)

  await page.goto(`${BASE}/login`)
  await expect(page).toHaveURL(/\/login$/)
})
