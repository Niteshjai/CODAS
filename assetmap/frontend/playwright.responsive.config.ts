import { defineConfig, devices } from '@playwright/test'

// Responsive audit (e2e/responsive.spec.ts) and the user-name layout check (e2e/userNames.spec.ts). No webServer: start the backend (MOCK_MODE=true) and
// the Vite dev server yourself. Run: npm run test:responsive
export default defineConfig({
  testDir: './e2e',
  testMatch: ['responsive.spec.ts', 'userNames.spec.ts'],
  timeout: 10 * 60_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { trace: 'off' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
