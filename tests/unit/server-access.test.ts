import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import type { BoardService } from '../../src/services/board.service.js';

// Runs the real server in this process, so its route table can be read.
// A new route is covered automatically; making one public needs an entry here.
const PUBLIC = new Set(['POST /api/auth/login', 'POST /api/auth/logout', 'GET /api/auth/status']);
const ADMIN_KEY = 'a'.repeat(40);

interface Layer {
  route?: { path: string | RegExp; methods: Record<string, boolean> };
  name: string;
  regexp: RegExp;
  keys: { name: string }[];
  handle: { stack?: Layer[] };
}

/** Path prefix of a mounted router, e.g. /api/projects/:id */
function prefixOf(layer: Layer): string {
  let index = 0;
  return layer.regexp.source
    .replace('\\/?(?=\\/|$)', '').replace(/^\^/, '')
    .replace(/\(\?:\\?\/?\(\[\^\\?\/\]\+\?\)\)|\(\?:\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${layer.keys[index++]?.name ?? 'x'}`)
    .replaceAll('\\/', '/').replaceAll('//', '/');
}

function routesOf(stack: Layer[], prefix = ''): [string, string][] {
  return stack.flatMap((layer): [string, string][] => {
    if (layer.route !== undefined) {
      const { path: route, methods } = layer.route;
      if (route instanceof RegExp) return [];
      const full = `${prefix}${route === '/' && prefix !== '' ? '' : route}`;
      return Object.keys(methods).map((method): [string, string] => [method.toUpperCase(), full]);
    }
    return layer.handle.stack !== undefined ? routesOf(layer.handle.stack, prefix + prefixOf(layer)) : [];
  });
}

describe('access to the running server', () => {
  let dir: string;
  let base: string;
  let service: BoardService;
  let httpServer: Server;
  let routes: [string, string][];

  beforeAll(async () => {
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = reservation.address() as AddressInfo;
    await new Promise((resolve) => reservation.close(resolve));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-access-'));
    vi.stubEnv('PORT', String(port));
    vi.stubEnv('HOST', '127.0.0.1');
    vi.stubEnv('DB_PATH', path.join(dir, 'board.db'));
    vi.stubEnv('ADMIN_API_KEY', ADMIN_KEY);
    vi.stubEnv('RUNTIME_API_KEY', '');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const server = await import('../../src/server.js');
    ({ service, httpServer } = server);
    if (!httpServer.listening) await once(httpServer, 'listening');
    base = `http://127.0.0.1:${String(port)}`;
    const { _router: router } = server.app as unknown as { _router: { stack: Layer[] } };
    routes = routesOf(router.stack);
  }, 30_000);

  afterAll(async () => {
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds the routes of every router', () => {
    const names = routes.map((route) => route.join(' '));
    for (const name of [
      'GET /api/runtime', 'POST /api/admin/key', 'DELETE /api/agents/:id', 'GET /api/projects/:id/tickets',
      'GET /api/projects/:id/trash', 'DELETE /api/trash/:id', 'POST /api/batch', 'GET /api/notifications', 'POST /mcp',
      'POST /api/projects/:id/tickets/:ticketId/drafts/:draftId/versions/:version/approve',
    ]) expect(names).toContain(name);
    expect(names.length).toBeGreaterThan(50);
  });

  it('refuses every route without and with invalid credentials', async () => {
    const removed = service.createAgent('Removed');
    service.deactivateAgent(removed.id);
    const attempts: Record<string, string>[] = [
      {},
      { 'X-Api-Key': 'ab-wrong' }, { 'X-Admin-Key': 'wrong' }, { Cookie: 'agentboard_session=wrong' },
      { 'X-Api-Key': removed.apiKey, 'X-Admin-Key': '', Cookie: 'agentboard_session=' },
    ];
    const open: string[] = [];
    for (const [method, route] of [...routes, ['POST', '/graphql'], ['GET', '/index.html'], ['GET', '/app.js'], ['GET', '/projects/x']] as [string, string][]) {
      if (PUBLIC.has(`${method} ${route}`)) continue;
      for (const credentials of attempts) {
        const response = await fetch(base + route.replace(/:\w+/g, '1'), {
          method,
          redirect: 'manual',
          headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...credentials },
          ...(method === 'GET' ? {} : { body: '{}' }),
        });
        await response.body?.cancel();
        if (![401, 403].includes(response.status)) open.push(`${method} ${route} ${JSON.stringify(credentials)} → ${String(response.status)}`);
      }
    }
    expect(open).toEqual([]);
  }, 30_000);

  const openSocket = async (headers: Record<string, string>): Promise<WebSocket> => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/graphql`, 'graphql-transport-ws', { headers });
    await once(socket, 'open');
    return socket;
  };
  const refusal = async (headers: Record<string, string>): Promise<string> =>
    (await once(new WebSocket(`${base.replace('http', 'ws')}/graphql`, 'graphql-transport-ws', { headers }), 'error') as [Error])[0].message;

  it('refuses WebSockets without a credential and from other websites', async () => {
    const cookie = `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}`;
    expect(await refusal({})).toContain('401');
    expect(await refusal({ Cookie: 'agentboard_session=wrong' })).toContain('401');
    expect(await refusal({ Cookie: cookie, Origin: 'http://other.example' })).toContain('401');
    (await openSocket({ Cookie: cookie, Origin: base })).close();
  });

  it('protects the session cookie from scripts and other websites', async () => {
    const response = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: ADMIN_KEY }) });
    expect(response.headers.get('set-cookie')).toMatch(/^agentboard_session=[^;]+; HttpOnly; SameSite=Lax; Path=\//);
  });

  it('keeps requests without a credential small in the audit log, and the log away from agents', async () => {
    const headers = { 'Content-Type': 'application/json' };
    await fetch(`${base}/api/${'p'.repeat(1000)}`, { method: 'POST', headers, body: JSON.stringify({ text: 'anonymous-content' }) });
    const [entry] = service.getAllAuditEntries(1000).filter((row) => row.path.startsWith('/api/ppp'));
    expect(entry).toMatchObject({ statusCode: 401, requestBody: '' });
    expect(entry?.path).toHaveLength(200);
    const agent = service.createAgent('Curious');
    expect((await fetch(`${base}/api/audit`, { headers: { 'X-Api-Key': agent.apiKey } })).status).toBe(403);
    expect((await fetch(`${base}/api/audit`, { headers: { 'X-Admin-Key': ADMIN_KEY } })).status).toBe(200);
  });

  const closeCode = async (socket: WebSocket): Promise<number> => (await once(socket, 'close'))[0] as number;

  it('closes open WebSockets when an agent is removed, its key replaced or a person signs out', async () => {
    const first = service.createAgent('First');
    const second = service.createAgent('Second');
    const token = service.signIn(ADMIN_KEY) ?? '';
    const sockets = {
      first: await openSocket({ 'X-Api-Key': first.apiKey }),
      second: await openSocket({ 'X-Api-Key': second.apiKey }),
      person: await openSocket({ Cookie: `agentboard_session=${token}` }),
    };
    let closing = closeCode(sockets.first);
    service.deactivateAgent(first.id);
    expect(await closing).toBe(4403);
    expect(sockets.second.readyState).toBe(WebSocket.OPEN);
    closing = closeCode(sockets.second);
    service.replaceAgentKey(second.id);
    expect(await closing).toBe(4403);
    expect(sockets.person.readyState).toBe(WebSocket.OPEN);
    closing = closeCode(sockets.person);
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: `agentboard_session=${token}` } });
    expect(await closing).toBe(4403);
  });

  it('binds an MCP session to its agent and ends the stream when the agent is removed', async () => {
    const agent = service.createAgent('Streamer');
    const other = service.createAgent('Intruder');
    const headers = { 'X-Api-Key': agent.apiKey, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
    const started = await fetch(`${base}/mcp`, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
    });
    await started.text();
    const session = started.headers.get('mcp-session-id') ?? '';
    const stream = await fetch(`${base}/mcp`, { headers: { ...headers, 'Mcp-Session-Id': session } });
    expect(stream.status).toBe(200);
    const call = async (method: string, key: Record<string, string>): Promise<number> => {
      const response = await fetch(`${base}/mcp`, {
        method, headers: { Accept: headers.Accept, 'Content-Type': 'application/json', 'Mcp-Session-Id': session, ...key },
        ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } }) } : {}),
      });
      await response.body?.cancel();
      return response.status;
    };
    for (const method of ['POST', 'GET', 'DELETE']) {
      expect(await call(method, { 'X-Api-Key': other.apiKey })).toBe(403);
      expect(await call(method, {})).toBe(401);
    }
    expect(await call('POST', { 'X-Api-Key': agent.apiKey })).toBe(200);
    const ended = stream.text();
    service.deactivateAgent(agent.id);
    await ended;
    expect(await call('POST', { 'X-Api-Key': agent.apiKey })).toBe(403);
    expect((await fetch(`${base}/mcp`, { headers: { ...headers, 'Mcp-Session-Id': session } })).status).toBe(403);
  });

  it('keeps new admin keys and search texts out of the audit log', async () => {
    const headers = { 'X-Admin-Key': ADMIN_KEY, 'Content-Type': 'application/json' };
    const refused = await fetch(`${base}/api/admin/key`, { method: 'POST', headers, body: JSON.stringify({ new_key: 'secret-new-key-'.repeat(3) }) });
    expect(refused.status).toBe(409);
    await (await fetch(`${base}/api/search?q=secret-search`, { headers })).text();
    const log = JSON.stringify(service.getAllAuditEntries(1000));
    expect(log).toContain('/api/search');
    expect(log).not.toMatch(/secret-new-key|secret-search/);
  });
});
