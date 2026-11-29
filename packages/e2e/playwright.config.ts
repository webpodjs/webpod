import { defineConfig, devices } from '@playwright/test';

import { BASE } from './tests/env';

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: BASE,
    trace: 'retain-on-failure',
    // The tls-origin fixture uses a generated test CA.
    ignoreHTTPSErrors: true,
  },
  // echo.webpod.test is the fixture echo servers' name for guests (pod-boot with net=1): the guest
  // resolves every name to a fake IP and the net Worker fetches it, so the browser must resolve it
  // to loopback ("localhost" names stay the guest's own loopback).
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--host-resolver-rules=MAP echo.webpod.test 127.0.0.1'] } } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], launchOptions: { firefoxUserPrefs: { 'network.dns.localDomains': 'echo.webpod.test' } } } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node server.mjs',
    url: `${BASE}/probe.html`,
    reuseExistingServer: !process.env.CI,
  },
});
