// Console smoke test: enrol the first owner from an invitation link, open every page, create a
// sandbox API key, step up to invite a member, sign out, and sign back in with a recovery code.
// The organisation is created and destroyed through the gateway's e2e fixture (local DB only).
import { test, expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { nextCode, stepNow, totp } from './totp'

const GATEWAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../b2b_gateway')
const PASSWORD = 'smoke test passphrase for the console'

function fixture(...args: string[]): string {
  return execFileSync('npx', ['tsx', 'src/testing/e2eOrg.ts', ...args], { cwd: GATEWAY_DIR, encoding: 'utf8', shell: process.platform === 'win32' })
}

let org: { orgId: string; ownerEmail: string; inviteUrl: string }

test.beforeAll(() => {
  const line = fixture('create').split(/\r?\n/).find(l => l.startsWith('E2E_ORG {'))
  if (!line) throw new Error('the gateway fixture did not create an organisation')
  org = JSON.parse(line.slice('E2E_ORG '.length))
})

test.afterAll(() => {
  if (org?.orgId) fixture('destroy', org.orgId)
})

/** No page should land on the error state. */
async function expectNoErrorState(page: Page) {
  await expect(page.locator('main [role="alert"]')).toHaveCount(0)
}

test('owner enrols, uses every page, steps up, signs out and back in', async ({ page }) => {
  const consoleErrors: string[] = []
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })

  // ── Enrolment from the invitation link (token in the fragment)
  const token = new URL(org.inviteUrl).hash
  await page.goto(`/console/accept-invite${token}`)
  await expect(page.getByRole('heading', { name: /Join Console Smoke/ })).toBeVisible()
  await expect(page).toHaveURL(/\/console\/accept-invite$/) // fragment removed from the address bar
  await page.getByRole('button', { name: 'Set up authenticator' }).click()
  await expect(page.getByTestId('totp-qr').locator('svg')).toBeVisible()
  const secret = (await page.getByTestId('totp-secret').textContent())!.replace(/\s/g, '')
  await page.locator('#new-password').fill(PASSWORD)
  await page.locator('#confirm-password').fill(PASSWORD)
  let used = stepNow()
  await page.locator('#setup-code').fill(totp(secret, used))
  await page.getByRole('button', { name: 'Finish setup' }).click()

  await expect(page.getByTestId('recovery-codes')).toBeVisible()
  const codes = (await page.getByTestId('recovery-codes').locator('li').allTextContents()).map(s => s.trim())
  expect(codes).toHaveLength(10)
  await page.getByRole('checkbox', { name: /saved my recovery codes/ }).click()
  await page.getByRole('button', { name: 'Continue to the console' }).click()

  // ── Every page in the menu opens without an error
  await expect(page).toHaveURL(/\/console\/overview$/)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  const nav = page.getByRole('navigation', { name: 'Console' }).first()
  // The menu renders once the session has loaded; reading it earlier returns nothing
  await expect(nav.getByRole('link', { name: 'Your account', exact: true })).toBeVisible()
  const labels = (await nav.getByRole('link').allTextContents()).map(l => l.trim())
  expect(labels).toEqual(expect.arrayContaining(['Overview', 'API keys', 'Webhooks', 'Consents', 'Customers', 'Assessments', 'Usage & billing', 'Audit log', 'Team', 'Branding', 'Your account']))
  // CONSOLE_SHOTS=<dir> also saves a light and dark screenshot of each page for visual review
  const shots = process.env.CONSOLE_SHOTS
  for (const label of labels) {
    await nav.getByRole('link', { name: label, exact: true }).click()
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0)
    await expectNoErrorState(page)
    if (shots) {
      const name = label.toLowerCase().replace(/[^a-z]+/g, '-')
      await page.screenshot({ path: path.join(shots, `${name}-light.png`), fullPage: true })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.waitForTimeout(500) // the theme fades over 350 ms
      await page.screenshot({ path: path.join(shots, `${name}-dark.png`), fullPage: true })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
  }

  // ── Create a sandbox API key: the secret is shown once
  await nav.getByRole('link', { name: 'API keys', exact: true }).click()
  await page.getByTestId('create-key').click()
  await page.getByTestId('key-name').fill('Smoke key')
  await page.getByRole('dialog').getByRole('checkbox').first().click()
  await page.getByTestId('create-key-submit').click()
  await expect(page.getByTestId('secret-value')).toContainText(/\S{20,}/)
  await page.getByRole('button', { name: 'I have saved it' }).click()
  await expect(page.getByTestId('key-row')).toHaveCount(1)

  // ── Inviting a member needs step-up: the dialog asks for a fresh code, then the call goes through
  await nav.getByRole('link', { name: 'Team', exact: true }).click()
  await page.getByRole('button', { name: 'Invite member' }).click()
  await page.locator('#invite-email').fill(`analyst-${Date.now()}@example.test`)
  await page.locator('#invite-role').click()
  await page.getByRole('option', { name: /analyst/i }).click()
  await page.getByRole('button', { name: 'Send invite' }).click()
  await expect(page.getByRole('heading', { name: 'Confirm it’s you' })).toBeVisible()
  const fresh = await nextCode(secret, used)
  used = fresh.step
  await page.locator('#step-up-code').fill(fresh.code)
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page.locator('#invite-url')).toHaveValue(/\/console\/accept-invite#ami_/)

  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // ── Dark mode renders the same page
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

  // ── Sign out, then sign in with a recovery code
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/console\/login$/)
  await page.goto('/console/overview')
  await expect(page).toHaveURL(/\/console\/login$/) // no session: back to sign-in
  await page.locator('#email').fill(org.ownerEmail)
  await page.locator('#password').fill(PASSWORD)
  await page.locator('#code').fill(codes[0])
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/console\/overview$/)

  // A used recovery code is refused the second time
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/console\/login$/)
  await page.locator('#email').fill(org.ownerEmail)
  await page.locator('#password').fill(PASSWORD)
  await page.locator('#code').fill(codes[0])
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page).toHaveURL(/\/console\/login$/)

  // Expected 401s (the session check before sign-in) are not errors worth failing on
  expect(consoleErrors.filter(e => !/401|Failed to load resource/.test(e))).toEqual([])
})
