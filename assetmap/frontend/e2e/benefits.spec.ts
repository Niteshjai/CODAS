import { test, expect, type Page } from '@playwright/test'

// Govt. Benefits tab (src/components/benefits/GovtBenefits.tsx). GET /api/benefits is stubbed so
// each state renders the same way every run. Runs with the responsive audit (MOCK_MODE backend +
// Vite dev server, RESP_BASE as there): npm run test:responsive -- benefits

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'

const life = {
  scheme: 'PMJJBY', name: 'Pradhan Mantri Jeevan Jyoti Bima Yojana', kind: 'LIFE_COVER', coverPaise: 20_000_000,
  confidence: 'HIGH', status: 'ACTIVE', lastPaidOn: '2026-05-28', lastAmountPaise: 43_600, firstSeenOn: '2025-05-28',
  paymentsSeen: 2, coveredUntil: '2027-05-31', frequency: null,
  account: { institution: 'State Bank of India', last4: '8877' },
}
const accident = {
  ...life, scheme: 'PMSBY', name: 'Pradhan Mantri Suraksha Bima Yojana', kind: 'ACCIDENT_COVER',
  status: 'LAPSED', lastPaidOn: '2025-05-30', lastAmountPaise: 2_000, coveredUntil: '2026-05-31', confidence: 'MEDIUM',
}
const pension = { scheme: 'APY', name: 'Atal Pension Yojana', kind: 'PENSION', coverPaise: null }

async function stub(page: Page, data: unknown) {
  await page.route((url) => url.pathname === '/api/benefits', (route) =>
    route.fulfill({ json: { success: true, data } }))
}

test('found schemes show cover, last payment, status and what the family should do', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, {
    asOf: '2026-12-21', found: [life, accident], notFound: [pension], bankAccountsLinked: 2, historyFrom: '2025-05-01',
  })
  await page.goto(`${BASE}/dashboard?tab=benefits`)

  await expect(page.getByRole('heading', { name: 'Government Benefits' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('navigation', { name: 'Dashboard sections' }).getByRole('button', { name: 'Govt. Benefits' }))
    .toHaveAttribute('aria-current', 'page')

  const lifeCard = page.getByRole('article', { name: /your family gets ₹2,00,000/ })
  await expect(lifeCard).toBeVisible()
  await expect(lifeCard.getByText('Active', { exact: true })).toBeVisible()
  await expect(lifeCard.getByText(/₹436 on 28 May 2026 from State Bank of India ••8877/)).toBeVisible()
  await expect(lifeCard.getByText('31 May 2027')).toBeVisible()
  await expect(lifeCard.getByRole('link', { name: /Family Vault/ })).toHaveAttribute('href', '/dashboard?tab=family')

  const accidentCard = page.getByRole('article', { name: /accident causes death/ })
  await expect(accidentCard.getByText('May have ended', { exact: true })).toBeVisible()
  await expect(accidentCard.getByText(/didn't see this year's renewal debit/)).toBeVisible()
  await expect(accidentCard.getByText(/Likely, not certain/)).toBeVisible()

  await expect(page.getByRole('heading', { name: 'Not found in your linked accounts' })).toBeVisible()
  await expect(page.getByText(/fixed pension of ₹1,000 to ₹5,000/)).toBeVisible()
})

test('a cover ending within 45 days asks the user to keep the premium in the account', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, { asOf: '2027-05-01', found: [life], notFound: [], bankAccountsLinked: 1, historyFrom: '2025-05-01' })
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByText(/Keep at least ₹436 in State Bank of India ••8877/)).toBeVisible({ timeout: 15_000 })
})

