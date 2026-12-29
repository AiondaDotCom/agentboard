import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import WebSocket from 'ws';

// Starts the real server: server.ts has side effects on import.
describe('admin key of the running server', () => {
  let child: ChildProcess;
  let dir: string;
  let dbPath: string;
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
    dbPath = path.join(dir, 'board.db');
    const env = { ...process.env, PORT: String(address.port), HOST: '127.0.0.1', DB_PATH: dbPath, ADMIN_API_KEY: '' };
    child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env });
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });

    baseURL = `http://127.0.0.1:${String(address.port)}`;
    await vi.waitFor(() => { expect(output).toContain(`${baseURL}/mcp`); }, { timeout: 20_000, interval: 50 });

    // The command runs beside the server, like an operator would use it
    const command = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/keys.ts', 'reset', 'admin'], { env });
    adminKey = /admin-[\w-]+/.exec(command.stdout)?.[0] ?? '';
  }, 30_000);

  afterAll(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('says how to create the key, and never writes it to the log or database', () => {
    expect(adminKey).toMatch(/^admin-/);
    expect(output).toContain('npm run keys -- reset admin');
    expect(output).not.toContain(adminKey);
    const db = new Database(dbPath, { readonly: true });
    expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toContain(adminKey);
    db.close();
  });

  it('accepts the announced key and then rejects the old one', async () => {
    const next = 'n'.repeat(40);
    expect(await login(adminKey)).toBe(200);
    const res = await fetch(`${baseURL}/api/admin/key`, {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ new_key: next }),
    });
    expect(res.status).toBe(204);
    expect(await login(adminKey)).toBe(200);
    expect(await login(next)).toBe(200);
    expect(await login(adminKey)).toBe(401);
    expect(output).not.toContain(next);
  });

  it('closes the open connections of a person after a reset beside the server', async () => {
    const response = await fetch(`${baseURL}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'n'.repeat(40) }),
    });
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const socket = new WebSocket(`${baseURL.replace('http', 'ws')}/graphql`, 'graphql-transport-ws', { headers: { Cookie: cookie } });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'connection_init' }));
    const closed = once(socket, 'close');
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/keys.ts', 'reset', 'admin'], { env: { ...process.env, DB_PATH: dbPath, ADMIN_API_KEY: '' } });
    expect((await closed)[0]).toBe(4403);
  }, 15_000);

  it.each(['ADMIN_API_KEY', 'RUNTIME_API_KEY'])('does not start with a short %s and names it', async (name) => {
    const env = { ...process.env, DB_PATH: path.join(dir, 'other.db'), [name]: 'too-short' };
    const failed = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env })
      .then(() => null, (error: unknown) => error as { code: number; stderr: string });
    expect(failed?.code).toBe(1);
    expect(failed?.stderr).toContain(`${name} is too short`);
    expect(existsSync(path.join(dir, 'other.db'))).toBe(false);
  });
});
