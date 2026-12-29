import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { AgentboardDB } from '../../src/db/database.js';
import { BoardService } from '../../src/services/board.service.js';
import { readEnvironmentKeys } from '../../src/credentials.js';
import { runKeysCommand } from '../../src/keys.js';
import { createAdminRoutes } from '../../src/api/routes/admin.js';
import { createAgentRoutes } from '../../src/api/routes/agents.js';
import { LiveConnections } from '../../src/api/live-connections.js';

const NEW_KEY = 'n'.repeat(40);

describe('keys from the environment', () => {
  it('ignores empty variables and rejects short ones by name', () => {
    expect(readEnvironmentKeys({ ADMIN_API_KEY: '', RUNTIME_API_KEY: 'r'.repeat(32) })).toEqual({ runtime: 'r'.repeat(32) });
    expect(readEnvironmentKeys({})).toEqual({});
    expect(() => readEnvironmentKeys({ RUNTIME_API_KEY: 'r'.repeat(31) })).toThrow(/^RUNTIME_API_KEY is too short/);
    expect(() => readEnvironmentKeys({ ADMIN_API_KEY: 'x' })).toThrow(/^ADMIN_API_KEY is too short/);
  });

  it('win over stored keys, and a changed one signs everybody out', () => {
    const db = new AgentboardDB(':memory:');
    const service = new BoardService(db);
    const old = service.resetKey('admin');
    const token = service.signIn(old) ?? '';
    service.announceAdminKey(NEW_KEY);
    service.applyEnvironmentKeys({ admin: 'e'.repeat(32) });
    expect(service.isAdminKey(old)).toBe(false);
    expect(service.isAdminKey(NEW_KEY)).toBe(false);
    expect(service.isAdminKey('e'.repeat(32))).toBe(true);
    expect(service.hasSession(token)).toBe(false);
    for (const change of [
      (): void => { service.announceAdminKey(NEW_KEY); },
      (): void => { service.replaceAdminKeyNow(NEW_KEY); },
      (): void => { service.resetKey('admin'); },
    ]) expect(change).toThrow(/set by ADMIN_API_KEY/);

    // Without the variable the key stays valid and can be changed again
    service.applyEnvironmentKeys({});
    expect(service.isAdminKey('e'.repeat(32))).toBe(true);
    service.replaceAdminKeyNow(NEW_KEY);
    expect(service.isAdminKey(NEW_KEY)).toBe(true);
    db.close();
  });
});