test('no linked bank: asks to link one instead of claiming nothing was found', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stub(page, {
    asOf: '2026-12-21', found: [], notFound: [life, accident, pension].map(({ scheme, name, kind, coverPaise }) => ({ scheme, name, kind, coverPaise })),
    bankAccountsLinked: 0, historyFrom: null,
  })
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByRole('heading', { name: 'Link a bank account to check' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('link', { name: 'Link a bank account' })).toHaveAttribute('href', '/consent')
  await expect(page.getByText('Not found in your linked accounts')).toHaveCount(0)
  // Fits a phone: nothing wider than the screen
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('a failed check offers a retry', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route((url) => url.pathname === '/api/benefits', (route) =>
    route.fulfill({ status: 500, json: { success: false, error: { code: 'INTERNAL_ERROR', message: 'Failed' } } }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByText("We couldn't check your government benefits")).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('button', { name: /try again|retry/i })).toBeVisible()
})

// PM-KISAN
const kisanBase = {
  name: 'Pradhan Mantri Kisan Samman Nidhi', yearlyPaise: 600_000,
  land: null, lastCredit: null, creditsInWindow: 0, receivedInWindowPaise: 0,
}
const withKisan = (kisan: object, over: object = {}) => ({
  asOf: '2026-12-21', found: [life], notFound: [pension], bankAccountsLinked: 1, historyFrom: '2025-05-01',
  kisan: { ...kisanBase, ...kisan }, ...over,
})
const farm = { parcels: 1, hectares: 1.01, places: ['Nashik, Maharashtra'], ownership: 'SELF' }

test('PM-KISAN: farm land and no payment asks three questions, then points to the official portal', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stub(page, withKisan({ status: 'MAY_QUALIFY', land: farm }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)

  await expect(page.getByRole('heading', { name: 'You may be missing this' })).toBeVisible({ timeout: 15_000 })
  const card = page.getByRole('article', { name: /PM-KISAN: ₹6,000 a year/ })
  await expect(card.getByText('You may qualify', { exact: true })).toBeVisible()
  await expect(card.getByText(/1\.01 hectares \(about 2\.5 acres\) of farm land in Nashik, Maharashtra, in your name/)).toBeVisible()
  await expect(card.getByText(/No PM-KISAN payment reached any of your linked accounts/)).toBeVisible()

  const q = (name: RegExp) => card.getByRole('group', { name })
  // Nothing answered yet: no verdict
  await expect(card.getByText(/Apply for free/)).toHaveCount(0)
  await q(/pay income tax/).getByLabel('Yes').check()
  await expect(card.getByText(/usually means your family can't get PM-KISAN/)).toBeVisible()
  await expect(card.getByText(/Apply for free/)).toHaveCount(0)

  await q(/pay income tax/).getByLabel('No').check()
  await q(/work for the government/).getByLabel('No').check()
  await expect(card.getByText(/Apply for free/)).toHaveCount(0)
  await q(/doctor, engineer/).getByLabel('No').check()
  await expect(card.getByText(/Three times “No”\? Apply for free/)).toBeVisible()
  const portal = card.getByRole('link', { name: /Open the official portal/ })
  await expect(portal).toHaveAttribute('href', 'https://pmkisan.gov.in/')
  await expect(portal).toHaveAttribute('target', '_blank')

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('PM-KISAN: payments received show under "You have these"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, withKisan({
    status: 'RECEIVING', creditsInWindow: 2, receivedInWindowPaise: 400_000,
    lastCredit: { on: '2026-08-02', amountPaise: 200_000, account: { institution: 'HDFC Bank', last4: '1234' } },
  }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByRole('heading', { name: 'You have these' })).toBeVisible({ timeout: 15_000 })
  const card = page.getByRole('article', { name: 'You receive PM-KISAN farm income support' })
  await expect(card.getByText(/₹2,000 on 2 Aug 2026 into HDFC Bank ••1234/)).toBeVisible()
  await expect(card.getByText('₹4,000 in 2 payments')).toBeVisible()
  await expect(card.getByText(/Payments stop when the landholder dies/)).toBeVisible()
  await expect(page.getByRole('heading', { name: /You may be missing/ })).toHaveCount(0)
})

test('PM-KISAN: payments that stopped point to the status check', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, withKisan({
    status: 'STOPPED', land: farm,
    lastCredit: { on: '2025-06-01', amountPaise: 200_000, account: { institution: 'HDFC Bank', last4: '1234' } },
  }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  const card = page.getByRole('article', { name: /PM-KISAN payments seem to have stopped/ })
  await expect(card.getByText('Payments stopped', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(card.getByText(/₹2,000 on 1 Jun 2025 into HDFC Bank ••1234/)).toBeVisible()
  await expect(card.getByRole('link', { name: /Check your status on the official portal/ })).toHaveAttribute('href', 'https://pmkisan.gov.in/')
})

test('PM-KISAN: no farm land offers to add it, opening the farm land form', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, withKisan({ status: 'NO_FARM_LAND' }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByText(/We didn't find farm land in your records/)).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: 'Add your farm land' }).click()
  await expect(page.getByRole('heading', { name: 'Enter details' })).toBeVisible()
  await expect(page.getByText('← Change category')).toBeVisible()
})

const apyCheck = (status: string, age: object | null = { min: 31, max: 31 }) => ({
  status, age, joiningAge: { min: 18, max: 40 }, infoUrl: 'https://pfrda.org.in/web/pfrda/schemes/atal-pension-yojana-apy',
})

test('APY: aged 18 to 40 with no contribution asks about income tax, then points to PFRDA', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stub(page, withKisan({ status: 'NO_FARM_LAND' }, { apy: apyCheck('CAN_JOIN') }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)

  await expect(page.getByRole('heading', { name: 'You may be missing this' })).toBeVisible({ timeout: 15_000 })
  const card = page.getByRole('article', { name: /Atal Pension Yojana: a fixed pension from age 60/ })
  await expect(card.getByText('You may qualify', { exact: true })).toBeVisible()
  await expect(card.getByText(/Your Aadhaar KYC says you are 31\. You can join from 18 to 40\./)).toBeVisible()
  await expect(card.getByText(/No Atal Pension Yojana contribution left your linked bank accounts since 1 May 2025/)).toBeVisible()
  // The pension is no longer listed as "not found"
  await expect(page.getByText(/fixed pension of ₹1,000 to ₹5,000/)).toHaveCount(0)

  const tax = card.getByRole('group', { name: 'Have you ever paid income tax?' })
  await expect(card.getByText(/You can likely join/)).toHaveCount(0)
  await tax.getByLabel('Yes').check()
  await expect(card.getByText(/anyone who pays or has paid income tax can’t join/)).toBeVisible()
  await expect(card.getByRole('link', { name: /Read the rules on PFRDA's site/ }))
    .toHaveAttribute('href', 'https://pfrda.org.in/web/pfrda/schemes/atal-pension-yojana-apy')

  await tax.getByLabel('No').check()
  await expect(card.getByText('You can likely join', { exact: true })).toBeVisible()
  await expect(card.getByText(/Codas never applies for you and never charges/)).toBeVisible()
  const info = card.getByRole('link', { name: /Read about Atal Pension Yojana on PFRDA's site/ })
  await expect(info).toHaveAttribute('target', '_blank')
  await expect(info).toHaveAttribute('rel', /noopener/)

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('APY: a year-only birth date shows both possible ages; PM-KISAN and APY together say "these"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, withKisan({ status: 'MAY_QUALIFY', land: farm }, { apy: apyCheck('CAN_JOIN', { min: 35, max: 36 }) }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByRole('heading', { name: 'You may be missing these' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/Your Aadhaar KYC says you are 35 or 36\./)).toBeVisible()
  await expect(page.getByRole('article', { name: /PM-KISAN: ₹6,000 a year/ })).toBeVisible()
})

test('APY: past the joining age, the pension is not suggested at all', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, withKisan({ status: 'RECEIVING', creditsInWindow: 1, receivedInWindowPaise: 200_000 }, {
    apy: apyCheck('OUTSIDE_JOINING_AGE', { min: 55, max: 55 }),
  }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByRole('heading', { name: 'You have these' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/fixed pension of ₹1,000 to ₹5,000/)).toHaveCount(0)
  await expect(page.getByRole('article', { name: /Atal Pension Yojana: a fixed pension/ })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: /You may be missing/ })).toHaveCount(0)
})

test('APY: unknown age keeps the pension under "Not found"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, withKisan({ status: 'RECEIVING', creditsInWindow: 1, receivedInWindowPaise: 200_000 }, { apy: apyCheck('UNKNOWN', null) }))
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByRole('heading', { name: 'Not found in your linked accounts' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/fixed pension of ₹1,000 to ₹5,000/)).toBeVisible()
  await expect(page.getByRole('article', { name: /Atal Pension Yojana: a fixed pension/ })).toHaveCount(0)
})

// "Not for me" and the counts behind "Measure, then widen" (backend src/accounts/benefitCards.ts).
// The writes are stubbed too, and recorded, so each test can check what the page sent.
type Sent = { method: string; path: string; body: unknown }
async function stubWrites(page: Page, opts: { failHide?: boolean } = {}) {
  const sent: Sent[] = []
  await page.route((url) => url.pathname.startsWith('/api/benefits/'), (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    sent.push({ method: req.method(), path, body: req.postDataJSON() ?? null })
    if (opts.failHide && path === '/api/benefits/dismissals') {
      return route.fulfill({ status: 500, json: { success: false, error: { code: 'GENERAL_002', message: 'Failed' } } })
    }
    return route.fulfill({ json: { success: true, data: {} } })
  })
  // The official sites never load in tests
  await page.route(/^https:\/\/(pfrda\.org\.in|pmkisan\.gov\.in)\//, (route) => route.fulfill({ contentType: 'text/html', body: '<p>official site</p>' }))
  return sent
}
const both = (over: object = {}) => withKisan({ status: 'MAY_QUALIFY', land: farm }, {
  apy: apyCheck('CAN_JOIN'), suggestions: ['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN'], hidden: [], ...over,
})
const apyCard = (page: Page) => page.getByRole('article', { name: /Atal Pension Yojana: a fixed pension from age 60/ })
const kisanCard = (page: Page) => page.getByRole('article', { name: /PM-KISAN: ₹6,000 a year/ })

test('"Not for me" hides a suggestion, offers it back, and "Show it again" restores it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stub(page, both())
  const sent = await stubWrites(page)
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByRole('heading', { name: 'You may be missing these' })).toBeVisible({ timeout: 15_000 })

  await apyCard(page).getByRole('button', { name: 'Not for me: hide the Atal Pension Yojana suggestion' }).click()
  await expect(apyCard(page)).toHaveCount(0)
  await expect(kisanCard(page)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'You may be missing this' })).toBeVisible()
  await expect(page.getByText('You hid 1 suggestion with “Not for me”.')).toBeVisible()
  // The card is gone, so focus moves to the way back
  const showAgain = page.getByRole('button', { name: 'Show it again' })
  await expect(showAgain).toBeFocused()
  // Hiding it doesn't move it to "Not found"
  await expect(page.getByText(/fixed pension of ₹1,000 to ₹5,000/)).toHaveCount(0)
  expect(sent).toEqual([{ method: 'POST', path: '/api/benefits/dismissals', body: { card: 'APY_CAN_JOIN' } }])

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)

  await showAgain.click()
  await expect(apyCard(page)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'You may be missing these' })).toBeFocused()
  await expect(page.getByText(/You hid/)).toHaveCount(0)
  expect(sent[1]).toEqual({ method: 'DELETE', path: '/api/benefits/dismissals/APY_CAN_JOIN', body: null })
})

test('a suggestion hidden earlier stays hidden when the page loads', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, both({ suggestions: ['KISAN_MAY_QUALIFY'], hidden: ['APY_CAN_JOIN'] }))
  await stubWrites(page)
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(kisanCard(page)).toBeVisible({ timeout: 15_000 })
  await expect(apyCard(page)).toHaveCount(0)
  await expect(page.getByText('You hid 1 suggestion with “Not for me”.')).toBeVisible()
})

