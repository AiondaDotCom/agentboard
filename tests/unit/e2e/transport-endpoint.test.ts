import { createServer, type IncomingMessage, type Server } from 'node:http';
import { once } from 'node:events';
import { connect as connectTcp, type AddressInfo, type Socket } from 'node:net';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { BlockedError, type SignInSession } from '../../../src/services/device-sign-in.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashSecret } from '../../../src/credentials.js';
import { networkOf } from '../../../src/api/strangers.js';
import { TransportEndpoint, type TransportLimits } from '../../../src/api/transport.js';
import { PART_LIMITS } from '../../../src/api/held-parts.js';
import { inParts, Joined } from '../../../src/e2e/parts.js';
import { generateKeyPair, keyId } from '../../../src/e2e/keys.js';
import { decodeFrame, encodeFrame, LARGEST_FIRST_MESSAGE, Session, startHandshake, type Frame, type HelloAnswer } from '../../../src/e2e/transport.js';
import { BODY_TYPE, decodeBody, encodeBody } from '../../../src/e2e/wire.js';

const keys = generateKeyPair();
const signIn = (session: SignInSession, input: unknown): { version: number; token: string } => {
  const { answer } = input as { answer: string };
  if (answer === 'no') throw new BlockedError('Blocked');
  if (session.transcript.length !== 64) throw new Error('No transcript');
  return { version: 7, token: answer };
};
let http: Server;
let base: string;
let now: number;
let graphql: WebSocketServer;
let limits: TransportLimits | undefined;
let seen: { inner: boolean; headers: Record<string, unknown> }[];

