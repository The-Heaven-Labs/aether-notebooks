import { expect, test, type Page } from '@playwright/test'
import { registerAndOnboard, tokenFromPage } from './helpers'

// Opt out of the global kill switch in playwright.config.ts: these tests exist
// to drive the first-run redirect and the tours.
test.use({ storageState: { cookies: [], origins: [] } })

/**
 * Reads the tour progress document through the same endpoint the UI uses, so
 * assertions observe the server's view rather than optimistic client state.
 */
async function onboardingTours(page: Page): Promise<Record<string, { status: string }>> {
  const token = await tokenFromPage(page)
  const res = await page.request.get('/api/v1/onboarding', {
    headers: { Authorization: `Bearer ${token}` },
  })
  expect(res.ok()).toBeTruthy()
  return ((await res.json()) as { tours: Record<string, { status: string }> }).tours
}

/** A fresh suffix per test: Date.now() alone collides across parallel workers. */
function uniqueSuffix(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

test.describe('First Light onboarding', () => {
  test('first run lands on the starter notebook and the tour advances on a real run', async ({ page }) => {
    test.setTimeout(90_000)
    await registerAndOnboard(page, uniqueSuffix('onboarding'), undefined, { onboarding: true })

    // `?tour=first-notebook` is consumed by the tour host as soon as progress
    // loads (it rewrites the URL to drop the param), so assert the starter
    // notebook destination and then the tour surface it opened.
    await expect(page).toHaveURL(/\/notebooks\/[0-9a-f-]+/, { timeout: 15_000 })
    await expect(page.getByRole('heading', { name: 'Your first notebook', level: 1 })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(
      page.getByRole('heading', { name: 'A notebook is a document you run' }),
    ).toBeVisible()

    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Run this cell' })).toBeVisible()

    // The anchored run control stays clickable through the spotlight cutout;
    // the run emits `cell.run`, which advances the tour.
    await page.getByRole('button', { name: /Run cell/i }).first().click()
    await expect(page.getByRole('heading', { name: 'The answer is a table' })).toBeVisible({
      timeout: 20_000,
    })

    await page.getByRole('button', { name: 'Skip tour' }).click()
    await expect(page.getByRole('dialog')).toBeHidden()

    // The skip is durable: a reload must not restart the tour.
    await page.reload()
    await expect(page.getByRole('dialog')).toBeHidden()

    // The PATCH is fire-and-forget from the UI, so poll until it lands.
    await expect.poll(async () => (await onboardingTours(page)).notebook?.status).toBe('skipped')
  })

  test('the Connectors tour opens on first visit', async ({ page }) => {
    await registerAndOnboard(page, uniqueSuffix('onboarding-connectors'), undefined, {
      onboarding: true,
    })
    // Close the notebook tour so it cannot compete with the page-level tour.
    await page.getByRole('button', { name: 'Skip tour' }).click({ timeout: 15_000 })

    await page.goto('/connectors')
    await expect(page.getByRole('heading', { name: 'Connectors are your data' })).toBeVisible({
      timeout: 15_000,
    })
  })

  test('Guides replays a tour', async ({ page }) => {
    await registerAndOnboard(page, uniqueSuffix('onboarding-guides'), undefined, {
      onboarding: true,
    })
    await page.getByRole('button', { name: 'Skip tour' }).click({ timeout: 15_000 })
    await expect(page.getByRole('dialog')).toBeHidden()

    // The Files tour auto-start on the listing is gated on the notebook tour no
    // longer being unseen, and a fresh page load re-reads progress; wait for
    // the skip to reach the server so the next visit is deterministic.
    await expect.poll(async () => (await onboardingTours(page)).notebook?.status).toBe('skipped')

    await page.goto('/')
    // First visit to the listing auto-starts the Files tour; close it so the
    // Guides menu is clickable, then replay the tour from Guides.
    await page.getByRole('button', { name: 'Skip tour' }).click({ timeout: 20_000 })
    await expect(page.getByRole('dialog')).toBeHidden()

    await page.getByRole('button', { name: 'Guides', exact: true }).click()
    // Scope to the menu panel: the page also has a button whose accessible
    // name starts with "Files".
    await page.locator('#guides-menu').getByRole('button', { name: /^Files/ }).click()
    await expect(page.getByRole('heading', { name: 'Everything starts here' })).toBeVisible()
  })
})