test('with every suggestion hidden, only the line to show them again is left', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, both({ suggestions: [], hidden: ['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN'] }))
  const sent = await stubWrites(page)
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await expect(page.getByText('You hid 2 suggestions with “Not for me”.')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: /You may be missing/ })).toHaveCount(0)
  await expect(kisanCard(page)).toHaveCount(0)

  await page.getByRole('button', { name: 'Show them again' }).click()
  await expect(kisanCard(page)).toBeVisible()
  await expect(apyCard(page)).toBeVisible()
  expect(sent.map(s => `${s.method} ${s.path}`).sort()).toEqual([
    'DELETE /api/benefits/dismissals/APY_CAN_JOIN', 'DELETE /api/benefits/dismissals/KISAN_MAY_QUALIFY',
  ])
})

test('if "Not for me" fails, the card comes back and the page says so', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, both())
  await stubWrites(page, { failHide: true })
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  await kisanCard(page).getByRole('button', { name: /^Not for me/ }).click()
  await expect(page.getByText("We couldn't hide that suggestion. Please try again.")).toBeVisible()
  await expect(kisanCard(page)).toBeVisible()
  await expect(page.getByText(/You hid/)).toHaveCount(0)
})

test('opening the official site is counted for the suggestion, never with the answers', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await stub(page, both())
  const sent = await stubWrites(page)
  await page.goto(`${BASE}/dashboard?tab=benefits`)
  const card = apyCard(page)
  await card.getByRole('group', { name: 'Have you ever paid income tax?' }).getByLabel('No').check()
  // Answering sends nothing
  expect(sent).toEqual([])
  const popup = page.waitForEvent('popup')
  await card.getByRole('link', { name: /Read about Atal Pension Yojana on PFRDA's site/ }).click()
  await (await popup).close()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toEqual({ method: 'POST', path: '/api/benefits/events', body: { card: 'APY_CAN_JOIN', event: 'opened_link' } })
})