beforeEach(async ({ task }) => {
  const app = express();
  limits = task.name.startsWith('limits') ? { sessions: 2, handshakesPerMinute: 6, handshakesPerAddress: 4, waitingBytes: 2 * 128 * 1024 } : undefined;
  if (limits !== undefined) app.set('trust proxy', true);
  now = 1_800_000_000_000;
  seen = [];
  http = createServer(app);
  const endpoint = new TransportEndpoint(http, keys, { isKnown: (headers): boolean => headers['x-api-key'] === 'k', signIn, credentials: (): string[] => ['other', 'k'].map(hashSecret) }, () => now, limits, { ...PART_LIMITS, answerBytes: 36 * 1024 * 1024 });
  app.use('/e', endpoint.routes());
  // Stands for GraphQL: checks the key like the real one, then repeats what it is told
  graphql = new WebSocketServer({ noServer: true, path: '/graphql', verifyClient: ({ req }: { req: IncomingMessage }): boolean => req.headers['x-api-key'] === 'k' });
  graphql.on('connection', (socket, req) => {
    seen.push({ inner: endpoint.isInner(req), headers: req.headers });
    socket.on('message', (data: Buffer) => {
      const text = data.toString();
      if (text === 'end') socket.close(4403);
      else socket.send(text === 'large' ? 'x'.repeat(17 * 1024 * 1024) : `re: ${text}`);
    });
  });
  endpoint.attach(graphql);
  if (task.name.startsWith('refuses everything readable')) app.use(endpoint.refuseReadable());
  app.use(express.json({ limit: '30mb' }));
  app.use((req, _res, next) => { seen.push({ inner: endpoint.isInner(req), headers: req.headers }); next(); });
  app.all('/api/echo', (req, res) => { res.status(req.method === 'DELETE' ? 409 : 200).setHeader('Set-Cookie', 'a=b').json({ method: req.method, query: req.query, body: req.body as unknown }); });
  app.get('/api/bytes', (_req, res) => { res.type(BODY_TYPE).send(encodeBody({ blocks: [Buffer.from([0, 255])] })); });
  app.get('/api/large', (_req, res) => { res.send('x'.repeat(17 * 1024 * 1024)); });
  app.get('/api/almost', (_req, res) => { res.send('x'.repeat(16 * 1024 * 1024 - 100)); });
  app.get('/api/huge', (_req, res) => { res.send('x'.repeat(40 * 1024 * 1024)); });
  app.get('/api/empty', (_req, res) => { res.removeHeader('Content-Type'); res.status(204).end(); });
  app.get('/api/broken', (req) => { req.socket.destroy(); });
  app.get('/api/cut', (req, res) => { res.setHeader('Content-Length', '99'); res.write('x'); setTimeout(() => { req.socket.destroy(); }, 20); });
  await new Promise<void>((resolve) => { http.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
});
afterEach(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

const post = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};
/** The body is a frame if the server took the message, otherwise an error. */
const exchange = async (id: string, message: Frame | Buffer): Promise<{ status: number; body: any }> => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const response = await fetch(`${base}/e`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Agentboard-Session': id }, body: Buffer.isBuffer(message) ? message : encodeFrame(message) });
  return { status: response.status, body: response.status === 200 ? decodeFrame(Buffer.from(await response.arrayBuffer())) : await response.json() };
};
/** What is inside of a message. Bodies are bytes. */
const inside = (request: object): Buffer => {
  const { body } = request as { body?: unknown };
  return encodeBody(typeof body === 'string' ? { ...request, body: Buffer.from(body) } : request);
};
/** Announces a body of 20 MB and sends the beginning of it. The answer, if there is one before the rest arrives. */
async function announce(headers: string, start = ''): Promise<{ socket: Socket; answer: Promise<string> }> {
  const socket = connectTcp((http.address() as AddressInfo).port, '127.0.0.1');
  const answer = new Promise<string>((resolve) => { socket.once('data', (data) => { resolve(data.toString()); }).on('error', () => undefined).once('close', () => { resolve('closed'); }); });
  await once(socket, 'connect');
  socket.write(`POST ${headers}\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 20000000\r\n\r\n${start}`);
  return { socket, answer };
}
async function connect(address = '10.0.0.1', credential?: string): Promise<Session> {
  const { hello, finish } = startHandshake(credential, now);
  return finish((await post('/e/handshake', hello, { 'X-Forwarded-For': address })).body as HelloAnswer, keyId(keys.publicKeys));
}
async function send(session: Session, request: unknown): Promise<{ status: number; headers: Record<string, unknown>; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const frame = session.seal('request', typeof request === 'string' ? Buffer.from(request) : inside(request as object));
  const { status, body } = await exchange(session.id, frame);
  expect(status).toBe(200);
  const inner = decodeBody(session.open('request', body as Frame, frame.n).content) as { status: number; headers: Record<string, unknown>; body: Buffer; part?: unknown };
  const text = inner.body.length < 10_000 ? inner.body.toString() : '';
  return { ...inner, body: 'part' in inner || inner.headers['content-type'] === BODY_TYPE ? inner.body : text.startsWith('{') ? JSON.parse(text) as unknown : text };
}

describe('/e', () => {
  it('carries requests to the same routes and brings back status, body and session', async () => {
    const session = await connect();
    const answer = await send(session, { method: 'POST', path: '/api/echo?a=1', headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'k', 'X-Forwarded-For': '1.2.3.4', Cookie: 7 }, body: '{"b":"ü"}' });
    expect(answer).toMatchObject({ status: 200, headers: { 'set-cookie': ['a=b'] }, body: { method: 'POST', query: { a: '1' }, body: { b: 'ü' } } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ inner: true, headers: { 'x-api-key': 'k' } });
    expect(seen[0]?.headers).not.toHaveProperty('x-forwarded-for');
    expect(seen[0]?.headers).not.toHaveProperty('cookie');
    expect(await send(session, { method: 'DELETE', path: '/api/echo' })).toMatchObject({ status: 409 });
    expect(await send(session, { method: 'GET', path: '/api/empty' })).toEqual({ status: 204, headers: {}, body: '' });
    await fetch(`${base}/api/echo`);
    expect(seen.at(-1)?.inner).toBe(false);
  });

  it('carries bytes as they are', async () => {
    const { headers, body } = await send(await connect(), { method: 'GET', path: '/api/bytes' });
    expect([headers['content-type'], decodeBody(body as Buffer)]).toEqual([BODY_TYPE, { blocks: [Buffer.from([0, 255])] }]);
  });

  it('says who has to be updated', async () => {
    const { formats, ...rest } = startHandshake().hello;
    // The first published client: no formats, and another number
    for (const old of [{ ...rest, v: 1 }, rest]) expect(await post('/e/handshake', old)).toMatchObject({ status: 426, body: { code: 'client_outdated', error: expect.stringMatching(/Update agentboard-client/) } });
    expect(await post('/e/handshake', { ...rest, v: 3, formats })).toMatchObject({ status: 426, body: { code: 'server_outdated' } });
    const { hello, finish } = startHandshake(undefined, undefined, [9]);
    const { status, body } = await post('/e/handshake', hello);
    expect(status).toBe(200);
    expect(() => finish(body, keyId(keys.publicKeys))).toThrow(expect.objectContaining({ code: 'server_outdated' }) as Error);
    // It has an id, but no connection
    expect((await exchange((body as HelloAnswer).sessionId, Buffer.alloc(40))).body).toMatchObject({ code: 'session_unknown' });
  });

  it('uses the token of a sign-in from then on, and only in this connection', async () => {
    const session = await connect();
    const signInWith = (body: string | undefined): Promise<unknown> => send(session, { method: 'POST', path: '/api/e2e/sign-in', body });
    for (const wrong of [undefined, '{']) expect(await signInWith(wrong)).toMatchObject({ status: 400 });
    expect(await signInWith('{"answer":"no"}')).toMatchObject({ status: 403, body: { code: 'agent_blocked' } });
    expect(await signInWith('{"answer":"k"}')).toMatchObject({ status: 200, body: { version: 7 } });
    await send(session, { method: 'GET', path: '/api/echo', headers: { 'X-Api-Key': 'mine' } });
    await send(await connect(), { method: 'GET', path: '/api/echo' });
    expect(seen.map(({ headers }) => headers['x-api-key'])).toEqual(['k', undefined]);
  });

  it('answers many requests at the same time', async () => {
    const session = await connect();
    const answers = await Promise.all(Array.from({ length: 40 }, (_, n) => send(session, { method: 'GET', path: `/api/echo?n=${String(n)}` })));
    expect(answers.map(({ body }) => Number(body.query.n))).toEqual(Array.from({ length: 40 }, (_, n) => n));
  });

  it('leads nowhere but to the API', async () => {
    const session = await connect();
    for (const path of ['/e', '/mcp', '/graphql', '/api/../mcp', '/api/%2e%2e/mcp', 'http://example.org/api/x', '//example.org/api/', '', 5]) {
      expect(await send(session, { method: 'GET', path }), String(path)).toMatchObject({ status: 400 });
    }
    for (const wrong of ['no json', { method: 'TRACE', path: '/api/echo' }, { path: '/api/echo' }, { method: 'POST', path: '/api/echo', body: {} }, { method: 'POST', path: '/api/echo', body: [Buffer.from('x')] }]) {
      expect(await send(session, wrong)).toMatchObject({ status: 400 });
    }
    expect(seen).toHaveLength(0);
  });

  it('reports failures inside the encryption', async () => {
    const session = await connect();
    expect(await send(session, { method: 'GET', path: '/api/large' })).toMatchObject({ status: 500, body: { error: 'The answer is too large' } });
    for (const path of ['/api/broken', '/api/cut']) expect(await send(session, { method: 'GET', path })).toMatchObject({ status: 500, body: { error: 'The request failed' } });
  });

  describe('in parts', () => {
    const key = { 'X-Api-Key': 'k', 'Content-Type': 'application/json' };
    const large = JSON.stringify({ text: 'ü"'.repeat(6_000_000) });
    const upload = async (session: Session, headers: object, change = (part: object): object => part): Promise<number[]> => {
      const answers = [];
      for (const { part, body } of inParts(Buffer.from(large))) answers.push((await send(session, { method: 'POST', path: '/api/echo', headers, part: change(part), body })).status);
      return answers;
    };

    it('takes and answers what one message cannot hold', async () => {
      const session = await connect();
      await send(session, { credentials: key });
      const parts = [...inParts(Buffer.from(large))];
      let answer: any; // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const { part, body } of parts) answer = await send(session, { method: 'POST', path: '/api/echo', headers: key, part, body });
      expect(seen).toHaveLength(1);
      expect(answer).toMatchObject({ status: 200, headers: { 'set-cookie': ['a=b'] }, part: { index: 0, count: 2 } });
      const joined = new Joined(answer.part.id, 2);
      joined.add(answer.part, answer.body);
      const rest: any = await send(session, { rest: { id: answer.part.id, index: 1 } }); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(JSON.parse(joined.add(rest.part, rest.body)?.toString() ?? '')).toEqual({ method: 'POST', query: {}, body: JSON.parse(large) });
      for (const wrong of [{ id: answer.part.id, index: 1 }, { id: answer.part.id, index: 'x' }, null]) expect(await send(session, { rest: wrong })).toMatchObject({ status: 410 });
    });

    it('holds nothing for somebody without credentials', async () => {
      const session = await connect();
      const part = { id: '0'.repeat(36), index: 0, count: 2 };
      expect(await send(session, { method: 'POST', path: '/api/echo', headers: { 'Content-Type': 'application/json' }, part, body: 'e30=' })).toMatchObject({ status: 200, body: { body: {} } });
      expect(await send(session, { method: 'GET', path: '/api/large' })).toMatchObject({ status: 500 });
    });

    it('refuses parts that do not belong together', async () => {
      const session = await connect();
      await send(session, { credentials: key });
      expect(await upload(session, key, (part) => ({ ...part, index: 1 }))).toEqual([429, 429]);
      expect(await upload(session, key, (part) => ({ ...part, count: 99 }))).toEqual([400, 400]);
      expect(seen).toHaveLength(0);
    });

    it('splits an answer that is too large only together with its headers, and gives up on the largest', async () => {
      const session = await connect();
      expect(await send(session, { method: 'GET', path: '/api/almost', headers: key })).toMatchObject({ status: 200, part: { index: 0, count: 2 } });
      expect(await send(session, { method: 'GET', path: '/api/huge', headers: key })).toMatchObject({ status: 500, body: { error: 'The answer is too large' } });
    });
  });

  describe('does not read much for strangers', () => {
    it('answers an unknown connection before its message arrives', async () => {
      for (const name of ['', '\r\nAgentboard-Session: unknown']) {
        const { socket, answer } = await announce(`/e HTTP/1.1${name}`);
        expect(await answer).toMatch(/^HTTP\/1.1 401 [^]*session_unknown/);
        socket.destroy();
      }
    });

    it('takes large messages only after valid credentials', async () => {
      const session = await connect();
      const request = (headers: object, length: number): object => ({ method: 'POST', path: '/api/echo', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify('x'.repeat(length)).replace(/.*/, '{"a":$&}') });
      const large = request({ 'X-Api-Key': 'k' }, 1_000_000);
      const status = async (): Promise<number> => (await exchange(session.id, session.seal('request', inside(large)))).status;
      expect(await send(session, request({}, LARGEST_FIRST_MESSAGE - 250))).toMatchObject({ status: 200 });
      expect(await status()).toBe(413);
      for (const credentials of [{ 'X-Api-Key': 'wrong' }, null]) expect(await send(session, { credentials })).toMatchObject({ status: 401 });
      expect(await status()).toBe(413);
      expect(await send(session, { credentials: { 'X-Api-Key': 'k' } })).toEqual({ status: 204, headers: {}, body: '' });
      expect(await status()).toBe(200);
    });
  });

  it('refuses repeated, changed and foreign messages without executing them', async () => {
    const session = await connect();
    const frame = session.seal('request', inside({ method: 'POST', path: '/api/echo' }));
    expect((await exchange(session.id, { ...frame, n: 2 })).body).toMatchObject({ code: 'refused' });
    expect((await exchange((await connect()).id, frame)).status).toBe(400);
    expect((await exchange(session.id, frame)).status).toBe(200);
    expect(await exchange(session.id, frame)).toMatchObject({ status: 400, body: { code: 'refused' } });
    expect(seen).toHaveLength(1);
  });

  it('ends connections after an hour', async () => {
    const session = await connect();
    now += 60 * 60 * 1000;
    const frame = session.seal('request', encodeBody({}));
    for (const id of [session.id, 'unknown', '']) expect(await exchange(id, frame)).toMatchObject({ status: 401, body: { code: 'session_unknown' } });
    await connect();
  });

  it('refuses malformed and oversized handshakes', async () => {
    expect((await post('/e/handshake', { v: 2, formats: [2] })).status).toBe(400);
    expect((await post('/e/handshake', '{')).body).toEqual({ error: 'Malformed request' });
    expect((await post('/e/handshake', { v: 1, random: 'x'.repeat(9000) })).status).toBe(413);
    expect((await fetch(`${base}/e`, { method: 'POST' })).status).toBe(401);
  });

  it('survives messages that are not what they should be', async () => {
    const session = await connect();
    const frame = session.seal('request', encodeBody({}));
    for (const id of ['__proto__', 'size', `${session.id}, ${session.id}`]) expect((await exchange(id, frame)).status).toBe(401);
    expect((await post('/e', { session: session.id })).status).toBe(401);
    for (const wrong of [Buffer.alloc(0), Buffer.alloc(15), Buffer.alloc(40, 255), Buffer.concat([encodeFrame(frame), Buffer.from('x')])]) expect((await exchange(session.id, wrong)).status).toBe(400);
    // Of the first version
    expect((await post('/e', { frame: { n: 1, ct: 'AAAA' } }, { 'Agentboard-Session': session.id })).status).toBe(400);
    const seal = vi.spyOn(Session.prototype, 'seal').mockImplementation(() => { throw new Error('unexpected'); });
    try {
      expect(await exchange(session.id, frame)).toEqual({ status: 500, body: { error: 'The request failed' } });
    } finally {
      seal.mockRestore();
    }
  });

  it('limits new connections for each address and in total, but not by refused ones', async () => {
    const shake = async (address: string, hello: unknown = startHandshake().hello): Promise<number> =>
      (await fetch(`${base}/e/handshake`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': address }, body: JSON.stringify(hello) })).status;
    const times = async (count: number, address: string, hello?: unknown): Promise<number[]> => { const all = []; for (let n = 0; n < count; n++) all.push(await shake(address, hello)); return all; };
    expect(await times(5, '10.0.0.1', {})).toEqual([400, 400, 400, 400, 429]);
    expect(await times(5, '10.0.0.2')).toEqual([200, 200, 200, 200, 429]);
    expect(await times(3, '10.0.0.3')).toEqual([200, 200, 429]);
    // Whoever shows valid credentials has a limit of their own, also at an address that is refused
    expect(await times(1, '10.0.0.2', startHandshake('wrong', now).hello)).toEqual([429]);
    expect(await times(1, '10.0.0.2', { ...startHandshake('k', now).hello, random: startHandshake().hello.random })).toEqual([429]);
    expect(await times(1, '10.0.0.2', { ...startHandshake('k', now).hello, random: undefined })).toEqual([429]);
    const mine = []; for (let n = 0; n < 5; n++) mine.push(await shake('10.0.0.2', startHandshake('k', now).hello));
    expect(mine).toEqual([200, 200, 200, 200, 429]);
    now += 60_000;
    expect(await shake('10.0.0.2')).toBe(200);
  });

  it('limits open connections by ending those that never signed in', async () => {
    const alive = async (session: Session): Promise<boolean> => (await exchange(session.id, session.seal('request', encodeBody({})))).status === 200;
    const signIn = (session: Session): Promise<unknown> => send(session, { method: 'GET', path: '/api/echo', headers: { 'X-Api-Key': 'k' } });
    const known = await connect();
    await signIn(known);
    const stranger = await connect();
    await send(stranger, { method: 'GET', path: '/api/echo', headers: { 'X-Api-Key': 'wrong' } });
    const second = await connect();
    const last = await connect();
    expect([await alive(known), await alive(stranger), await alive(second), await alive(last)]).toEqual([true, false, true, true]);
    // Too many known ones: the oldest one opens another connection
    await signIn(second);
    const third = await connect('10.0.0.2', 'k');
    expect([await alive(known), await alive(second), await alive(third)]).toEqual([false, true, true]);
  });

  it('limits: a repeated proof counts as a stranger and uses up nothing of the client', async () => {
    const shake = async (address: string, hello: unknown): Promise<number> => (await post('/e/handshake', hello, { 'X-Forwarded-For': address })).status;
    const { hello, finish } = startHandshake('k', now);
    const mine = finish((await post('/e/handshake', hello)).body as HelloAnswer, keyId(keys.publicKeys));
    const replayed = []; for (let n = 0; n < 5; n++) replayed.push(await shake('10.0.0.3', hello));
    // With the limit of that address
    expect(replayed).toEqual([200, 200, 200, 200, 429]);
    for (let n = 0; n < 3; n++) expect(await shake('10.0.0.3', startHandshake('k', now).hello)).toBe(200);
    now += 60_000;
    // Only its own later ones have pushed it out, not the repetitions
    const next = await connect('10.0.0.3', 'k');
    for (let n = 0; n < 4; n++) await shake('10.0.0.4', hello);
    expect((await exchange(next.id, next.seal('request', encodeBody({})))).status).toBe(200);
    expect((await exchange(mine.id, mine.seal('request', encodeBody({})))).status).toBe(401);
  });

  it('limits: a client with a wrong clock connects as a stranger', async () => {
    const at = async (time: unknown, address: string): Promise<number> => (await post('/e/handshake', { ...startHandshake('k', time as number).hello, time }, { 'X-Forwarded-For': address })).status;
    now += 60 * 60_000;
    for (const time of [now - 301_000, now + 301_000, undefined]) expect(await at(time, '10.0.0.1')).toBe(200);
    expect(await at(now - 301_000, '10.0.0.1')).toBe(200);
    expect(await at(now - 301_000, '10.0.0.1')).toBe(429);
    for (const time of [now - 299_000, now + 299_000]) expect(await at(time, '10.0.0.1')).toBe(200);
  });

  it('limits: a flood of connections does not end those of others', async () => {
    const alive = async (session: Session): Promise<boolean> => (await exchange(session.id, session.seal('request', encodeBody({})))).status === 200;
    // Has not sent anything yet, but has shown its credentials
    const agent = await connect('10.0.0.1', 'k');
    const victim = await connect('10.0.0.2');
    for (let round = 0; round < 4; round++) {
      now += 60_000;
      for (let n = 0; n < 4; n++) await connect('10.0.0.3');
    }
    expect([await alive(agent), await alive(victim)]).toEqual([true, true]);
  });

  it('counts a whole IPv6 network as one address', () => {
    expect(networkOf()).toBe('');
    for (const [address, network] of [['10.0.0.1', '10.0.0.1'], ['::ffff:10.0.0.1', '10.0.0.1'], ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2'], ['2001:db8::1', '2001:db8:0:0'], ['::1', ':0:0:0']]) expect(networkOf(address)).toBe(network);
  });

  describe('live', () => {
    const message = (session: Session, text: string): Buffer => Buffer.concat([Buffer.from(session.id), encodeFrame(session.seal('live', Buffer.from(text)))]);
    interface Line { socket: WebSocket; send: (text: string) => void; next: () => Promise<string>; closed: Promise<number> }
    /** A client that only trusts what it can open. */
    async function live(session: Session, first: unknown = { headers: { 'X-Api-Key': 'k', Origin: 'http://other.example' } }): Promise<Line> {
      const socket = new WebSocket(`${base.replace('http', 'ws')}/e`);
      const waiting: string[] = [];
      const readers: ((text: string) => void)[] = [];
      socket.on('message', (data: Buffer) => {
        const text = session.open('live', decodeFrame(data)).content.toString();
        const reader = readers.shift();
        if (reader === undefined) waiting.push(text); else reader(text);
      });
      const closed = new Promise<number>((resolve) => { socket.on('close', resolve); });
      await once(socket, 'open');
      const send = (text: string): void => { socket.send(message(session, text)); };
      send(JSON.stringify(first));
      return { socket, send, closed, next: () => new Promise((resolve) => { const text = waiting.shift(); if (text === undefined) readers.push(resolve); else resolve(text); }) };
    }

    it('carries the messages of GraphQL in both directions', async () => {
      const line = await live(await connect());
      expect(await line.next()).toBe('{"type":"open"}');
      expect(seen).toMatchObject([{ inner: true, headers: { 'x-api-key': 'k' } }]);
      expect(seen[0]?.headers).not.toHaveProperty('origin');
      for (const text of ['one', 'ü']) line.send(text);
      expect([await line.next(), await line.next()]).toEqual(['re: one', 're: ü']);
      line.send('end');
      await line.closed;
      expect(graphql.clients.size).toBe(0);
    });

    it('ends the connection inside when the client leaves', async () => {
      const line = await live(await connect());
      await line.next();
      line.socket.close();
      await expect.poll(() => graphql.clients.size).toBe(0);
    });

    it('refuses invalid credentials like a direct connection', async () => {
      for (const first of [{}, { headers: { 'x-api-key': 'wrong' } }]) await (await live(await connect(), first)).closed;
      expect(seen).toHaveLength(0);
    });

    it('ends when a message is repeated, missing, changed or too large', async () => {
      const breaks: ((line: Line, session: Session) => void)[] = [
        (line, session): void => { const text = message(session, 'twice'); line.socket.send(text); line.socket.send(text); },
        (line, session): void => { session.seal('live', Buffer.from('dropped')); line.send('after'); },
        (line): void => { line.socket.send(Buffer.concat([Buffer.alloc(36), encodeFrame({ n: 2, ct: Buffer.from('AAAA') })])); },
        (line): void => { line.socket.send('no json'); },
        (line): void => { line.socket.send('x'.repeat(200 * 1024)); },
        (line): void => { line.send('large'); },
      ];
      for (const interfere of breaks) {
        const session = await connect();
        const line = await live(session);
        await line.next();
        interfere(line, session);
        await line.closed;
      }
    });

    it('opens one line for each connection, and none for an unknown one', async () => {
      const session = await connect();
      const line = await live(session);
      await line.next();
      expect(await (await live(session)).closed).toBe(4401);
      const other = await connect();
      now += 60 * 60 * 1000;
      expect(await (await live(other)).closed).toBe(4401);
      line.socket.close();
    });

    it('waits only briefly for the first message and ends with the connection', async () => {
      const session = await connect();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const silent = new WebSocket(`${base.replace('http', 'ws')}/e`);
        const closed = once(silent, 'close');
        await once(silent, 'open');
        const line = await live(session);
        await line.next();
        vi.advanceTimersByTime(10_000);
        await closed;
        expect(line.socket.readyState).toBe(WebSocket.OPEN);
        vi.advanceTimersByTime(60 * 60 * 1000);
        await line.closed;
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses everything readable if the server is set up that way', async () => {
      for (const path of ['/api/echo', '/mcp', '/graphql', '/API/echo']) {
        const response = await fetch(base + path, { method: 'POST', headers: { 'X-Api-Key': 'k' } });
        expect([response.status, await response.json()]).toMatchObject([403, { code: 'encrypted_only' }]);
      }
      const page = await fetch(`${base}/login.html`, { headers: { Accept: 'text/html,*/*;q=0.8' } });
      expect([page.status, await page.text()]).toEqual([403, expect.stringMatching(/^This server only accepts/)]);
      const [error] = await once(new WebSocket(`${base.replace('http', 'ws')}/graphql`, { headers: { 'x-api-key': 'k' } }), 'error') as [Error];
      expect(error.message).toContain('403');
      // Whoever leaves right away, or never closes the own side, does no harm
      const upgrade = 'GET /graphql HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
      const { port } = http.address() as AddressInfo;
      for (let round = 0; round < 50; round++) {
        const socket = connectTcp(port, '127.0.0.1');
        socket.on('error', () => undefined);
        await once(socket, 'connect');
        socket.write(upgrade);
        await new Promise((resolve) => setImmediate(resolve));
        socket.resetAndDestroy();
      }
      const open = connectTcp({ port, host: '127.0.0.1', allowHalfOpen: true });
      open.resume();
      open.write(upgrade);
      await once(open, 'end');
      await expect.poll(() => new Promise((resolve) => { http.getConnections((_error, count) => { resolve(count); }); })).toBeLessThan(5);
      open.destroy();
      expect(seen).toHaveLength(0);
      expect(await send(await connect(), { method: 'GET', path: '/api/echo' })).toMatchObject({ status: 200 });
      const line = await live(await connect());
      expect(await line.next()).toBe('{"type":"open"}');
      line.socket.close();
    });

    it('limits: ends the oldest of too many lines that say nothing', async () => {
      const silent = Array.from({ length: 3 }, () => new WebSocket(`${base.replace('http', 'ws')}/e`));
      await once(silent[0] as WebSocket, 'close');
      const line = await live(await connect());
      expect(await line.next()).toBe('{"type":"open"}');
      for (const socket of [...silent, line.socket]) socket.close();
    });

    it('limits: ends the line of a connection that has to make room', async () => {
      const line = await live(await connect('10.0.0.1', 'k'));
      await line.next();
      for (let n = 0; n < 2; n++) await connect('10.0.0.1', 'k');
      await line.closed;
    });

    it('leaves all other WebSockets to GraphQL', async () => {
      const direct = new WebSocket(`${base.replace('http', 'ws')}/graphql`, { headers: { 'x-api-key': 'k' } });
      await once(direct, 'open');
      expect(seen).toMatchObject([{ inner: false }]);
      direct.close();
      const [error] = await once(new WebSocket(`${base.replace('http', 'ws')}/other`, { headers: { 'x-api-key': 'k' } }), 'error') as [Error];
      expect(error.message).toContain('400');
    });
  });
});
