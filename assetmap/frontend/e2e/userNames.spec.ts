import { test, expect, type Browser, type Page } from '@playwright/test'

// The user's name must always show in full: the dashboard welcome heading, the header profile
// chip, the profile dropdown and the profile page, for short names, names with descenders and
// very long single words, at phone to desktop widths and (from 768 px) with the sidebar open.
// A name element fails if it clips its glyphs (scroll size larger than its box: truncation or
// overflow), ends past the right edge, pushes the profile button off screen, or the page scrolls
// sideways.
//
// Runs with the responsive audit (npm run test:responsive; MOCK_MODE backend + Vite dev server,
// RESP_BASE as there). The signed-in user's name is replaced in the /api/auth/me response.

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'
const NAMES = ['Arjun', 'Gyanendra Pyare', 'Jayaprakashnarayanan Iyer', 'Venkatanarasimharajuvaripeta Raju', 'Q']
const WIDTHS = [320, 375, 768, 1024, 1280, 1440]

type Check = [label: string, selector: string]

async function openAs(browser: Browser, name: string, width: number, url: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  await page.route('**/api/auth/me', async (route) => {
    const res = await route.fetch()
    const json = await res.json()
    if (json?.data?.user) json.data.user.name = name
    await route.fulfill({ response: res, json })
  })
  await page.goto(BASE + url)
  return page
}

function problems(page: Page, checks: Check[]): Promise<string[]> {
  return page.evaluate((checks) => {
    const vw = document.documentElement.clientWidth
    const out: string[] = []
    for (const [label, selector] of checks) {
      const el = [...document.querySelectorAll<HTMLElement>(selector)].find((e) => e.offsetParent !== null)
      if (!el) { out.push(`${label}: not found`); continue }
      if (el.scrollHeight > el.clientHeight + 1) out.push(`${label}: clipped vertically`)
      if (el.scrollWidth > el.clientWidth + 1) out.push(`${label}: clipped horizontally`)
      if (el.getBoundingClientRect().right > vw + 1) out.push(`${label}: past the right edge`)
    }
    const profile = document.querySelector('button[aria-label="Profile menu"]')
    if (profile && profile.getBoundingClientRect().right > vw + 1) out.push('profile button past the right edge')
    if (document.documentElement.scrollWidth > vw) out.push('page scrolls sideways')
    return out
  }, checks)
}

// One page load per name, resized between widths: reloading per width trips the API rate limit
async function checkDashboard(page: Page, width: number, sidebar: boolean): Promise<string[]> {
  await page.setViewportSize({ width, height: 900 })
  await page.waitForTimeout(400)
  const checks: Check[] = [['heading', 'h1']]
  if (width >= 768) checks.push(['header chip', 'button[aria-label="Profile menu"] span span'])
  const found = await problems(page, checks)
  await page.click('button[aria-label="Profile menu"]')
  found.push(...(await problems(page, [['dropdown', 'button[aria-label="Profile menu"] + div p']])))
  await page.click('button[aria-label="Profile menu"]')   // close it again
  return [...new Set(found)].map((f) => `${width}${sidebar ? ' sidebar open' : ''}: ${f}`)
}

for (const name of NAMES) {
  test(`name "${name}" shows in full on the dashboard and profile`, async ({ browser }) => {
    const failures: string[] = []

    const page = await openAs(browser, name, WIDTHS[WIDTHS.length - 1], '/dashboard')
    await page.getByRole('heading', { name: /^Welcome,/ }).waitFor({ timeout: 30_000 })
    for (const width of WIDTHS) failures.push(...(await checkDashboard(page, width, false)))
    // The sidebar toggle exists from 768 px: open it on desktop, then walk the widths again
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.click('button[aria-label="Toggle Sidebar"]')
    for (const width of WIDTHS.filter((w) => w >= 768)) failures.push(...(await checkDashboard(page, width, true)))
    await page.close()

    const profile = await openAs(browser, name, 320, '/profile')
    await profile.getByRole('heading', { name, exact: true }).waitFor({ timeout: 30_000 })
    for (const width of [320, 1024]) {
      await profile.setViewportSize({ width, height: 900 })
      await profile.waitForTimeout(300)
      failures.push(...(await problems(profile, [['profile page', 'h2']])).map((f) => `profile ${width}: ${f}`))
    }
    await profile.close()

    expect(failures).toEqual([])
  })
}
