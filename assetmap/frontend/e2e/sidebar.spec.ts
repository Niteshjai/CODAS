import { test, expect, type Page } from '@playwright/test'

// Dashboard sidebar (src/pages/Dashboard.tsx). Runs with the responsive audit (MOCK_MODE backend +
// Vite dev server, RESP_BASE as there): npm run test:responsive -- sidebar

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'
const SECTIONS = [
  'Overview', 'Asset Discovery', 'Property', 'Unclaimed', 'Govt. Benefits', 'Analytics', 'Loan Eligibility',
  'Insurance Gap', 'Family Vault', 'Ancestral Property', 'Digital Will', 'Documents',
]

const nav = (page: Page) => page.getByRole('navigation', { name: 'Dashboard sections' })
const item = (page: Page, label: string) =>
  nav(page).getByRole('button', { name: new RegExp(`^${label}( \\(Pro feature\\))?$`) })

test('desktop: every section has its own icon, one is current, locked ones say Pro', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${BASE}/dashboard`)
  await expect(item(page, 'Overview')).toBeVisible({ timeout: 15_000 })

  // No two sections share an icon (Property and Ancestral Property used to)
  // The first svg of each button is its icon (locked sections also carry a small lock)
  const perButton = await nav(page).locator('button').evaluateAll((btns) =>
    btns.map((b) => [...(b.querySelector('svg')?.classList ?? [])].find((c) => c.startsWith('lucide-') && c !== 'lucide-icon') ?? ''))
  expect(perButton).toHaveLength(SECTIONS.length)
  expect(perButton.every(Boolean)).toBe(true)
  expect(new Set(perButton).size).toBe(SECTIONS.length)

  // Exactly one current section, and it follows clicks
  await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(1)
  await expect(item(page, 'Overview')).toHaveAttribute('aria-current', 'page')
  await item(page, 'Asset Discovery').click()
  await expect(item(page, 'Asset Discovery')).toHaveAttribute('aria-current', 'page')
  await expect(nav(page).locator('[aria-current="page"]')).toHaveCount(1)

  // Locked sections are announced as Pro features and show a PRO chip when expanded
  const locked = nav(page).locator('button[data-locked="true"]')
  const lockedCount = await locked.count()
  for (let i = 0; i < lockedCount; i++) {
    await expect(locked.nth(i)).toHaveAccessibleName(/\(Pro feature\)$/)
  }

  // Expand: labels and PRO chips appear, the toggle reports its state
  const toggle = page.getByRole('button', { name: 'Toggle Sidebar' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(nav(page).getByText('Insurance Gap', { exact: true })).toBeVisible()
  await expect(nav(page).getByText('PRO', { exact: true })).toHaveCount(lockedCount)
  await expect(page.getByRole('button', { name: /^(Upgrade|Manage plan)$/ })).toBeVisible()

  // Collapse again: labels go, the rail shows a label on hover instead
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(nav(page).getByText('Insurance Gap', { exact: true })).toHaveCount(0)
  await item(page, 'Insurance Gap').hover()
  await expect(page.locator('aside').getByText('Insurance Gap', { exact: true })).toBeVisible()
})

test('short desktop window: the collapsed rail never overlaps the bottom buttons', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 })
  await page.goto(`${BASE}/dashboard`)
  await expect(item(page, 'Overview')).toBeVisible({ timeout: 15_000 })
  const navBox = await nav(page).boundingBox()
  const logoutBox = await page.getByRole('button', { name: 'Log out' }).boundingBox()
  expect(navBox && logoutBox).toBeTruthy()
  expect(navBox!.y + navBox!.height).toBeLessThanOrEqual(logoutBox!.y)
  // The last section is still reachable by scrolling the rail
  await item(page, 'Documents').scrollIntoViewIfNeeded()
  await expect(item(page, 'Documents')).toBeInViewport()
})

test('phone: the drawer opens with labels and closes after choosing a section', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${BASE}/dashboard`)
  await page.getByRole('button', { name: 'Open sidebar' }).click({ timeout: 15_000 })
  const toggle = page.getByRole('button', { name: 'Toggle Sidebar' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(nav(page).getByText('Loan Eligibility', { exact: true })).toBeVisible()
  await item(page, 'Loan Eligibility').click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(item(page, 'Loan Eligibility')).toHaveAttribute('aria-current', 'page')
})

test('laptop screen: every section and the bottom buttons fit without scrolling, open or collapsed', async ({ page }) => {
  // A 1366x768 laptop leaves about 650px for the page once the browser's own bars are drawn
  await page.setViewportSize({ width: 1366, height: 650 })
  await page.goto(`${BASE}/dashboard`)
  await expect(item(page, 'Overview')).toBeVisible({ timeout: 15_000 })
  const toggle = page.getByRole('button', { name: 'Toggle Sidebar' })

  for (const open of [false, true]) {
    if (open) await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', String(open))
    await page.waitForTimeout(400) // width transition
    const overflow = await nav(page).evaluate((el) => el.scrollHeight - el.clientHeight)
    expect(overflow, `sections overflow the ${open ? 'open' : 'collapsed'} sidebar`).toBeLessThanOrEqual(1)
    for (const label of SECTIONS) await expect(item(page, label)).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('button', { name: /^(Upgrade|Manage plan)$/ })).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('button', { name: 'Log out' })).toBeInViewport({ ratio: 1 })
  }
})
