import { isIP } from 'node:net';
import { keyId, parsePublicKeys } from '../../src/e2e/keys.js';
import { E2eError } from '../../src/e2e/encoding.js';
import { fitsInMessage, inParts, Joined, parsePart, type Part } from '../../src/e2e/parts.js';
import { decodeFrame, encodeFrame, LARGEST_FIRST_MESSAGE, LARGEST_MESSAGE, OutdatedError, startHandshake, type HelloAnswer, type Session } from '../../src/e2e/transport.js';
import { decodeBody, encodeBody } from '../../src/e2e/wire.js';

/** An answer of the server that is not a success. */
export class ServerError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'ServerError';
  }
}

/** For the person. `fetch` only says that it failed if there was no answer at all. */
export function reasonOf(error: unknown): string {
  const { message } = error as Error;
  return error instanceof TypeError && message === 'fetch failed' ? 'The server cannot be reached. Check your connection and try again' : message;
}

/**
 * Something on the way, not the server. Its text is never shown: an agent would read
 * it as the answer of a tool. What was sent may have been executed all the same.
 */
export class ConnectionError extends Error {
  constructor(status: number) {
    super(`No encrypted connection to the server (status ${String(status)}). Something in between may be blocking it, or the server is busy`);
    this.name = 'ConnectionError';
  }
}

/** The server has carried out the request, but not all of its answer has arrived. */
export class IncompleteAnswerError extends Error {
  constructor() {
    super('The answer of the server did not arrive completely');
    this.name = 'IncompleteAnswerError';
  }
}

export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, unknown>>;
  /** As text. */
  readonly body: string;
  readonly bytes: Buffer;
}

export interface InnerRequest { readonly method: string; readonly path: string; readonly headers: Record<string, string>; readonly body?: string | Buffer }

/** Runs right after the handshake. Nothing else is sent before it is done. */
export type SignIn = (session: Session, send: (request: InnerRequest) => Promise<Answer>) => Promise<void>;

/** As it arrives. `body` can be only a part. */
interface Received { readonly status: number; readonly headers: Readonly<Record<string, unknown>>; readonly body: Buffer; readonly part?: Part }
/** Large answers with bytes are never read as text. */
const answerOf = ({ status, headers }: Received, bytes: Buffer): Answer => ({ status, headers, bytes, get body(): string { return bytes.toString('utf8'); } });
/** The server has one part of a request and waits for the next. */
const CONTINUE = 202;
/** The server has accepted the credentials. */
const RECOGNISED = 204;
/** More than any answer needs. The server must not fill the memory of this computer. */
const MOST_PARTS = 24;

/** Says before any signature that one side is too old. */
const UPGRADE = 426;

const TIMEOUT = 30_000;
/** Bytes per millisecond a slow connection still manages. Screenshots make messages of several megabytes. */
const SLOWEST = 100;
const FINGERPRINT = /^[0-9a-f]{40}$/;
const KEY_ID = /^[0-9a-f]{64}$/;

/** Empty if it is something else, for example the page of a proxy. */
function jsonOf(body: Buffer): Record<string, unknown> {
  try {
    return (JSON.parse(body.toString('utf8')) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const isLoopback = (host: string): boolean => host === 'localhost' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));

/** Normalises the address. Plain http is for this computer only. */
export function serverAddress(input: string): string {
  if (!URL.canParse(input)) throw new Error('This is not a valid server address');
  const url = new URL(input);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) throw new Error('The server must be reached over https, or run on this computer');
  return url.origin;
}

/** Only the complete one: whoever is allowed to leave out a part can be fooled with a similar one. */
export function parseFingerprint(input: string): string {
  const fingerprint = input.replace(/\s/g, '').toLowerCase();
  if (!FINGERPRINT.test(fingerprint)) throw new Error('The fingerprint of the server has 40 characters. Run "npm run keys -- fingerprint" on the server');
  return fingerprint;
}

/**
 * Requests through `/e`, readable only for the server with the expected key. If
 * that fails there is an error, never an attempt over another way.
 */
export class Connection {
  readonly server: string;
  private session: Promise<Session> | undefined;
  /** The server knows who is there, and takes large messages. */
  private readonly recognised = new WeakSet<Session>();

  /** `expected` is a fingerprint a person entered, or the full key id from then on. `credential` never leaves this computer, see `startHandshake`. */
  constructor(server: string, private expected: string, private readonly signIn?: SignIn, private readonly credential?: string) {
    this.server = serverAddress(server);
    if (!FINGERPRINT.test(expected) && !KEY_ID.test(expected)) throw new Error('This computer does not know the key of the server. Set it up again');
  }

  /** The full key id, once the server has shown it. */
  async serverKey(): Promise<string> {
    await this.current();
    return this.expected;
  }

