import os from 'os';
import path from 'path';
import { defineConfig, devices } from '@playwright/test';

// Two webServer entries because the app is split across two processes in every
// environment (dev: Vite on 5173 + API on 3005; prod: Nginx (outside this repo)
// serving client/dist + API on 3000). Express itself never serves the SPA — see
// tests/e2e/README discrepancy notes. Here Vite's own preview server plays the
// role Nginx plays in production, proxying /api to the API process.
//
// Ports are deliberately NOT 3000/3005/5173 (the normal dev/prod ports): this
// dev machine routinely has other servers already bound there (a normal `npm
// run dev` backend, or an unrelated project entirely), and Playwright's
// reuseExistingServer will silently adopt whatever answers first — including
// the wrong app. reuseExistingServer is also forced off so a stray leftover
// process on these E2E-only ports can never be mistaken for a fresh one.
export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:4173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    // The browser's zone syncs to the server, and the e2e date helpers assume
    // Pacific, so a UTC CI runner must not leak its own zone into the tests.
    // Projects merge over this, and the device presets set no timezoneId.
    timezoneId: 'America/Los_Angeles',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: /mobile-.*\.spec\.ts/,
    },
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'] },
      // mobile-*.spec.ts run here only. feedback-clearance.spec.ts runs in
      // BOTH projects (chromium doesn't ignore it): it resizes the viewport
      // itself, and on a Pixel 7 it also covers the touch/mobile-UA context.
      testMatch: /(mobile-.*|feedback-clearance)\.spec\.ts/,
    },
  ],
  webServer: [
    {
      // Startup time for this process is occasionally very inconsistent on
      // Windows dev machines (near-instant most runs, 60s+ on others with no
      // error output in between — consistent with AV/Defender scanning a
      // freshly-spawned node.exe rather than anything the app is doing).
      // Generous timeout to absorb that; CI runners don't see this pattern.
      command: 'node dist/index.js',
      url: 'http://localhost:3105/health',
      reuseExistingServer: false,
      timeout: 120_000,
      // The server's weather and geocoding calls must fail fast and
      // deterministically in E2E (a slow upstream can outlast the assertion
      // timeout); the browser-side stubs supply what the pages render.
      // Merged over process.env, so CI's env still reaches the server.
      env: {
        VISUAL_CROSSING_BASE_URL: 'http://127.0.0.1:9',
        VISUAL_CROSSING_API_KEY: 'e2e-dummy',
        NOMINATIM_BASE_URL: 'http://127.0.0.1:9',
        // Unset, this falls through to root .env and writes to the real R2 buckets.
        MEDIA_STORAGE: 'local',
        MEDIA_DIR: path.join(os.tmpdir(), 'vernal-e2e-media'),
        // e2e covers vernal.garden's behavior.
        OPERATOR: 'official',
        // The official operator's default is closed; e2e covers buying.
        CHECKOUT: 'open',
        CHECKOUT_PROMO_CODES: 'off',
        // Empty so .env can't fill them in: e2e runs must never mail the owner.
        ALERT_EMAIL_TO: '',
        FEEDBACK_NOTIFY_EMAIL: '',
      },
    },
    {
      command: 'npm run preview --prefix client -- --port 4173 --strictPort',
      url: 'http://localhost:4173',
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
