import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:5173'

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  // The suite drives a single Vite dev server, Go API, relay, and dev database.
  // Uncapped parallelism (one worker per file) starves app boot and WS fan-out,
  // which flakes timing-sensitive specs; four workers keeps runs deterministic.
  workers: 4,
  retries: 0,
  timeout: 30_000,
  use: {
    // Point the suite at another stack (e.g. a worktree-local embedded build)
    // with E2E_BASE_URL; the default stays the local Vite dev server.
    baseURL,
    // Global onboarding kill switch: every context starts with it set, so a
    // spec on a fresh database (all users are post-V140 and non-legacy) never
    // lands on the first-run notebook or auto-starts a tour. Specs that create
    // their own context/page bypass this and call disableOnboarding() instead;
    // the onboarding specs opt out with an empty storageState.
    storageState: {
      cookies: [],
      origins: [
        {
          origin: baseURL,
          localStorage: [{ name: 'aether:onboarding:disabled', value: '1' }],
        },
      ],
    },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  snapshotDir: './snapshots',
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
