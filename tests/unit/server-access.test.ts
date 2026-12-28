import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import type { Encodable } from '../../src/e2e/encoding.js';
import { generateKeyPair, keyId, sign } from '../../src/e2e/keys.js';
import { startHandshake } from '../../src/e2e/transport.js';
import type { BoardService } from '../../src/services/board.service.js';
import { Forge, type Submission, type Wish } from './e2e/forge.js';
import { exampleVault, secretsOf } from './e2e/example-vault.js';

// Runs the real server in this process, so its route table can be read.
// A new route is covered automatically; making one public needs an entry here.
const PUBLIC = new Set(['POST /api/auth/login', 'POST /api/auth/logout', 'GET /api/auth/status',
  // Only opens an encrypted connection. What is sent through it is checked on its own below
  'POST /e/handshake',
  // An agent has no key yet when it pairs; the random id is its only access
  'GET /api/e2e/pairings/:id', 'POST /api/e2e/pairings/:id/request', 'POST /api/e2e/pairings/:id/reveal', 'POST /api/e2e/pairings/:id/claim',
  // Signed by the key pair of the agent, after the owner has let it in again
  'POST /api/e2e/agents/:id/access']);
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
      'GET /api/e2e/owner/vault', 'PUT /api/e2e/owner/vault',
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

  it('keeps the database for its own user', () => {
    const files = fs.readdirSync(dir).filter((name) => name.startsWith('board.db'));
    expect(files).toHaveLength(3);
    for (const file of files) expect(fs.statSync(path.join(dir, file)).mode & 0o077, file).toBe(0);
  });

  it('refuses them just the same when they arrive encrypted', async () => {
    const post = async (route: string, body: unknown, headers = {}): Promise<unknown> =>
      (await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();
    const { hello, finish } = startHandshake();
    const session = finish(await post('/e/handshake', hello), keyId(service.e2e.serverKeys().publicKeys));
    const inside = async (method: string, route: string, headers: Record<string, string>): Promise<number> => {
      const frame = session.seal('request', Buffer.from(JSON.stringify({ method, path: route, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: '{}' }) })));
      const answer = await post('/e', { frame }, { 'Agentboard-Session': session.id }) as { frame: unknown };
      return (JSON.parse(session.open('request', answer.frame, frame.n).content.toString()) as { status: number }).status;
    };
    const open: string[] = [];
    const api = routes.filter(([method, route]) => route.startsWith('/api/') && !PUBLIC.has(`${method} ${route}`));
    for (const [method, route] of api) {
      for (const headers of [{}, { 'x-api-key': 'ab-wrong' }, { cookie: 'agentboard_session=wrong' }] as Record<string, string>[]) {
        const status = await inside(method, route.replace(/:\w+/g, '1'), headers);
        if (![401, 403].includes(status)) open.push(`${method} ${route} → ${String(status)}`);
      }
    }
    expect(api.length).toBeGreaterThan(50);
    expect(open).toEqual([]);
    expect(await inside('GET', '/api/projects', { cookie: `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}` })).toBe(200);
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

  it('sends the audit log only to people', async () => {
    const agent = service.createAgent('Listener');
    const listen = async (headers: Record<string, string>): Promise<{ type: string }[]> => {
      const socket = await openSocket(headers);
      const heard: { type: string }[] = [];
      socket.on('message', (data) => {
        const message = JSON.parse(String(data as Buffer)) as { type: string };
        heard.push(message);
        if (message.type === 'connection_ack') socket.send(JSON.stringify({ id: '1', type: 'subscribe', payload: { query: 'subscription { auditAdded { method path requestBody } }' } }));
      });
      socket.send(JSON.stringify({ type: 'connection_init' }));
      await expect.poll(() => heard.length).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      service.createProject('Seen by people');
      await new Promise((resolve) => setTimeout(resolve, 200));
      socket.close();
      return heard;
    };
    const cookie = `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}`;
    expect(JSON.stringify(await listen({ Cookie: cookie }))).toContain('"auditAdded":{');
    expect(JSON.stringify(await listen({ 'X-Admin-Key': ADMIN_KEY }))).toContain('"auditAdded":{');
    for (const headers of [{ 'X-Api-Key': agent.apiKey }, { 'X-Api-Key': agent.apiKey, Cookie: cookie }]) {
      const heard = JSON.stringify(await listen(headers));
      expect(heard).not.toContain('"auditAdded":{');
      expect(heard).toContain('Only a signed-in person');
    }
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

  it('keeps the protected keys of the owner away from agents and out of every log', async () => {
    const owner = generateKeyPair();
    service.e2e.setOwner(owner.publicKeys);
    const agent = service.createAgent('Reader');
    const vault = exampleVault(1);
    const signed = { vault, signature: sign('owner-vault', vault as unknown as Encodable, owner.secretKeys) };
    const call = async (method: string, route: string, credentials: Record<string, string>, body?: object): Promise<{ status: number; text: string }> => {
      const response = await fetch(base + route, {
        method, headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...credentials },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    };
    const person = { Cookie: `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}` };
    const key = { 'X-Api-Key': agent.apiKey };
    const route = '/api/e2e/owner/vault';
    expect((await call('PUT', route, key, signed)).status).toBe(403);
    expect((await call('GET', route, person)).text).toBe('{"vault":null}');
    expect((await call('PUT', route, person, { ...signed, signature: {} })).status).toBe(400);
    expect((await call('PUT', route, { ...person, Origin: 'http://other.example' }, signed)).status).toBe(403);
    expect((await call('PUT', route, person, signed)).status).toBe(200);
    expect(JSON.parse((await call('GET', route, person)).text)).toEqual(signed);

    const mcp = (method: string, params: object): object => ({ jsonrpc: '2.0', id: 1, method, params });
    const started = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...key },
      body: JSON.stringify(mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })),
    });
    await started.text();
    const session = { ...key, 'Mcp-Session-Id': started.headers.get('mcp-session-id') ?? '' };
    const tools = await call('POST', '/mcp', session, mcp('tools/list', {}));
    expect(tools.text).toContain('create_ticket');
    expect(tools.text).not.toMatch(/vault/i);
    const operations = { operations: ['owner_vault', 'get_owner_vault', 'ownerVault'].map((op) => ({ op, args: {} })) };
    const fields = await call('POST', '/graphql', person, { query: '{ __schema { types { name fields { name } } } }' });
    expect(fields.text).toContain('boardEventAdded');
    expect(fields.text).not.toMatch(/vault/i);
    const answers = [
      await call('GET', route, key), await call('POST', '/api/batch', key, operations),
      await call('POST', '/graphql', key, { query: '{ __typename }' }), await call('GET', '/api/agents', key),
    ];
    expect(answers[0]?.status).toBe(403);
    expect(answers[2]?.status).toBe(401);
    const visible = JSON.stringify([answers, service.getAllAuditEntries(1000), (await call('GET', '/api/notifications', person)).text]);
    expect(visible).toContain('owner vault 1');
    for (const secret of secretsOf(vault)) expect(visible).not.toContain(secret);
  });

  it('logs who changed what in an encrypted project, but never an envelope', async () => {
    const owner = generateKeyPair();
    vi.spyOn(service.e2e, 'getOwner').mockReturnValue(owner.publicKeys);
    vi.spyOn(service.e2e as unknown as { requireOwner: () => unknown }, 'requireOwner').mockReturnValue(owner.publicKeys);
    const [agent, keys] = [service.createAgent('Writer'), generateKeyPair()];
    const forge = new Forge(owner);
    const post = async (route: string, body: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<Response> =>
      fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const { hello, finish } = startHandshake();
    const session = finish(await (await post('/e/handshake', hello)).json(), keyId(service.e2e.serverKeys().publicKeys));
    const inside = async (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<{ status: number }> => {
      const frame = session.seal('request', Buffer.from(JSON.stringify({ method, path, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })));
      const answer = await (await post('/e', { frame }, { 'Agentboard-Session': session.id })).json() as { frame: unknown };
      return JSON.parse(session.open('request', answer.frame, frame.n).content.toString()) as { status: number };
    };
    const [person, member] = [{ 'X-Admin-Key': ADMIN_KEY }, { 'X-Api-Key': agent.apiKey }];
    const sent: Submission[] = [];
    const entries = `/api/e2e/projects/${forge.projectId}/entries`;
    const wish = (id: string): Wish => ({ kind: 'ticket.create', id, texts: { title: 'Title', description: 'Text' }, values: { column: 'todo' } });
    const creation = forge.creation([{ agentId: agent.id, name: agent.name, keys: keys.publicKeys }]);
    sent.push(creation);
    expect((await post('/api/e2e/projects', creation, person)).status).toBe(200);
    forge.accept(creation);
    for (const [index, send] of [post, inside].entries()) {
      const taken = forge.sign(keys, [wish(`ticket-000${String(index)}`)]);
      const stale = forge.sign(keys, [wish('ticket-0008')]);
      sent.push(taken, stale);
      expect((await send(entries, taken, member)).status).toBe(200);
      forge.accept(taken);
      expect((await send(entries, stale, member)).status).toBe(409);
      expect((await send(entries, { ...stale, keys: 'x' }, member)).status).toBe(400);
      expect((await send(entries, stale)).status).toBe(401);
      // Ways that do not exist
      expect((await send(entries, stale, member, 'PUT')).status).toBe(404);
      for (const credential of [member, { Cookie: `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}` }]) expect((await send(`${entries}/more`, stale, credential)).status).toBe(404);
      expect((await send('/api/e2e', stale)).status).toBe(404);
    }
    expect(service.getAllAuditEntries(1000).filter(({ path: route }) => route === `/e2e/projects/${forge.projectId}`).map((row) => [row.agentId, row.statusCode, row.requestBody])).toEqual([
      [agent.id, 200, 'ticket.create ticket-0001'], [agent.id, 200, 'ticket.create ticket-0000'], [null, 200, expect.stringMatching(/^project\.create /)],
    ]);

    const { db } = (service as unknown as { db: { db: { prepare: (sql: string) => { all: () => unknown[] } } } }).db;
    const stored = JSON.stringify(['activity_log', 'audit_log', 'board_events'].map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
    /** Everything long: ciphertexts, signatures, wrapped keys, hashes of texts. */
    const secrets = (value: unknown): string[] => (typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap(secrets)).filter((text) => text.length > 20 && text !== forge.projectId && text !== agent.id);
    const envelopes = sent.flatMap(secrets);
    expect(envelopes.length).toBeGreaterThan(50);
    expect(envelopes.filter((text) => stored.includes(text))).toEqual([]);
    expect(stored).not.toMatch(/"ct|"sealed|"wrapped/);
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