  /** A new connection of its own, for example for live messages. */
  async open(): Promise<Session> {
    const { hello, finish } = startHandshake(this.credential);
    const { status, body } = await this.post('/e/handshake', 'application/json', Buffer.from(JSON.stringify(hello), 'utf8'));
    const answer = jsonOf(body);
    if (status === UPGRADE) throw new OutdatedError(answer['code'] === 'client_outdated' ? 'client_outdated' : 'server_outdated');
    if (status !== 200) throw new ConnectionError(status);
    const shown = keyId(parsePublicKeys((answer as unknown as HelloAnswer).server));
    const expected = shown.startsWith(this.expected) ? shown : this.expected;
    const session = finish(answer, expected);
    this.expected = expected;
    await this.signIn?.(session, async (request) => {
      const result = await this.exchange(session, request);
      if (typeof result === 'number') throw new ConnectionError(result);
      return result;
    });
    return session;
  }

  /** Reading is repeated once if the line broke, as after a pause of the computer. Changes are not: that is up to whoever has their operation id. */
  async send(request: InnerRequest): Promise<Answer> {
    try {
      return await this.sendOnce(request);
    } catch (error) {
      // What `fetch` throws without any answer. A timeout is something else
      if (request.method !== 'GET' || !(error instanceof TypeError || error instanceof IncompleteAnswerError)) throw error;
      return this.sendOnce(request);
    }
  }

  private async sendOnce(request: InnerRequest): Promise<Answer> {
    const first = await this.exchange(await this.current(), request);
    // Blocked or removed: signing in again tells why. Nothing was executed
    const isLockedOut = typeof first !== 'number' && this.signIn !== undefined && first.status === 403 && first.body.includes('"Invalid API key"');
    if (typeof first !== 'number' && !isLockedOut) return first;
    if (typeof first === 'number' && first !== 401) throw new ConnectionError(first);
    // The server was restarted or an hour has passed. If that is a lie of a proxy, the operation id keeps it from counting twice
    this.session = undefined;
    const second = await this.exchange(await this.current(), request);
    if (typeof second === 'number') throw new ConnectionError(second);
    return second;
  }

  /** The answer of the server, or only the status if it did not come from the server. */
  private async exchange(session: Session, request: InnerRequest): Promise<Answer | number> {
    const body = Buffer.from(request.body ?? '');
    const whole = encodeBody({ ...request, body });
    if (whole.length > LARGEST_FIRST_MESSAGE && !this.recognised.has(session)) {
      const answer = await this.message(session, encodeBody({ credentials: request.headers }));
      if (typeof answer === 'number') return answer;
      if (answer.status !== RECOGNISED) return answerOf(answer, answer.body);
      this.recognised.add(session);
    }
    if (fitsInMessage(whole)) return this.whole(session, await this.message(session, whole));
    let answer: Received | number = 0;
    for (const { part, body: piece } of inParts(body)) {
      answer = await this.message(session, encodeBody({ ...request, part, body: piece }));
      if (typeof answer === 'number' || answer.status !== CONTINUE) break;
    }
    return this.whole(session, answer);
  }

  /** Fetches the other parts of an answer that did not fit into one message. */
  private async whole(session: Session, first: Received | number): Promise<Answer | number> {
    if (typeof first === 'number') return first;
    if (first.part === undefined) return answerOf(first, first.body);
    try {
      const { id, count } = parsePart(first.part, MOST_PARTS);
      const joined = new Joined(id, count);
      let body = joined.add(first.part, first.body);
      for (let index = 1; body === undefined; index++) {
        const next = await this.message(session, encodeBody({ rest: { id, index } }));
        if (typeof next === 'number' || next.part === undefined) throw new IncompleteAnswerError();
        body = joined.add(next.part, next.body);
      }
      return answerOf(first, body);
    } catch (error) {
      if (error instanceof E2eError) throw new IncompleteAnswerError();
      throw error;
    }
  }

  private async message(session: Session, content: Buffer): Promise<Received | number> {
    const frame = session.seal('request', content);
    const { status, body } = await this.post('/e', 'application/octet-stream', encodeFrame(frame), { 'Agentboard-Session': session.id });
    return status === 200 ? decodeBody(session.open('request', decodeFrame(body), frame.n).content) as Received : status;
  }

  private async current(): Promise<Session> {
    this.session ??= this.open();
    const opening = this.session;
    try {
      return await opening;
    } catch (error) {
      if (this.session === opening) this.session = undefined;
      throw error;
    }
  }

  private async post(path: string, type: string, content: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; body: Buffer }> {
    // Extended once it is known how much is coming back
    const patience = new AbortController();
    const wait = (length: number): NodeJS.Timeout => setTimeout(() => { patience.abort(new DOMException('The server did not answer in time', 'TimeoutError')); }, TIMEOUT + Math.ceil(length / SLOWEST));
    let timer = wait(content.length);
    try {
      const response = await fetch(this.server + path, { method: 'POST', redirect: 'error', signal: patience.signal, headers: { 'Content-Type': type, ...headers }, body: content as Buffer<ArrayBuffer> });
      clearTimeout(timer);
      timer = wait(Number(response.headers.get('content-length') ?? LARGEST_MESSAGE));
      return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
    } finally {
      clearTimeout(timer);
    }
  }
}
