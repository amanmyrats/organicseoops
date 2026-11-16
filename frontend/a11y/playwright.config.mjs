// Run against a served build or `npm start` (default http://127.0.0.1:4210). Signed-in app routes need
// A11Y_SESSION_COOKIE (value of the sessionid cookie for a dedicated local test account).
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.audit\.mjs/,
  timeout: 60_000,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'report' }]],
  // A11Y_CHANNEL=chromium uses the full Chromium build (new headless mode) when the headless shell is not installed.
  use: { baseURL: process.env.A11Y_BASE_URL ?? 'http://127.0.0.1:4210', reducedMotion: 'reduce', colorScheme: 'light',
    ...(process.env.A11Y_CHANNEL ? { channel: process.env.A11Y_CHANNEL } : {}) },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 800 } } },
    { name: 'narrow-320', use: { viewport: { width: 320, height: 640 } } },
    { name: 'desktop-dark', use: { viewport: { width: 1280, height: 800 }, colorScheme: 'dark' } },
  ],
});
