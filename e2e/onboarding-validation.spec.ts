import { mkdirSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { login, registerAndOnboard, tokenFromPage } from './helpers'

/**
 * Opt-in end-to-end validation for every onboarding tour. It walks each step in
 * a real browser, asserts the cutout against the anchor, captures a print per
 * step, and checks the motion values (including reduced motion).
 *
 * Run: ONBOARDING_VALIDATION=1 npx playwright test onboarding-validation.spec.ts --workers=1
 */
const SHOTS = '/tmp/opencode/validation'
mkdirSync(SHOTS, { recursive: true })

test.skip(!process.env.ONBOARDING_VALIDATION, 'set ONBOARDING_VALIDATION=1 to run the full tour walk')

// Opt out of the global kill switch: the walkthrough asserts the tours.
test.use({ storageState: { cookies: [], origins: [] } })

const NOTEBOOK_ID = process.env.ONBOARDING_VALIDATION_NOTEBOOK ?? ''

interface StepView {
  title: string
  cutout: { x: number; y: number; w: number; h: number } | null
  popover: { x: number; y: number; w: number; h: number }
  scrims: number
  cutoutTransition: string
  popoverTransition: string
  anchor: { x: number; y: number; w: number; h: number } | null
}

async function readStep(page: Page, anchor?: string): Promise<StepView> {
  return page.evaluate((anchorSel) => {
    const root = document.querySelector('.tour-root')
    if (!root) throw new Error('no tour root')
    const pop = root.querySelector('[role="dialog"]') as HTMLElement
    const cut = document.querySelector('[data-tour-cutout]') as HTMLElement | null
    const el = anchorSel ? (document.querySelector(`[data-tour="${anchorSel}"]`) as HTMLElement | null) : null
    const c = cut?.getBoundingClientRect()
    const p = pop.getBoundingClientRect()
    const a = el?.getBoundingClientRect()
    const rect = (r?: DOMRect | null) =>
      r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null
    return {
      title: pop.querySelector('h2')?.textContent ?? '',
      cutout: rect(c),
      popover: rect(p)!,
      scrims: document.querySelectorAll('.tour-scrim').length,
      cutoutTransition: cut ? getComputedStyle(cut).transitionDuration : '',
      popoverTransition: getComputedStyle(pop).transitionDuration,
      anchor: rect(a),
    }
  }, anchor)
}

async function capture(page: Page, name: string, anchor?: string): Promise<StepView> {
  const view = await readStep(page, anchor)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
  console.log(`${name.padEnd(34)} ${view.title.padEnd(46)} scrims=${view.scrims} cut=${view.cutout ? 'yes' : 'no'}`)
  return view
}

async function expectAnchored(page: Page, name: string, anchor: string): Promise<StepView> {
  await expect(page.locator('.tour-root [role="dialog"]')).toBeVisible()
  // The cutout settles with the anchor (measure, rAF, then 200/700ms passes);
  // assert and print the settled result, not a mid-transition frame.
  await expect
    .poll(async () => {
      const v = await readStep(page, anchor)
      if (!v.anchor || !v.cutout) return false
      return (
        Math.abs(v.cutout.x - (v.anchor.x - 6)) <= 1 &&
        Math.abs(v.cutout.y - (v.anchor.y - 6)) <= 1 &&
        Math.abs(v.cutout.w - (v.anchor.w + 12)) <= 1 &&
        Math.abs(v.cutout.h - (v.anchor.h + 12)) <= 1
      )
    }, { timeout: 3_000 })
    .toBe(true)
  const view = await capture(page, name, anchor)
  expect(view.anchor, `${name}: anchor ${anchor} is not rendered`).not.toBeNull()
  expect(view.cutout, `${name}: no cutout for ${anchor}`).not.toBeNull()
  expect(Math.abs(view.cutout!.x - (view.anchor!.x - 6))).toBeLessThanOrEqual(1)
  expect(Math.abs(view.cutout!.y - (view.anchor!.y - 6))).toBeLessThanOrEqual(1)
  expect(Math.abs(view.cutout!.w - (view.anchor!.w + 12))).toBeLessThanOrEqual(1)
  expect(Math.abs(view.cutout!.h - (view.anchor!.h + 12))).toBeLessThanOrEqual(1)
  expect(view.scrims).toBe(4)
  return view
}

async function expectCentered(page: Page, name: string): Promise<StepView> {
  const view = await capture(page, name)
  expect(view.cutout, `${name}: expected a centered card`).toBeNull()
  expect(view.scrims).toBe(1)
  return view
}

async function next(page: Page) {
  await page.locator('.tour-root').getByRole('button', { name: 'Next' }).click()
}

async function done(page: Page) {
  await page.locator('.tour-root').getByRole('button', { name: 'Done' }).click()
}

async function skipTour(page: Page) {
  await page.locator('.tour-root').getByRole('button', { name: /Skip tour/i }).click()
}

async function startFromGuides(page: Page, name: RegExp) {
  await page.getByRole('button', { name: 'Guides', exact: true }).click()
  await page.locator('#guides-menu').getByRole('button', { name }).click()
  await expect(page.locator('.tour-root')).toBeVisible()
}

test('every fresh-user tour, step by step, with motion checks', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await registerAndOnboard(page, `validate-${Date.now()}`, undefined, { onboarding: true })

  // ── Notebook (auto-starts on the starter notebook) ──────────────────────
  await expect(page.locator('.tour-root')).toBeVisible({ timeout: 20_000 })
  const step1 = await expectAnchored(page, '01-notebook-1-frame', 'notebook.cell')
  expect(step1.cutoutTransition).toContain('0.15s')
  expect(step1.popoverTransition).toContain('0.15s')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reduced = await readStep(page, 'notebook.cell')
  expect(reduced.cutoutTransition).toBe('0s')
  expect(reduced.popoverTransition).toBe('0s')
  await page.emulateMedia({ reducedMotion: null })

  await next(page)
  await expectAnchored(page, '02-notebook-2-run', 'cell.run')
  await page.locator('[data-tour="cell.run"]').click()
  await expect(page.locator('.tour-root h2')).toHaveText('The answer is a table', { timeout: 20_000 })
  await expectAnchored(page, '03-notebook-3-output', 'cell.output')
  await next(page)
  await expectAnchored(page, '04-notebook-4-add', 'notebook.addCell')
  await page.locator('[data-tour="notebook.addCell"]').click()
  await expect(page.locator('.tour-root h2')).toHaveText('Where the data comes from', { timeout: 10_000 })
  await expectAnchored(page, '05-notebook-5-connector', 'notebook.connector')
  await next(page)
  await expectAnchored(page, '06-notebook-6-chart', 'cell.viewToggle')
  await page.locator('[data-tour="cell.viewToggle"]').click()
  await expect(page.locator('.tour-root h2')).toHaveText('Notebooks are for teams', { timeout: 10_000 })
  await expectAnchored(page, '07-notebook-7-share', 'notebook.share')
  await done(page)

  // ── Files (auto-starts on /) ────────────────────────────────────────────
  await page.goto('/')
  await expect(page.locator('.tour-root')).toBeVisible({ timeout: 15_000 })
  await expectAnchored(page, '08-files-1-sidebar', 'sidebar.files')
  await next(page)
  await expectAnchored(page, '09-files-2-toolbar', 'files.toolbar')
  await next(page)
  await expectAnchored(page, '10-files-3-search', 'topbar.search')
  await next(page)
  await expectAnchored(page, '11-files-4-row', 'files.row')
  await done(page)

  // ── Connectors (auto-starts on /connectors) ─────────────────────────────
  // Create one real connector first so the row-actions step is anchored, not
  // the centered fallback an empty org produces.
  const connectorToken = await tokenFromPage(page)
  const connector = await page.request.post('/api/v1/connectors', {
    headers: { Authorization: `Bearer ${connectorToken}` },
    data: { name: 'Validation DB', type: 'postgres', config: { host: 'localhost', port: 5432, user: 'u', password: 'p', database: 'd' } },
  })
  expect(connector.ok()).toBeTruthy()
  await page.goto('/connectors')
  await expect(page.locator('.tour-root')).toBeVisible({ timeout: 15_000 })
  await expectAnchored(page, '12-connectors-1-list', 'connectors.list')
  await next(page)
  await expectAnchored(page, '13-connectors-2-create', 'connectors.new')
  await next(page)
  await expectAnchored(page, '14-connectors-3-actions', 'connectors.rowActions')
  await next(page)
  await expectAnchored(page, '15-connectors-4-sample', 'connectors.sample')
  await done(page)

  // ── Dashboards (editor; auto-starts on the editor) ──────────────────────
  const token = await tokenFromPage(page)
  const created = await page.request.post('/api/v1/dashboards', {
    headers: { Authorization: `Bearer ${token}` },
    data: { title: `Validation dashboard ${Date.now()}` },
  })
  expect(created.ok()).toBeTruthy()
  const dashboard = (await created.json()) as { id: string }
  await page.goto(`/dashboards/${dashboard.id}`)
  await expect(page.locator('.tour-root')).toBeVisible({ timeout: 20_000 })
  await expectAnchored(page, '16-dashboards-1-widgets', 'dashboard.widgets')
  await next(page)
  await expectAnchored(page, '17-dashboards-2-add', 'dashboard.addWidget')
  await next(page)
  await expectAnchored(page, '18-dashboards-3-variables', 'dashboard.variables')
  await next(page)
  await expectAnchored(page, '19-dashboards-4-publish', 'dashboard.publish')
  await done(page)

  // ── Sharing (auto-starts in the Permissions panel) ──────────────────────
  const notebooks = await page.request.get('/api/v1/notebooks', { headers: { Authorization: `Bearer ${token}` } })
  const notebookList = (await notebooks.json()) as Array<{ id: string }>
  const notebookId = NOTEBOOK_ID || notebookList[0]?.id
  expect(notebookId).toBeTruthy()
  await page.goto(`/notebooks/${notebookId}`)
  await page.getByRole('button', { name: /Share/ }).click()
  await page.getByRole('button', { name: 'Permissions' }).click()
  await expect(page.locator('.tour-root')).toBeVisible({ timeout: 15_000 })
  await expectAnchored(page, '20-sharing-1-panel', 'share.open')
  await next(page)
  await expectAnchored(page, '21-sharing-2-subjects', 'share.subjects')
  await next(page)
  await expectAnchored(page, '22-sharing-3-actions', 'share.actions')
  await next(page)
  await expectAnchored(page, '23-sharing-4-pending', 'share.subjects')
  await done(page)
})

