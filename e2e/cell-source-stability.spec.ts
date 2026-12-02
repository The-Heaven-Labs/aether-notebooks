import { test, expect } from '@playwright/test'
import type { APIRequestContext, Browser, Page } from '@playwright/test'

import { disableOnboarding } from './helpers'

/**
 * Regression for issue #317: code-cell content disappearing after the autosave
 * debounce. The database keeps the text (a refresh restores it), but an
 * unrelated notebook cache update re-merges the cell's stale cached source over
 * the live editor text.
 *
 * The deterministic trigger is a second cell's save: its WS `cell_updated`
 * broadcast refreshes the notebook query cache (the broadcast intentionally
 * omits `source`), and the page then merges every cell — including one whose
 * cached source still predates its own save.
 */

const RELAY_URL = process.env.E2E_RELAY_URL ?? 'ws://localhost:3001'
const NOVA = { email: 'nova@heaven-labs.com', password: 'nova123' }

interface Session {
  token: string
  email: string
  name: string
}

async function apiLogin(request: APIRequestContext): Promise<Session> {
  const resp = await request.post('/api/v1/auth/login', { data: NOVA })
  expect(resp.ok()).toBeTruthy()
  const body = (await resp.json()) as { token: string; user: { email: string; name: string } }
  return { token: body.token, email: body.user.email, name: body.user.name }
}

async function openSession(browser: Browser, session: Session): Promise<Page> {
  const context = await browser.newContext()
  await context.addInitScript(
    (cfg) => {
      localStorage.setItem('aether_token', cfg.token)
      localStorage.setItem('aether_user_email', cfg.email)
      localStorage.setItem('aether_user_name', cfg.name)
      ;(window as Window & { __AETHER_CONFIG__?: { relayUrl?: string } }).__AETHER_CONFIG__ = {
        relayUrl: cfg.relayUrl,
      }
    },
    { ...session, relayUrl: RELAY_URL },
  )
  const page = await context.newPage()
  await disableOnboarding(page)
  return page
}

test.describe('cell source stability', () => {
  test('saving one cell does not clear another cell that was already saved', async ({ browser, request }) => {
    const session = await apiLogin(request)
    const headers = { Authorization: `Bearer ${session.token}` }

    const nbResp = await request.post('/api/v1/notebooks', {
      headers,
      data: { title: `Cell stability ${Date.now()}` },
    })
    expect(nbResp.ok()).toBeTruthy()
    const notebook = (await nbResp.json()) as { id: string }

    for (const position of [0, 1]) {
      const cellResp = await request.post(`/api/v1/notebooks/${notebook.id}/cells`, {
        headers,
        data: { type: 'code', language: 'sql', source: '', position },
      })
      expect(cellResp.ok()).toBeTruthy()
    }

    const page = await openSession(browser, session)
    try {
      await page.goto(`/notebooks/${notebook.id}`)
      const editors = page.locator('.cm-content')
      await expect(editors).toHaveCount(2)

      const cellASource = 'SELECT 111 AS cell_a_marker'
      const firstSave = page.waitForResponse(
        (r) => r.request().method() === 'PUT' && /\/cells\/[^/]+$/.test(r.url()) && r.ok(),
      )
      await editors.nth(0).click()
      await page.keyboard.type(cellASource, { delay: 15 })
      await firstSave
      await expect(editors.nth(0)).toContainText('cell_a_marker')

      // Saving the second cell broadcasts cell_updated. Before the fix the
      // merge used cell A's pre-save cached source and wiped the editor (the
      // database kept the text, so a refresh appeared to restore it).
      const secondSave = page.waitForResponse(
        (r) => r.request().method() === 'PUT' && /\/cells\/[^/]+$/.test(r.url()) && r.ok(),
      )
      await editors.nth(1).click()
      await page.keyboard.type('SELECT 222 AS cell_b_marker', { delay: 15 })
      await secondSave

      // Give the broadcast + merge a beat to land.
      await page.waitForTimeout(2500)
      await expect(editors.nth(0)).toContainText('cell_a_marker')
      await expect(editors.nth(1)).toContainText('cell_b_marker')

      // The database was always correct; assert it stays that way.
      const persisted = await request.get(`/api/v1/notebooks/${notebook.id}`, { headers })
      const cells = ((await persisted.json()) as { cells: Array<{ position: number; source: string }> }).cells
      expect(cells.find((c) => c.position === 0)?.source).toContain('cell_a_marker')
    } finally {
      await page.context().close()
    }
  })
})
