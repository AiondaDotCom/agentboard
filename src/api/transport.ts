import { randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import { duplexPair } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { E2eError } from '../e2e/encoding.js';
import type { SignInSession } from '../services/device-sign-in.js';
import { serviceErrorOf } from './routes/helpers.js';
import type { KeyPair } from '../e2e/keys.js';
import { decodeBody, encodeBody } from '../e2e/wire.js';
import { fitsInMessage, parsePart, partOf, countParts, type Part } from '../e2e/parts.js';
import { HeldParts, PART_LIMITS } from './held-parts.js';
import { ShownCredentials } from './shown-credentials.js';
import { firstToGo, networkOf, STRANGER_BODY, StrangerMessages } from './strangers.js';
import { answerHandshake, decodeFrame, encodeFrame, OutdatedError, type Session } from '../e2e/transport.js';

/**
 * /e – every request once more encrypted up to this process, for servers behind a
 * CDN or company proxy that ends TLS. What is inside goes through the same server
 * as any other request, so all routes, checks and logs stay the same.
 */

const LIFETIME = 60 * 60 * 1000;
/** `sessions` counts twice: for strangers, and for whoever has shown credentials. */
export const LIMITS = { sessions: 1000, handshakesPerMinute: 1200, handshakesPerAddress: 120, waitingBytes: 32 * 1024 * 1024 };
export type TransportLimits = typeof LIMITS;
/** The largest message with its numbers. */
const LARGEST_BODY = '17mb';
/** Messages are bytes, not text. */
const FRAME_TYPE = 'application/octet-stream';
const frames = ({ limit }: { limit: number | string }): RequestHandler => express.raw({ limit, type: FRAME_TYPE });
/** Characters of a session id, at the start of each live message from a client. */
const ID_LENGTH = 36;
/** Which connection a message belongs to. Outside of the body, so that the server knows it before it reads that. */
const SESSION_HEADER = 'agentboard-session';
/** Only these reach the inner request. */
const HEADERS = ['content-type', 'cookie', 'x-admin-key', 'x-api-key'];
/** One part of a request has arrived, others are missing. */
const CONTINUE = 202;
const SIGN_IN = '/api/e2e/sign-in';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Before the first valid message nobody has shown to hold the keys. */
const LIVE_START = 10_000;
/** Clients only subscribe and answer. Everything large goes through requests. */
const LIVE_MAX = 128 * 1024;

interface Entry {
  readonly session: Session;
  readonly expires: number;
  /** The credential the client has shown at the start, otherwise its network. */
  readonly holder: string;
  readonly proven: boolean;
  /** Has sent valid credentials. */
  known: boolean;
  /** One WebSocket for each connection, so that its numbers show every gap. */
  live: boolean;
  /** Takes the place of the API key once the agent has signed in. The client never sees it. */
  token?: string;
  /** Ends the WebSocket together with the connection. */
  end?: () => void;
}

interface InnerRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer | undefined;
  /** Set if `body` is only one part. */
  readonly part?: Part;
}

interface InnerAnswer {
  readonly status: number;
  readonly headers: Record<string, string | string[]>;
  readonly body: Buffer;
  readonly part?: Part;
}

/** Everything else comes from the way in between, or has no meaning here. */
function allowedHeaders(headers: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries((headers ?? {}) as Record<string, unknown>)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter((header): header is [string, string] => HEADERS.includes(header[0]) && typeof header[1] === 'string'));
}

function parseContent(content: Buffer): Record<string, unknown> {
  try {
    return decodeBody(content) as Record<string, unknown>;
  } catch {
    throw new E2eError('Malformed request');
  }
}

function parseRequest({ method, path, headers, body, part }: Record<string, unknown>, mostParts: number): InnerRequest {
  // Resolved first, so that dots cannot lead out of /api
  const target = typeof path === 'string' && path.startsWith('/') ? new URL(`http://inner${path}`) : null;
  if (typeof method !== 'string' || !METHODS.includes(method) || target?.pathname.startsWith('/api/') !== true) throw new E2eError('This request is not possible here');
  if (body !== undefined && !Buffer.isBuffer(body)) throw new E2eError('Malformed request');
  return { method, path: target.pathname + target.search, headers: allowedHeaders(headers), body, ...(part === undefined ? {} : { part: parsePart(part, mostParts) }) };
}

