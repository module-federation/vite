import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  timeout: 30 * 1000,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  webServer: [
    {
      command: 'pnpm run multi-example:ci',
      url: 'http://localhost:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'pnpm --filter example-bundler-host run start:webpack',
      url: 'http://localhost:8082',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'pnpm --filter example-bundler-host run start:rspack',
      url: 'http://localhost:8083',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'pnpm run preview-vv:ci',
      url: 'http://localhost:5175',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command:
        'REMOTE_INSTANCE=secondary REMOTE_PORT=5177 pnpm --filter examples-vite-vite-remote run preview',
      url: 'http://localhost:5177',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    // The host already runs on 5175, and Vite 8.4 refuses a second preview of a project by default.
    {
      command:
        'EAGER_SHARED=true EAGER_MANIFEST_PORT=5185 pnpm --filter examples-vite-vite-host run preview --bypass-lock',
      url: 'http://localhost:5185',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'pnpm --filter examples-vite-runtime-register-host run preview',
      url: 'http://localhost:4175',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'pnpm --filter examples-vite-runtime-register-remote run preview',
      url: 'http://localhost:4176',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'multi-example',
      testDir: 'e2e/vite-webpack-rspack',
      use: {
        baseURL: 'http://localhost:5173',
        browserName: 'chromium',
      },
    },
    {
      name: 'vite-vite-host',
      testDir: 'e2e/vite-vite/tests',
      testMatch: 'host-preview.spec.ts',
      use: {
        baseURL: 'http://localhost:5175',
        browserName: 'chromium',
      },
    },
    {
      name: 'vite-vite-remote',
      testDir: 'e2e/vite-vite/tests',
      testMatch: 'remote-preview.spec.ts',
      use: {
        baseURL: 'http://localhost:5176',
        browserName: 'chromium',
      },
    },
    {
      name: 'vite-vite-eager-manifest',
      testDir: 'e2e/vite-vite/tests',
      testMatch: 'eager-manifest.spec.ts',
      use: {
        baseURL: 'http://localhost:5185',
        browserName: 'chromium',
      },
    },
    {
      name: 'vite-runtime-register',
      testDir: 'e2e/vite-runtime-register',
      use: {
        baseURL: 'http://localhost:4175',
        browserName: 'chromium',
      },
    },
  ],
  outputDir: 'reports/e2e/output',
  reporter: [
    ['list'],
    ['html', { outputFolder: 'reports/e2e/playwright-report', open: 'never' }],
    ['json', { outputFile: 'reports/e2e/test-results.json' }],
  ],
});
