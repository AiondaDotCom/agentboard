import WebSocket from 'ws';
import type { Session } from '../../src/e2e/transport.js';
import type { Connection } from './connection.js';
import type { LocalEntry } from './store.js';

interface Subscription {
  readonly query: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly onData: (data: unknown) => void;
  readonly onConnected: () => void;
  /** The answer to this ping proves that the subscription is in place. */
  waiting: number | null;
}

interface Message { readonly type: string; readonly id?: string; readonly payload?: { ping?: number; data?: unknown } }

const QUERY = 'subscription($id: ID!) { encryptedEntryAdded(projectId: $id) { entry contents } }';

/** Times in milliseconds. */
export interface Pace { readonly heartbeat: number; readonly retry: number; readonly longest: number }
const PACE: Pace = { heartbeat: 30_000, retry: 2000, longest: 60_000 };

/**
 * One encrypted WebSocket for all projects. The messages are numbered, and a ping
 * goes through the same encryption: whoever drops one in between is noticed.
 */
export class Live {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private send: ((message: unknown) => void) | undefined;
  private socket: WebSocket | undefined;
  private running = false;
  private failures = 0;
  private lastId = 0;
  private lastPing = 0;
  /** Counts the starts, so that a connection from before a stop is recognised. */
  private start = 0;

  constructor(private readonly connection: Connection, private readonly headers: Record<string, string>, private readonly pace = PACE) {}

  /** Calls `onConnected` whenever something may have been missed. */
  follow(projectId: string, onEntry: (entry: LocalEntry) => void, onConnected: () => void): () => void {
    return this.subscribeTo(QUERY, { id: projectId }, (data) => {
      const { entry, contents } = (data as { encryptedEntryAdded: { entry: string; contents: string } }).encryptedEntryAdded;
      onEntry({ entry: JSON.parse(entry) as LocalEntry['entry'], contents: JSON.parse(contents) as LocalEntry['contents'] });
    }, onConnected);
  }

  /** The same for any subscription of the server. */
  subscribeTo(query: string, variables: Subscription['variables'], onData: Subscription['onData'], onConnected: () => void): () => void {
    const id = String(++this.lastId);
    this.subscriptions.set(id, { query, variables, onData, onConnected, waiting: null });
    if (this.running) this.subscribe([id]);
    else {
      this.running = true;
      this.failures = 0;
      this.connect(++this.start);
    }
    return () => {
      if (!this.subscriptions.delete(id)) return;
      this.send?.({ id, type: 'complete' });
      if (this.subscriptions.size === 0) this.stop();
    };
  }

  private stop(): void {
    this.running = false;
    this.start++;
    this.send = undefined;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.socket?.terminate();
  }

  private later(milliseconds: number, action: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      action();
    }, milliseconds);
    this.timers.add(timer);
  }

  private subscribe(ids: Iterable<string>): void {
    if (this.send === undefined) return;
    const ping = ++this.lastPing;
    for (const id of ids) {
      const subscription = this.subscriptions.get(id);
      if (subscription === undefined) continue;
      subscription.waiting = ping;
      this.send({ id, type: 'subscribe', payload: { query: subscription.query, variables: subscription.variables } });
    }
    this.send({ type: 'ping', payload: { ping } });
  }

  private connect(start: number): void {
    this.connection.open().then((session) => { if (start === this.start) this.listen(session, start); }, () => { this.retry(start); });
  }

  /** Where WebSockets are blocked, each further attempt asks for news instead. */
  private retry(start: number): void {
    if (start !== this.start) return;
    this.send = undefined;
    if (++this.failures > 1) for (const { onConnected } of this.subscriptions.values()) onConnected();
    this.later(Math.min(this.pace.retry * 2 ** (this.failures - 1), this.pace.longest), () => { this.connect(start); });
  }

  private listen(session: Session, start: number): void {
    const socket = new WebSocket(`${this.connection.server.replace(/^http/, 'ws')}/e`);
    this.socket = socket;
    let received = 0;
    let alive = true;
    const send = (message: unknown): void => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ session: session.id, frame: session.seal('live', Buffer.from(JSON.stringify(message), 'utf8')) }));
    };
    const heartbeat = setInterval(() => {
      if (!alive) { socket.terminate(); return; }
      alive = false;
      send({ type: 'ping' });
    }, this.pace.heartbeat);
    socket.on('open', () => { send({ headers: this.headers }); });
    socket.on('message', (data: Buffer) => {
      try {
        const { n, content } = session.open('live', (JSON.parse(data.toString('utf8')) as { frame: unknown }).frame);
        if (n !== ++received) throw new Error('A message is missing');
        alive = true;
        if (start !== this.start) return;
        this.receive(JSON.parse(content.toString('utf8')) as Message, send);
      } catch {
        // Something in between changed or dropped a message. Start again and load what is new
        socket.terminate();
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearInterval(heartbeat);
      this.retry(start);
    });
  }

  private receive({ type, id = '', payload }: Message, send: (message: unknown) => void): void {
    const subscription = this.subscriptions.get(id);
    if (type === 'open') send({ type: 'connection_init' });
    if (type === 'ping') send({ type: 'pong' });
    if (type === 'connection_ack') {
      this.send = send;
      this.subscribe(this.subscriptions.keys());
    }
    if (type === 'pong') {
      for (const waiting of this.subscriptions.values()) {
        if (waiting.waiting === null || waiting.waiting !== payload?.ping) continue;
        // Only now: whoever cuts every connection right after its start must not count as success
        this.failures = 0;
        waiting.waiting = null;
        waiting.onConnected();
      }
    }
    if (type === 'next' && payload?.data !== undefined && payload.data !== null) subscription?.onData(payload.data);
    // Refused or ended for this project only. The others go on
    if ((type === 'error' || type === 'complete') && subscription !== undefined) this.later(this.pace.heartbeat, () => { if (this.send === send) this.subscribe([id]); });
  }
}
