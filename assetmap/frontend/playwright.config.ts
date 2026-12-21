import { randomBytes } from 'node:crypto'
import { defineConfig, devices } from '@playwright/test'

// Browser smoke test for the institution console (/console). It needs the local Postgres + Redis
// the gateway uses; the gateway (3001) and the Vite dev server (5173) are started if not running.
// Run: npm run test:e2e
export default defineConfig({
  testDir: './e2e',
  // The responsive audit needs a MOCK_MODE backend; it has its own config (npm run test:responsive)
  testIgnore: ['responsive.spec.ts', 'userNames.spec.ts', 'apiHost.spec.ts', 'institutionLogos.spec.ts', 'securityHeaders.spec.ts', 'sidebar.spec.ts', 'contactEmail.spec.ts', 'slowLoading.spec.ts', 'waitlist.spec.ts', 'prelaunch.spec.ts', 'benefits.spec.ts'],
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'npm run start',
      cwd: '../../b2b_gateway',
      // The gateway's own .env supplies the database and keys; the partner JWT secret is not used
      // by the console, so a throwaway one is generated for this run
      env: { JWT_SECRET: process.env.JWT_SECRET ?? randomBytes(32).toString('hex') },
      url: 'http://127.0.0.1:3001/health/live',
      reuseExistingServer: true,
      timeout: 120_000,
      stdout: 'ignore',
      stderr: 'ignore',
    },
    {
      command: 'npm run dev -- --port 5173 --strictPort',
      url: 'http://localhost:5173',
      reuseExistingServer: true,
      timeout: 120_000,
    },
  ],
})
