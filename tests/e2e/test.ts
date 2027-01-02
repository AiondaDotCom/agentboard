import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test as base } from '@playwright/test';
import { ADMIN_KEY } from './admin-key.js';
import { AgentboardDB } from '../../src/db/database.js';
import { recordBrowser } from './coverage.js';

export * from '@playwright/test';

// Set by npm run test:coverage:all. Everything the tests start inherits it from here
const coverage = process.env['AGENTBOARD_COVERAGE'];
if (coverage !== undefined) process.env['NODE_OPTIONS'] = `${process.env['NODE_OPTIONS'] ?? ''} --import ${pathToFileURL(path.resolve('scripts/coverage-process.mjs')).href}`;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

/**
 * Every worker has its own server and a new database. Files run in parallel, and
 * notifications, agents and the audit log are board-wide: on one shared server a
 * file would count the entries of the others.
 */
export const test = base.extend<object, { server: string }>({
  browser: [async ({ browser }, use): Promise<void> => {
    if (coverage === undefined) { await use(browser); return; }
    const save = recordBrowser(browser, coverage);
    await use(browser);
    await save();
  }, { scope: 'worker' }],
  server: [async ({}, use): Promise<void> => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agentboard-e2e-'));
    process.env['DB_PATH'] = path.join(dir, 'e2e.db');
    // The start page opens a lone project directly; with two it shows the overview
    const db = new AgentboardDB(process.env['DB_PATH']);
    db.createProject('First other project');
    db.createProject('Second other project');
    db.close();
    const port = String(await freePort());
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { ...process.env, PORT: port, ADMIN_API_KEY: ADMIN_KEY }, stdio: ['ignore', 'ignore', 'inherit'],
    });
    const url = `http://localhost:${port}`;
    try {
      const deadline = Date.now() + 30_000;
      while (!(await fetch(`${url}/login.html`).then((r) => r.ok, () => false))) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Test server did not start on ${url}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await use(url);
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await once(child, 'exit');
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, { scope: 'worker', auto: true, timeout: 40_000 }],
  baseURL: async ({ server }, use): Promise<void> => { await use(server); },
});
