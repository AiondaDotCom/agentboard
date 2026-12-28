import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

// Starts the real server: server.ts has side effects on import.
describe('admin key of the running server', () => {
  let child: ChildProcess;
  let dir: string;
  let baseURL: string;
  let adminKey: string;
  let output = '';

  const login = async (key: string): Promise<number> =>
    (await fetch(`${baseURL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    })).status;

  beforeAll(async () => {
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const address = reservation.address();
    if (address === null || typeof address === 'string') throw new Error('No free port');
    await new Promise(resolve => reservation.close(resolve));

    dir = mkdtempSync(path.join(tmpdir(), 'agentboard-admin-key-'));
    const dbPath = path.join(dir, 'board.db');
    const env = { ...process.env, PORT: String(address.port), HOST: '127.0.0.1', DB_PATH: dbPath, ADMIN_API_KEY: '' };
    child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env });
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });

    baseURL = `http://127.0.0.1:${String(address.port)}`;
    await vi.waitFor(() => { expect(output).toContain(`${baseURL}/mcp`); }, { timeout: 20_000, interval: 50 });

    const db = new Database(dbPath, { readonly: true });
    adminKey = (db.prepare("SELECT value FROM settings WHERE key = 'admin_api_key'").get() as { value: string }).value;
    db.close();
  }, 30_000);

  afterAll(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('never writes the key to the log', () => {
    expect(adminKey).toMatch(/^admin-/);
    expect(output).not.toContain(adminKey);
  });

  it('rejects the old key right after a rotation', async () => {
    expect(await login(adminKey)).toBe(200);
    const res = await fetch(`${baseURL}/api/agents/admin-key/rotate`, {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey },
    });
    const rotated = ((await res.json()) as { adminKey: string }).adminKey;
    expect(await login(adminKey)).toBe(401);
    expect(await login(rotated)).toBe(200);
    expect(output).not.toContain(rotated);
  });
});
