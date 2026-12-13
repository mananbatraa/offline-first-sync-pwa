import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 4173);
export const E2E_ADMIN_TOKEN = 'e2e-admin-token-not-a-secret';

/**
 * End-to-end tests run the production build: the sync server serves the built
 * PWA (service worker included) and an in-memory operation log. Each test uses
 * its own sync space, so tests are independent and can run in parallel.
 */
export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'off',
    serviceWorkers: 'allow',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node --disable-warning=ExperimentalWarning server/dist/main.js',
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: !process.env.CI,
    env: {
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DB_PATH: ':memory:',
      STATIC_DIR: 'client/dist',
      ADMIN_TOKEN: E2E_ADMIN_TOKEN,
      COMPACT_INTERVAL_MS: '0',
    },
  },
});
