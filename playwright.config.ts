import { defineConfig } from '@playwright/test';
import { ADMIN_KEY } from './tests/e2e/admin-key.js';

// Two runs at the same time need their own E2E_PORT
const E2E_PORT = Number(process.env['E2E_PORT'] ?? 3099);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30000,
  retries: 0,
  // All tests share one server, and notifications count events of every project
  workers: 1,
  use: {
    baseURL: `http://localhost:${E2E_PORT}`,
    headless: true,
    channel: 'chrome',
  },
  webServer: {
    command: `PORT=${E2E_PORT} ADMIN_API_KEY=${ADMIN_KEY} DB_PATH=agentboard-e2e-${E2E_PORT}.db tsx src/server.ts`,
    port: E2E_PORT,
    reuseExistingServer: !process.env['CI'],
  },
});