export interface Access {
  /** True for headers any route would accept. */
  readonly isKnown: (headers: IncomingHttpHeaders) => boolean;
  /** Hashes of all credentials a client can show with the handshake. */
  readonly credentials: () => readonly string[];
  /** Checks an agent with a key pair. It belongs here, because it is bound to the connection. */
  readonly signIn: (session: SignInSession, input: unknown) => { version: number; token: string };
}

export class TransportEndpoint {
  private readonly sessions = new Map<string, Entry>();
  private readonly inner = new WeakSet();
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: LIVE_MAX });
  private readonly parts: HeldParts;
  /** Also for all other requests to this server. */
  readonly strangers: StrangerMessages;
  private readonly shown: ShownCredentials;
  private encryptedOnly = false;
  private handshakes = { minute: 0, count: 0, holders: new Map<string, number>() };

  constructor(private readonly server: Server, private readonly keys: KeyPair, private readonly access: Access, private readonly now: () => number = Date.now, private readonly limits = LIMITS, partLimits = PART_LIMITS) {
    this.parts = new HeldParts(partLimits);
    this.shown = new ShownCredentials(access.credentials, limits.handshakesPerAddress, now);
    this.strangers = new StrangerMessages(limits.waitingBytes);
  }

  /** True for requests that arrived encrypted. */
  isInner(req: IncomingMessage): boolean {
    return this.inner.has(req.socket);
  }

  /** Has its own body parsers with their own limits, so it belongs before all others. */
  routes(): Router {
    const router = Router();
    const [small, large] = [this.strangers.parser(STRANGER_BODY, frames), frames({ limit: LARGEST_BODY })];
    router.post('/handshake', this.strangers.parser(8 * 1024), (req, res) => { this.handshake(req, res); });
    router.post('/', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      const entry = this.find(req.headers[SESSION_HEADER]);
      if (entry === undefined) {
        res.status(401).json({ error: 'Unknown or expired connection', code: 'session_unknown' });
        return;
      }
      (entry.known ? large : small)(req, res, (error) => {
        if (error === undefined) this.exchange(entry, req, res).catch(next);
        else next(error);
      });
    });
    // Four parameters make it a handler for errors. Those of the parsers have a status
    router.use((error: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
      void next;
      res.status(error.status ?? 500).json({ error: error.status === undefined ? 'The request failed' : 'Malformed request' });
    });
    return router;
  }

  /** For `ENCRYPTED_ONLY`: refuses what whoever ends TLS on the way could read. */
  refuseReadable(): RequestHandler {
    this.encryptedOnly = true;
    return (req, res, next) => {
      if (this.isInner(req)) { next(); return; }
      const error = 'This server only accepts encrypted connections. Use agentboard-client';
      res.status(403);
      // A person who opens the board here must not get to a form that would send the admin key
      if (req.accepts(['json', 'html']) === 'html') res.type('text').send(error);
      else res.json({ error, code: 'encrypted_only' });
    };
  }

  /** Answers the WebSockets of the server: encrypted ones here, all others in `graphql`. */
  attach(graphql: WebSocketServer): void {
    this.sockets.on('connection', (socket: WebSocket, req: Request) => { this.live(socket, req.socket.remoteAddress); });
    this.server.on('upgrade', (req, socket, head) => {
      const isEncrypted = req.url?.split('?')[0] === '/e';
      if (this.encryptedOnly && !isEncrypted && !this.isInner(req)) {
        // Node no longer listens for errors here, and one of them would end the server
        socket.on('error', () => { socket.destroy(); });
        socket.on('finish', () => { socket.destroy(); });
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const target = isEncrypted ? this.sockets : graphql;
      target.handleUpgrade(req, socket, head, (opened) => { target.emit('connection', opened, req); });
    });
  }

  private handshake(req: Request, res: Response): void {
    res.setHeader('Cache-Control', 'no-store');
    const credential = this.shown.of(req.body as object);
    const holder = credential ?? networkOf(req.ip);
    const proven = credential !== undefined;
    if (!this.mayConnect(holder, proven)) {
      res.status(429).setHeader('Retry-After', '60').json({ error: 'Too many new connections. Try again in a minute.', code: 'busy' });
      return;
    }
    try {
      const { answer, session } = answerHandshake(req.body, this.keys);
      // No common format: the client reads in the signed answer who has to be updated
      if (session === undefined) { res.json(answer); return; }
      this.sessions.set(session.id, { session, expires: this.now() + LIFETIME, holder, proven, known: false, live: false });
      this.makeRoom();
      res.json(answer);
    } catch (error) {
      // Refused before the expensive part, so it must not use up the limit of the others
      if (!proven) this.handshakes.count--;
      if (error instanceof OutdatedError) res.status(426).json({ error: error.message, code: error.code });
      else res.status(400).json({ error: (error as Error).message });
    }
  }

  /** Each credential has a limit of its own, so that strangers cannot keep anybody out who is set up. */
  private mayConnect(holder: string, proven: boolean): boolean {
    const minute = Math.floor(this.now() / 60_000);
    if (this.handshakes.minute !== minute) this.handshakes = { minute, count: 0, holders: new Map() };
    const { holders } = this.handshakes;
    const own = (holders.get(holder) ?? 0) + 1;
    if (own > this.limits.handshakesPerAddress || (!proven && this.handshakes.count >= this.limits.handshakesPerMinute)) return false;
    holders.set(holder, own);
    if (!proven) this.handshakes.count++;
    return true;
  }

  /** Never refuses: whoever loses the connection simply opens another one. */
  private makeRoom(): void {
    for (const [id, { expires }] of this.sessions) if (expires <= this.now()) this.sessions.delete(id);
    for (const isStranger of [true, false]) {
      const entries = [...this.sessions.values()].filter(({ proven, known }) => isStranger === !(proven || known));
      if (entries.length <= this.limits.sessions) continue;
      const { session, end } = firstToGo(entries);
      this.sessions.delete(session.id);
      end?.();
    }
  }

  private find(id: unknown): Entry | undefined {
    const entry = typeof id === 'string' ? this.sessions.get(id) : undefined;
    return entry === undefined || entry.expires <= this.now() ? undefined : entry;
  }

  private async exchange(entry: Entry, req: Request, res: Response): Promise<void> {
    let opened: ReturnType<Session['open']>;
    try {
      opened = entry.session.open('request', decodeFrame(req.body));
    } catch {
      // No details: whoever changed something on the way learns nothing
      res.status(400).json({ error: 'The message was refused', code: 'refused' });
      return;
    }
    const answer = await this.forward(opened.content, entry);
    res.type(FRAME_TYPE).send(this.seal(entry, answer, opened.n));
  }

  private seal({ session, known }: Entry, answer: InnerAnswer, re: number): Buffer {
    const { body } = answer;
    const send = (value: Buffer): Buffer => encodeFrame(session.seal('request', value, re));
    const whole = encodeBody(answer);
    if (fitsInMessage(whole)) return send(whole);
    // Nobody else has anything to get that is this large
    if (!known || this.parts.isTooLarge(body)) return send(encodeBody(failure(500, 'The answer is too large')));
    const id = randomUUID();
    this.parts.keep(session.id, id, body);
    return send(encodeBody({ ...answer, part: { id, index: 0, count: countParts(body) }, body: partOf(body, 0) }));
  }

  private async forward(content: Buffer, entry: Entry): Promise<InnerAnswer> {
    let inner: InnerRequest;
    try {
      const given = parseContent(content);
      if (given['rest'] !== undefined) return this.rest(entry, given['rest']);
      if (given['credentials'] !== undefined) return this.recognise(entry, given['credentials']);
      inner = parseRequest(given, this.parts.most);
    } catch (error) {
      return failure(400, (error as Error).message);
    }
    if (inner.method === 'POST' && inner.path === SIGN_IN) return this.signIn(entry, inner.body?.toString());
    const headers = withToken(inner.headers, entry);
    entry.known ||= this.access.isKnown(headers);
    let { body } = inner;
    if (inner.part !== undefined) {
      // Without credentials nothing is collected, and the route itself says what is missing
      if (!entry.known) body = undefined;
      else {
        try {
          body = this.parts.collect(entry.session.id, inner.part, body);
        } catch (error) {
          return failure(429, `${(error as Error).message}. The server may be busy with other large requests. Nothing was changed, try again`);
        }
        if (body === undefined) return { status: CONTINUE, headers: {}, body: NOTHING };
      }
    }
    return this.dispatch({ ...inner, headers, body }).catch(() => failure(500, 'The request failed'));
  }

  /** For clients whose first request is large: only afterwards the server takes it. */
  private recognise(entry: Entry, headers: unknown): InnerAnswer {
    entry.known ||= this.access.isKnown(withToken(allowedHeaders(headers), entry));
    return entry.known ? { status: 204, headers: {}, body: NOTHING } : failure(401, 'Unauthorized: these credentials are not valid');
  }

  /** A further part of an answer. */
  private rest({ session }: Entry, wanted: unknown): InnerAnswer {
    const { id, index } = (wanted ?? {}) as Record<string, unknown>;
    const next = Number.isSafeInteger(index) ? this.parts.next(session.id, String(id), index as number) : undefined;
    return next === undefined ? failure(410, 'This answer is no longer there') : { status: 200, headers: {}, ...next };
  }

  private signIn(entry: Entry, body = ''): InnerAnswer {
    try {
      const { version, token } = this.access.signIn(entry.session, JSON.parse(body));
      entry.token = token;
      entry.known = true;
      return jsonAnswer(200, { version });
    } catch (error) {
      if (error instanceof SyntaxError) return failure(400, 'Malformed request');
      const { status, body: answer } = serviceErrorOf(error);
      return jsonAnswer(status, answer);
    }
  }

  /** A connection inside this process, without a port anyone else could reach. */
  private connectInside(): never {
    const [near, far] = duplexPair();
    this.inner.add(far);
    // Unlike the ends of a network connection, these do not notice when the other one is gone
    near.on('close', () => { far.destroy(); });
    far.on('close', () => { if (!far.writableFinished) near.destroy(new Error('The connection was closed')); });
    this.server.emit('connection', far);
    return near as never;
  }

  /**
   * The first message carries the credentials, all later ones are those of GraphQL.
   * Both sides count: a message that is missing or doubled ends the connection, and
   * the client loads what it does not know.
   */
  private live(outer: WebSocket, address: string | undefined): void {
    let inner: WebSocket | undefined;
    let session: Session;
    let received = 0;
    const end = (): void => { outer.close(); };
    let limit = setTimeout(end, LIVE_START);
    const release = this.strangers.hold(address, LIVE_MAX, () => { outer.terminate(); });
    const send = (content: Buffer): void => { outer.send(encodeFrame(session.seal('live', content))); };
    const begin = (entry: Entry, content: Buffer): WebSocket => {
      entry.live = true;
      entry.end = end;
      clearTimeout(limit);
      release();
      limit = setTimeout(end, entry.expires - this.now());
      const headers = withToken(allowedHeaders((JSON.parse(content.toString('utf8')) as { headers?: unknown }).headers), entry);
      entry.known ||= this.access.isKnown(headers);
      const opened = new WebSocket('ws://localhost/graphql', 'graphql-transport-ws', { headers, createConnection: (): never => this.connectInside() });
      opened.on('open', () => { send(Buffer.from('{"type":"open"}')); });
      opened.on('message', (data: Buffer) => {
        // Too large for one message: the gap in the numbers would show it anyway
        try { send(data); } catch { end(); }
      });
      opened.on('error', end);
      opened.on('close', end);
      return opened;
    };
    outer.on('message', (data: Buffer) => {
      try {
        const entry = inner === undefined ? this.find(data.toString('latin1', 0, ID_LENGTH)) : undefined;
        if (inner === undefined) {
          if (entry === undefined || entry.live) { outer.close(4401, 'session_unknown'); return; }
          ({ session } = entry);
        }
        const { n, content } = session.open('live', decodeFrame(data.subarray(ID_LENGTH)));
        if (n !== ++received) throw new E2eError('A message is missing');
        if (entry === undefined) inner?.send(content.toString('utf8'));
        else inner = begin(entry, content);
      } catch {
        end();
      }
    });
    outer.on('error', end);
    outer.on('close', () => {
      clearTimeout(limit);
      release();
      inner?.terminate();
    });
  }

  private dispatch({ method, path, headers, body }: InnerRequest): Promise<InnerAnswer> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ method, path, headers: { ...headers, host: 'localhost', connection: 'close', 'content-length': body?.length ?? 0 }, createConnection: (): never => this.connectInside() }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const kept = ['content-type', 'set-cookie'].flatMap((name) => (response.headers[name] === undefined ? [] : [[name, response.headers[name]]]));
          resolve({ status: Number(response.statusCode), headers: Object.fromEntries(kept) as InnerAnswer['headers'], body: Buffer.concat(chunks) });
        });
      });
      request.on('error', reject);
      request.end(body);
    });
  }
}

const withToken = (headers: Record<string, string>, { token }: Entry): Record<string, string> => (token === undefined ? headers : { ...headers, 'x-api-key': token });

function jsonAnswer(status: number, body: unknown): InnerAnswer {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body), 'utf8') };
}

const NOTHING = Buffer.alloc(0);

const failure = (status: number, error: string): InnerAnswer => jsonAnswer(status, { error });