test('Agents tour, step by step (org with agents)', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  // The dev admin org has agents; legacy users do not auto-start, so the tour
  // is started from Guides with the panel already open.
  await login(page, 'nova@heaven-labs.com', 'nova123')
  await page.getByRole('button', { name: /Open AI Agent/ }).click()
  await page.waitForTimeout(1500)
  await page.evaluate(() => document.querySelector('button[aria-label="Guides"]')?.click())
  await page.locator('#guides-menu').getByRole('button', { name: 'Agents' }).click()
  await expect(page.locator('.tour-root')).toBeVisible({ timeout: 10_000 })
  await expectAnchored(page, '24-agents-1-selector', 'agent.selector')

  await page.locator('.agent-select').selectOption({ index: 1 })
  await expect(page.locator('.tour-root h2')).toHaveText('It works in your notebook', { timeout: 15_000 })
  await expectAnchored(page, '25-agents-2-composer', 'agent.composer')
  await next(page)
  await expectCentered(page, '26-agents-3-toolkit')
  await next(page)
  await expectAnchored(page, '27-agents-4-skills', 'agent.composer')
  await page.locator('textarea').last().fill('/')
  await expect(page.locator('.tour-root h2')).toHaveText('You stay in control', { timeout: 10_000 })
  await expectAnchored(page, '28-agents-5-controls', 'agent.controls')
  await next(page)
  await expectAnchored(page, '29-agents-6-sessions', 'agent.sessionActions')
  await done(page)
})
