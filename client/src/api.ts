import { BODY_TYPE, decodeBody, encodeBody, type StoredEntry } from '../../src/e2e/wire.js';
import { signInWith } from './access.js';
import { Connection, ServerError, type Answer, type SignIn } from './connection.js';
import { Live } from './live.js';
import type { Identity, Store } from './store.js';

export { ServerError, serverAddress } from './connection.js';

const hasBytes = (value: unknown): boolean => value instanceof Uint8Array || (typeof value === 'object' && value !== null && Object.values(value).some(hasBytes));

/** Talks to the encrypted part of the server only, and only through `/e`. */
export class Api {
  private readonly connection: Connection;
  private readonly live: Live;

  /** Agents sign in with their key pair, the owner sends the session of a signed-in person. `credential` keeps the way open when strangers flood the server. */
  constructor(server: string, serverKey: string, private readonly credentials: Record<string, string> = {}, credential?: string, signIn?: SignIn) {
    this.connection = new Connection(server, serverKey, signIn, credential);
    this.live = new Live(this.connection, credentials);
  }

  static of(identity: Identity, store: Store): Api {
    const { server, serverKey, role, credential } = identity;
    return role === 'agent' ? new Api(server, serverKey, {}, credential, signInWith(store, identity)) : new Api(server, serverKey, { Cookie: `agentboard_session=${credential}` }, credential);
  }

  get server(): string { return this.connection.server; }

  serverKey(): Promise<string> { return this.connection.serverKey(); }

  send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const isBytes = hasBytes(body);
    return this.connection.send({
      method, path, headers: { 'Content-Type': isBytes ? BODY_TYPE : 'application/json', ...this.credentials, ...headers },
      ...(body === undefined ? {} : { body: isBytes ? encodeBody(body) : JSON.stringify(body) }),
    });
  }

  /** Blocks are sent and returned as `Buffer`, see `src/e2e/wire.ts`. */
  call<T>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    return this.request(method, `/api/e2e${route}`, body, headers);
  }

  /** The same for any path, for projects without encryption. */
  async request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const received = await this.send(method, path, body, headers);
    const { status } = received;
    if (status === 200 && received.headers['content-type'] === BODY_TYPE) return decodeBody(received.bytes) as T;
    let answer: { error?: string; code?: string } = {};
    try { answer = JSON.parse(received.body) as typeof answer; } catch { /* No JSON: the status says enough */ }
    if (status < 200 || status > 299) throw new ServerError(status, answer.error ?? `no reason, status ${String(status)}`, answer.code);
    return answer as T;
  }

  /** Follows new entries. They arrive encrypted; the caller checks and opens them. Undefined for large ones: there is something new to fetch. */
  follow(projectId: string, onEntry: (entry: StoredEntry | undefined) => void, onConnected: () => void): () => void {
    return this.live.follow(projectId, onEntry, onConnected);
  }

  /** Follows a subscription of the server, for projects without encryption. */
  subscribe(query: string, variables: Readonly<Record<string, unknown>>, onData: (data: unknown) => void, onConnected: () => void): () => void {
    return this.live.subscribeTo(query, variables, onData, onConnected);
  }
}