describe('admin key', () => {
  let db: AgentboardDB;
  let service: BoardService;
  let app: express.Express;
  let key: string;

  beforeEach(() => {
    db = new AgentboardDB(':memory:');
    service = new BoardService(db);
    key = service.resetKey('admin');
    app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRoutes(service));
    app.use('/api/agents', createAgentRoutes(service));
  });

  afterEach(() => { db.close(); });

  const change = (route: string, body: object, adminKey = key): request.Test =>
    request(app).post(`/api/admin/${route}`).set('X-Admin-Key', adminKey).send(body);

  it('keeps the old key until the new one is used', async () => {
    const token = service.signIn(key) ?? '';
    expect((await change('key', { new_key: NEW_KEY })).status).toBe(204);
    expect(service.isAdminKey(key)).toBe(true);
    expect(service.isAdminKey(NEW_KEY)).toBe(true);
    expect(service.isAdminKey(key)).toBe(false);
    expect(service.hasSession(token)).toBe(true);
  });

  it('replaces the key at once and ends all sessions in an emergency', async () => {
    const token = service.signIn(key) ?? '';
    expect((await change('key/replace-now', { new_key: NEW_KEY })).status).toBe(204);
    expect(service.isAdminKey(key)).toBe(false);
    expect(service.hasSession(token)).toBe(false);
    expect(service.isAdminKey(NEW_KEY)).toBe(true);
  });

  it.each([undefined, 5, 'short', 'x'.repeat(201), `${'x'.repeat(40)} y`, 'ü'.repeat(40)])('rejects %s as a new key', async (value) => {
    expect((await change('key', { new_key: value })).status).toBe(400);
    expect((await change('key/replace-now', { new_key: value })).status).toBe(400);
    expect(service.isAdminKey(key)).toBe(true);
  });

  it('rejects the current key as the new one', async () => {
    expect((await change('key', { new_key: key })).status).toBe(400);
  });

  it('is not changeable with a browser session or agent key alone', async () => {
    const token = service.signIn(key) ?? '';
    const res = await request(app).post('/api/admin/key').set('Cookie', `agentboard_session=${token}`).send({ new_key: NEW_KEY });
    expect(res.status).toBe(401);
    expect((await change('key', { new_key: NEW_KEY }, service.createAgent('a').apiKey)).status).toBe(403);
    expect(service.isAdminKey(NEW_KEY)).toBe(false);
  });

  it('signs in with the right key only and signs out', () => {
    expect(service.signIn('wrong')).toBeUndefined();
    expect(service.signIn(undefined)).toBeUndefined();
    const token = service.signIn(key) ?? '';
    expect(service.hasSession(token)).toBe(true);
    service.signOut(token);
    expect(service.hasSession(token)).toBe(false);
  });

  it('is never written to the database or the audit log in plain text', () => {
    service.announceAdminKey(NEW_KEY);
    const agent = service.createAgent('a');
    const dump = JSON.stringify([db.getSetting('admin_key_hash'), db.getSetting('admin_key_next_hash'), db.getAllAuditEntries(1000), db.getBoardEvents(), db.getAllAgents()]);
    for (const secret of [key, NEW_KEY, agent.apiKey]) expect(dump).not.toContain(secret);
  });

  it('lets a signed-in person manage agents, but not another website', async () => {
    const cookie = `agentboard_session=${service.signIn(key) ?? ''}`;
    const created = await request(app).post('/api/agents').set('Cookie', cookie).set('Sec-Fetch-Site', 'same-origin').send({ name: 'Hermes' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await request(app).post(`/api/agents/${id}/key`).set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site')).status).toBe(403);
    expect((await request(app).post(`/api/agents/${id}/key`).set('Cookie', cookie).set('Sec-Fetch-Site', 'same-site')).status).toBe(403);
    // Browsers leave the header out over plain http
    expect((await request(app).post(`/api/agents/${id}/key`).set('Cookie', cookie).set('Origin', 'http://other.example')).status).toBe(403);
    expect(service.getAgentByApiKey(created.body.apiKey as string)?.id).toBe(id);

    const replaced = await request(app).post(`/api/agents/${id}/key`).set('Cookie', cookie).set('Sec-Fetch-Site', 'none');
    expect(service.getAgentByApiKey(created.body.apiKey as string)).toBeUndefined();
    expect(service.getAgentByApiKey(replaced.body.apiKey as string)?.id).toBe(id);
    // An agent cannot manage agents, not even itself
    expect((await request(app).post(`/api/agents/${id}/key`).set('X-Api-Key', replaced.body.apiKey as string)).status).toBe(403);
    expect((await request(app).post(`/api/agents/${id}/reactivate`).set('X-Api-Key', replaced.body.apiKey as string)).status).toBe(403);

    expect((await request(app).post(`/api/agents/${id}/reactivate`).set('Cookie', cookie)).status).toBe(409);
    expect((await request(app).delete(`/api/agents/${id}`).set('Cookie', cookie)).status).toBe(204);
    expect((await request(app).post(`/api/agents/${id}/key`).set('Cookie', cookie)).status).toBe(409);
    const back = await request(app).post(`/api/agents/${id}/reactivate`).set('Cookie', cookie);
    expect(back.body).toMatchObject({ id, name: 'Hermes', deactivatedAt: null });
    expect(service.getAgentByApiKey(replaced.body.apiKey as string)).toBeUndefined();
    expect(service.getAgentByApiKey(back.body.apiKey as string)?.id).toBe(id);
  });
});

describe('key command', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-keys-'));
    env = { DB_PATH: path.join(dir, 'board.db'), AGENTBOARD_SETUP_DIR: path.join(dir, 'setup') };
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('creates the first admin key once, and only at a terminal', () => {
    expect(runKeysCommand(['first-start'], env, false)).toEqual([]);
    expect(runKeysCommand(['first-start'], { ...env, ADMIN_API_KEY: NEW_KEY }, true)).toEqual([]);
    const told = runKeysCommand(['first-start'], env, true).join('\n');
    const setup = env['AGENTBOARD_SETUP_DIR'] as string;
    expect(told).toContain(fs.readFileSync(path.join(setup, fs.readdirSync(setup)[0] as string), 'utf8'));
    expect(told).toContain('finds the key by itself');
    expect(told).toMatch(/^ {2}admin-[0-9a-f-]{36}$/m);
    // Whoever sees it for the first time knows what it is for and what to do without it
    expect(told).toMatch(/signing in to this server[^]*not the password that protects[^]*keys -- reset admin/);
    expect(runKeysCommand(['first-start'], env, true)).toEqual([]);
    // Without the file the terminal alone shows it. A later key makes the file worthless
    runKeysCommand(['reset', 'admin'], env, true);
    expect(fs.readdirSync(setup)).toEqual([]);
    const elsewhere = { DB_PATH: path.join(dir, 'other.db'), AGENTBOARD_SETUP_DIR: path.join(dir, 'board.db') };
    expect(runKeysCommand(['first-start'], elsewhere, true).join('\n')).not.toContain('finds the key by itself');
    // What clients recognise the server by stays the same
    const shown = runKeysCommand(['fingerprint'], env, false);
    expect(shown.join('\n')).toMatch(/^ {2}([0-9A-F]{4} ){9}[0-9A-F]{4}$/m);
    expect(runKeysCommand(['fingerprint'], env, false)).toEqual(shown);
    expect(runKeysCommand(['forget-owner'], env, false).join()).toMatch(/forgotten the owner/);
  });

  it('refuses keys set by a variable and unknown arguments', () => {
    expect(() => runKeysCommand(['reset', 'admin'], { ...env, ADMIN_API_KEY: NEW_KEY }, true)).toThrow(/set by ADMIN_API_KEY/);
    expect(runKeysCommand(['reset', 'runtime'], { ...env, ADMIN_API_KEY: NEW_KEY }, true).join()).toMatch(/runtime-/);
    for (const args of [[], ['reset'], ['reset', 'other'], ['show', 'admin']]) {
      expect(() => runKeysCommand(args, env, true)).toThrow(/^Usage/);
    }
  });
});

describe('open connections', () => {
  it('are closed once when their credentials end', () => {
    const connections = new LiveConnections();
    let valid = true;
    const closed = vi.fn();
    const forgotten = vi.fn();
    connections.add(() => valid, closed);
    connections.add(() => valid, forgotten)();
    connections.closeInvalid();
    expect(closed).not.toHaveBeenCalled();
    valid = false;
    connections.closeInvalid();
    connections.closeInvalid();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(forgotten).not.toHaveBeenCalled();
  });
});
