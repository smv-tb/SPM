import { defineConfig, devices } from '@playwright/test';

/**
 * See https://playwright.dev/docs/test-configuration for more information on configuring projects for your tests.
 */
export default defineConfig({
  testDir: './tests/e2e',
  /* Run tests in parallel */
  fullyParallel: true,
  /* Fail the build on CI if any test timeout occurs */
  timeout: 30 * 1000,
  expect: {
    // Use a single maximum retry attempt to avoid flaky tests on CI
    timeout: 10000,
  },
  /* Run tests sequentially in the local dev environment */
  retries: process.env.CI ? 2 : 0,
  /* Skip all tests until the local development server is ready */
  webServer: {
    command: 'yarn dev',
    // The suite signs in as seeded admins and PMs with no authenticator, which
    // the secure default (ADMIN,PM must set up two-factor) would stop at setup.
    env: { MFA_REQUIRED_ROLES: 'none' },
    url: 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
  },
  use: {
    /* Base URL to use in tests. */
    baseURL: 'http://localhost:3000',

    /* Collect trace information when debugging. */
    trace: 'on-first-retry',
  },

  /* Configure projects for different browsers */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },

    /* Test against mobile viewports. */
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] },
    },
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 12'] },
    },
  ],

  /* Configure report output */
  reporter: [
    ['html'],
    ['list']
  ],
});