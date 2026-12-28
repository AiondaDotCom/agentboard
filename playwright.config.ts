import { defineConfig } from '@playwright/test';

// Each worker starts its own server, see tests/e2e/test.ts
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30000,
  retries: 0,
  use: {
    headless: true,
    channel: 'chrome',
  },
});
