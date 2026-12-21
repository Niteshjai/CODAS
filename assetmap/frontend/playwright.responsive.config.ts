import { defineConfig, devices } from '@playwright/test'

// Responsive audit (e2e/responsive.spec.ts), the user-name layout check (e2e/userNames.spec.ts), the API-host check (e2e/apiHost.spec.ts) the institution logos (e2e/institutionLogos.spec.ts) the CSP check (e2e/securityHeaders.spec.ts) and the contact address (e2e/contactEmail.spec.ts). No webServer: start the backend (MOCK_MODE=true) and
// the Vite dev server yourself. Run: npm run test:responsive
export default defineConfig({
  testDir: './e2e',
  testMatch: ['responsive.spec.ts', 'userNames.spec.ts', 'apiHost.spec.ts', 'institutionLogos.spec.ts', 'securityHeaders.spec.ts', 'sidebar.spec.ts', 'contactEmail.spec.ts', 'slowLoading.spec.ts', 'waitlist.spec.ts', 'prelaunch.spec.ts', 'benefits.spec.ts'],
  timeout: 10 * 60_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { trace: 'off' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
