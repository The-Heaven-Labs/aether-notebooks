import { test, expect } from '@playwright/test'
import { registerAndOnboard } from './helpers'

// Helper: register + onboard to get a session
async function loginAsNewUser(page: import('@playwright/test').Page) {
  const ts = Date.now().toString()
  await registerAndOnboard(page, ts)
}

test.describe('Navigation', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsNewUser(page)
  })

  test('sidebar contrast is sufficient in light theme', async ({ page }) => {
    // The app defaults to dark and reads the theme from localStorage on boot.
    await page.addInitScript(() => localStorage.setItem('aether_theme', 'light'))
    await page.goto('/')

    // Make sure the sidebar is expanded so labels are visible
    const toggle = page.getByTitle(/Expand sidebar|Collapse sidebar/)
    if ((await toggle.getAttribute('title')) === 'Expand sidebar') {
      await toggle.click()
    }

    // Get all non-active nav items (should be muted)
    const navItems = page.locator('nav a')
    const count = await navItems.count()

    for (let i = 0; i < count; i++) {
      const item = navItems.nth(i)
      const isActive = await item.getAttribute('aria-current')
      if (isActive) continue // Skip active item (uses accent color)

      const color = await item.evaluate((el) => {
        return window.getComputedStyle(el).color
      })
      // Nav links have a transparent background; resolve the effective
      // background from the nearest painted ancestor.
      const bgColor = await item.evaluate((el) => {
        let node: Element | null = el
        while (node) {
          const bg = window.getComputedStyle(node).backgroundColor
          if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') return bg
          node = node.parentElement
        }
        return 'rgb(255, 255, 255)'
      })

      // Parse RGB values
      const parseRgb = (rgb: string) => {
        const match = rgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/)
        if (!match) return [0, 0, 0]
        return [parseInt(match[1]), parseInt(match[2]), parseInt(match[3])]
      }

      const textRgb = parseRgb(color)
      const bgRgb = parseRgb(bgColor)

      // Calculate relative luminance
      const luminance = (rgb: number[]) => {
        const [r, g, b] = rgb.map((v) => {
          const normalized = v / 255
          return normalized <= 0.03928 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4)
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }

      const textLum = luminance(textRgb)
      const bgLum = luminance(bgRgb)

      // WCAG contrast ratio: (lighter + 0.05) / (darker + 0.05)
      const contrastRatio =
        (Math.max(textLum, bgLum) + 0.05) / (Math.min(textLum, bgLum) + 0.05)

      // WCAG AA requires 4.5:1 for normal text
      expect(contrastRatio).toBeGreaterThan(4.5)
    }
  })

  test('visual: sidebar renders and collapses', async ({ page }) => {
    await expect(page.getByRole('link', { name: 'Files' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Dashboards' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Connectors' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Members' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Audit' })).toBeVisible()

    // The sidebar starts expanded; collapse and expand it to cover both states.
    await expect(page.getByTitle('Collapse sidebar')).toBeVisible()

    // Visual snapshot — expanded
    await expect(page).toHaveScreenshot('sidebar-expanded.png', { maxDiffPixelRatio: 0.01 })

    // Collapse back
    await page.getByTitle('Collapse sidebar').click()
    await expect(page.getByTitle('Expand sidebar')).toBeVisible()
    await expect(page).toHaveScreenshot('sidebar-collapsed.png', { maxDiffPixelRatio: 0.01 })

    // Expand again
    await page.getByTitle('Expand sidebar').click()
    await expect(page.getByTitle('Collapse sidebar')).toBeVisible()
  })

  test('navigates to Dashboards page', async ({ page }) => {
    await page.getByRole('link', { name: 'Dashboards' }).click()
    await expect(page).toHaveURL('/dashboards')
  })

  test('profile dropdown shows name and sign-out', async ({ page }) => {
    // Use the account registered for this test: visiting /login while already
    // signed in redirects away (LoginPage), so a second registration in the
    // same session cannot reach the register form.
    const name = await page.evaluate(() => localStorage.getItem('aether_user_name'))
    expect(name).toBeTruthy()
    await page.getByLabel('Profile menu').click()
    await expect(page.getByText(name!)).toBeVisible()
    await expect(page.getByRole('button', { name: /sign out/i })).toBeVisible()
  })

  test('sign out redirects to login', async ({ page }) => {
    await page.getByLabel('Profile menu').click()
    await page.getByRole('button', { name: /sign out/i }).click()
    await expect(page).toHaveURL('/login')
  })
})
