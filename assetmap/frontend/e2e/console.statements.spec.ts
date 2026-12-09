// Console statements flow: upload a synthetic PDF, see it in the list, open the analysed statement, record a review.
// The organisation (with a consented sandbox customer and one ANALYSED synthetic PDF statement that carries an integrity
// signal) comes from the gateway's e2e fixture; nothing here is a real document.
//
// The seeded statement was analysed by the fixture with a stub classifier. The statement uploaded through the page is parsed
// by the running gateway, which classifies through the backend's internal route: when the backend is not running (the default
// for `npm run test:e2e`) it stays "parsed", and the test says so; start a backend with the same INTERNAL_SERVICE_SECRET as the
// gateway (BACKEND_INTERNAL_URL set) and run with E2E_STATEMENT_ANALYSIS=1 to also wait for "analysed".
import { test, expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stepNow, totp } from './totp'

const GATEWAY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../b2b_gateway')
const PASSWORD = 'statements flow passphrase for the console'
const WAIT_FOR_ANALYSIS = process.env.E2E_STATEMENT_ANALYSIS === '1'

function fixture(...args: string[]): string {
  return execFileSync('npx', ['tsx', 'src/testing/e2eOrg.ts', ...args], { cwd: GATEWAY_DIR, encoding: 'utf8', shell: process.platform === 'win32' })
}

let org: { orgId: string; inviteUrl: string; customerId: string; statementId: string }
let dir = ''
let samplePdf = ''

test.beforeAll(() => {
  const line = fixture('create').split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith('E2E_ORG {'))
  if (!line) throw new Error('the gateway fixture did not create an organisation')
  org = JSON.parse(line.slice('E2E_ORG '.length))
  dir = mkdtempSync(path.join(os.tmpdir(), 'stmt-e2e-'))
  samplePdf = path.join(dir, 'synthetic-statement.pdf')
  fixture('sample-pdf', samplePdf)
})
test.afterAll(() => {
  if (org?.orgId) fixture('destroy', org.orgId)
  if (dir) rmSync(dir, { recursive: true, force: true })
})

async function enrol(page: Page) {
  await page.goto(`/console/accept-invite${new URL(org.inviteUrl).hash}`)
  await page.getByRole('button', { name: 'Set up authenticator' }).click()
  const secret = ((await page.getByTestId('totp-secret').textContent()) ?? '').replace(/\s/g, '')
  await page.locator('#new-password').fill(PASSWORD)
  await page.locator('#confirm-password').fill(PASSWORD)
  await page.locator('#setup-code').fill(totp(secret, stepNow()))
  await page.getByRole('button', { name: 'Finish setup' }).click()
  await page.getByTestId('recovery-codes').waitFor()
  await page.getByRole('checkbox', { name: /saved my recovery codes/ }).click()
  await page.getByRole('button', { name: 'Continue to the console' }).click()
  await expect(page).toHaveURL(/\/console\/overview$/)
}

test('upload a synthetic PDF, find it in the list, open an analysed statement and record a review', async ({ page }) => {
  test.setTimeout(240_000)
  await enrol(page)

  // ── The list shows the seeded, analysed statement
  await page.getByRole('navigation', { name: 'Console' }).first().getByRole('link', { name: 'Statements', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Bank statements', level: 1 })).toBeVisible()
  const seededLink = page.locator(`a[href="/console/statements/${org.statementId}"]`)
  await expect(seededLink).toBeVisible()
  await expect(page.getByRole('note')).toContainText('Decision support, requires human review')

  // ── Upload through the dialog: the file goes to the multipart route, the page says it is being read
  await page.getByRole('button', { name: 'Upload statement' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('#st-customer').fill(org.customerId)
  await dialog.locator('#st-file').setInputFiles(samplePdf)
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click()
  await expect(page.getByText('Statement received. It is being read and analysed.')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // The list now holds two statements; the new one is read by the gateway's worker
  await expect(page.locator('tbody tr')).toHaveCount(2, { timeout: 20_000 })
  const statusOfNew = async () => {
    await page.reload()
    const rows = page.locator('tbody tr')
    await expect(rows).toHaveCount(2)
    const other = rows.filter({ hasNot: page.locator(`a[href="/console/statements/${org.statementId}"]`) })
    return ((await other.locator('td').nth(4).textContent()) ?? '').trim().toLowerCase()
  }
  await expect.poll(statusOfNew, { timeout: 90_000, intervals: [3000] }).toMatch(/parsed|analysing|analysed|needs manual review/)
  if (WAIT_FOR_ANALYSIS) await expect.poll(statusOfNew, { timeout: 120_000, intervals: [4000] }).toMatch(/analysed/)

  // ── The analysed statement: reading quality, analysis, a signal to review, rows beside the source page
  await seededLink.click()
  await expect(page).toHaveURL(new RegExp(`/console/statements/${org.statementId}$`))
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Statement ')
  await expect(page.getByText('Reading quality')).toBeVisible()
  await expect(page.getByText('Verified income / month')).toBeVisible()
  await expect(page.getByRole('heading', { name: /Signals for human review \(\d+\)/ })).toBeVisible()
  await expect(page.getByText('Rows and source page')).toBeVisible()
  await expect(page.getByRole('img', { name: /page/i }).first()).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('main [role="alert"]')).toHaveCount(0)

  // ── Record a review: the outcome vocabulary is "Reviewed: benign", never a decision
  const card = page.getByRole('button', { name: 'Reviewed: benign' }).first()
  await page.getByRole('textbox', { name: /Note \(optional/ }).first().fill('Checked against the bank portal.')
  await card.click()
  await expect(page.getByText(/Review history \(1\)/)).toBeVisible({ timeout: 15_000 })
  const body = (await page.locator('main').innerText()).toLowerCase()
  for (const w of ['fraud', 'fake', 'forged', 'verdict', 'approve', 'reject']) expect(body, `the page must not say "${w}"`).not.toContain(w)

  // ── The review statistics page counts the outcome (observed review outcomes, not accuracy)
  await page.goto('/console/statement-review-stats')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.locator('main [role="alert"]')).toHaveCount(0)
})
