import fs from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { makeExecutableSchema } from '@graphql-tools/schema';
import type { IResolvers } from '@graphql-tools/utils';
import express, { type Request, type Response } from 'express';
import { useServer } from 'graphql-ws/lib/use/ws';
import { WebSocketServer } from 'ws';
import { hasValidCredential, isPerson } from '../../src/api/middleware/auth.js';
import { jsonBodies } from '../../src/api/middleware/json-bodies.js';
import { createAdminRoutes } from '../../src/api/routes/admin.js';
import { createAgentRoutes } from '../../src/api/routes/agents.js';
import { createBatchRoutes } from '../../src/api/routes/batch.js';
import { createE2eRoutes } from '../../src/api/routes/e2e.js';
import { createProjectRoutes } from '../../src/api/routes/projects.js';
import { LIMITS, TransportEndpoint } from '../../src/api/transport.js';
import { AgentboardDB } from '../../src/db/database.js';
import { createResolvers } from '../../src/graphql/resolvers.js';
import { typeDefs } from '../../src/graphql/schema.js';
import { fingerprint, generateKeyPair, keyId, type KeyPair } from '../../src/e2e/keys.js';
import { BODY_TYPE, decodeBody, encodeBody } from '../../src/e2e/wire.js';
import { BoardService } from '../../src/services/board.service.js';
import { Api } from '../src/api.js';
import { Invitation, pairAgent } from '../src/pairing.js';
import { textOf, Workspace, type Project } from '../src/project.js';
import { Store, type Identity } from '../src/store.js';
import { format } from '../src/message.js';
import type { Dialog } from '../src/take-over.js';
import type { Door } from '../src/ui.js';

export const ADMIN_KEY = 'a'.repeat(40);

/** The newest code the terminal has shown. */
export const codeOf = (announced: readonly string[]): string => (/\d{3} \d{3}/.exec(announced.at(-1) ?? '') as RegExpExecArray)[0];

/** Titles on the board, in the order of the tickets. */
export const titles = ({ state }: Project): string[] => [...state.tickets.values()].map((ticket) => textOf(ticket.texts['title']));

/** Lets the owner in without asking. Unlocking itself has its own tests. */
export const openDoor = (owner: Workspace): Door =>
  ({ unlock: () => Promise.resolve(owner.identity), workspaceOf: () => owner, lock: () => undefined }) as unknown as Door;

/** Says yes to everything except questions that match `no`, and keeps what was shown. Hermes keeps contested groups. */
export const answering = (shown: string[], no?: RegExp): Dialog => {
  const ask = (question: Parameters<typeof format>[0]): boolean => { shown.push(format(question)); return no?.test(format(question)) !== true; };
  return {
    say: (...messages): void => { shown.push(messages.map(format).join('\n')); },
    confirm: (question): Promise<boolean> => Promise.resolve(ask(question)),
    choose: (question, options): Promise<string> => { ask(question); return Promise.resolve(options.find(({ name }) => name === 'Hermes')?.id ?? ''); },
    chooseMembers: (question, agents): Promise<string[]> => Promise.resolve(ask(question) ? agents.map(({ id }) => id) : []),
    progress: (): void => undefined,
  };
};

/** The real encrypted part of the server, in the hands of whoever sets `tamper`. */
export class TestServer {
  readonly directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-client-'));
  db = new AgentboardDB(':memory:');
  service = new BoardService(this.db);
  private routes: Record<string, express.Router> = {};
  /** Changes an answer, or returns `null` to cut the connection after the work is done. */
  tamper: ((req: Request, answer: any) => unknown) | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  requests: string[] = [];
  /** Can be lowered, as if others had used them up. */
  readonly limits = { ...LIMITS };
  /** What arrived from outside, and what of it was readable on the way. */
  outer: string[] = [];
  readable: string[] = [];
  private connection: Socket | undefined;
  /** As after a restart. */
  forgetConnections: () => void;
  private readonly http;
  private readonly sockets;

  constructor() {
    this.service.applyEnvironmentKeys({ admin: ADMIN_KEY });
    const app = express();
    this.http = createServer(app);
    const transport = new TransportEndpoint(this.http, this.service.e2e.serverKeys(), {
      isKnown: (headers): boolean => hasValidCredential(this.service, headers),
      signIn: (session, input): { version: number; token: string } => this.service.devices.signIn(session, input),
      credentials: (): string[] => this.service.credentialHashes(),
    }, Date.now, this.limits);
    this.forgetConnections = (): void => { (transport as unknown as { sessions: Map<string, unknown> }).sessions.clear(); };
    app.use('/e', (req, _res, next) => {
      this.outer.push(`${req.method} ${req.originalUrl}`);
      this.connection = req.socket;
      next();
    }, transport.routes());
    // A restore replaces the service
    app.use((req, res, next) => { jsonBodies(this.service, transport.strangers)(req, res, next); });
    app.post('/api/auth/login', (req, res) => {
      const token = this.service.signIn((req.body as { key?: unknown }).key);
      if (token === undefined) { res.status(401).json({}); return; }
      res.setHeader('Set-Cookie', `agentboard_session=${token}; HttpOnly`).json({ ok: true });
    });
    app.use((req: Request, res: Response, next) => {
      if (!transport.isInner(req)) this.readable.push(`${req.method} ${req.path}`);
      this.requests.push(`${req.method} ${req.path}`);
      const json = res.json.bind(res);
      res.json = (answer: unknown): Response => {
        const changed = this.tamper === undefined ? answer : this.tamper(req, structuredClone(answer));
        if (changed !== null) return json(changed);
        this.connection?.destroy();
        return json(answer);
      };
      const send = res.send.bind(res);
      res.send = (answer: unknown): Response => {
        if (!Buffer.isBuffer(answer) || this.tamper === undefined || !String(res.getHeader('Content-Type')).startsWith(BODY_TYPE)) return send(answer);
        const changed = this.tamper(req, decodeBody(answer));
        if (changed === null) this.connection?.destroy();
        return send(changed === null ? answer : encodeBody(changed));
      };
      next();
    });
    this.mount();
    for (const route of Object.keys(this.routes)) app.use(route, (req, res, next) => { (this.routes[route] as express.Router)(req, res, next); });
    this.sockets = new WebSocketServer({ noServer: true, path: '/graphql' });
    transport.attach(this.sockets);
    useServer({
      schema: makeExecutableSchema({ typeDefs, resolvers: createResolvers(this.db) as IResolvers }),
      context: (ctx) => ({ isPerson: (): boolean => isPerson(this.service, (ctx.extra as { request: IncomingMessage }).request.headers), canReadEncrypted: (id: string): boolean => {
        const key = (ctx.extra as { request: IncomingMessage }).request.headers['x-api-key'];
        return this.service.e2e.canRead(id, key === undefined ? 'person' : { agentId: this.service.getAgentByApiKey(String(key))?.id ?? '' });
      } }),
    }, this.sockets as unknown as Parameters<typeof useServer>[1]);
  }

  private mount(): void {
    this.routes = {
      '/api/admin': createAdminRoutes(this.service), '/api/e2e': createE2eRoutes(this.service), '/api/batch': createBatchRoutes(this.service), '/api/agents': createAgentRoutes(this.service), '/api/projects': createProjectRoutes(this.service),
    };
  }

  /** A copy of the database file, as a backup has it. */
  backup(): Buffer { return (this.db as unknown as { db: { serialize: () => Buffer } }).db.serialize(); }

  /** Puts the copy in place and does what the operator does. Returns the owner, signed in again. */
  async restore(backup: Buffer, owner: Workspace): Promise<Workspace> {
    this.replaceAndRun(backup);
    const { identity, store } = owner;
    await new Api(this.address, identity.serverKey).call('PUT', '/owner', { keys: identity.owner }, { 'X-Admin-Key': ADMIN_KEY });
    const signedIn = { ...identity, credential: this.service.signIn(ADMIN_KEY) as string };
    store.saveIdentity(signedIn);
    return new Workspace(signedIn, store);
  }

  /** Until the owner has unlocked, nobody has confirmed his keys. */
  replaceAndRun(backup: Buffer): void {
    this.replace(backup);
    this.service.beginAfterRestore({ admin: ADMIN_KEY });
  }

  /** Another database without the command, or as an attacker does it. */
  replace(backup: Buffer): void {
    const file = path.join(this.directory, `${String(Date.now())}-${String(Math.random())}.db`);
    fs.writeFileSync(file, backup);
    this.db.close();
    this.db = new AgentboardDB(file);
    this.service = new BoardService(this.db);
    this.mount();
    this.forgetConnections();
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => { this.http.listen(0, '127.0.0.1', resolve); });
    return this;
  }

  get address(): string { return `http://127.0.0.1:${String((this.http.address() as AddressInfo).port)}`; }

  get fingerprint(): string { return fingerprint(this.service.e2e.serverKeys().publicKeys); }

  /** Where a client keeps the signed entries of a project. */
  chainFile(name: string, projectId: string): string { return path.join(this.directory, name, 'projects', `${projectId}.chain`); }

  store(name: string): Store { return new Store(path.join(this.directory, name)); }

  /** Ends the outer connection of the request that is being worked on. */
  cut(): void { this.connection?.destroy(); }

  disconnect(): void { for (const client of this.sockets.clients) client.terminate(); }

  async stop(): Promise<void> {
    this.disconnect();
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
    this.db.close();
    fs.rmSync(this.directory, { recursive: true, force: true });
  }

  async owner(): Promise<Workspace> {
    const store = this.store('owner');
    return new Workspace(store.identity() ?? await this.unlockedOwner(store), store);
  }

  foreignKeys(): KeyPair { return generateKeyPair(); }

  /** As after unlocking. The way there has its own tests. */
  private async unlockedOwner(store: Store): Promise<Identity> {
    const keys = generateKeyPair();
    const api = new Api(this.address, keyId(this.service.e2e.serverKeys().publicKeys));
    await api.call('PUT', '/owner', { keys: keys.publicKeys }, { 'X-Admin-Key': ADMIN_KEY });
    const identity: Identity = {
      role: 'owner', server: this.address, serverKey: await api.serverKey(), owner: keys.publicKeys, keys, agentId: null, name: 'Owner', credential: this.service.signIn(ADMIN_KEY) as string,
    };
    store.saveIdentity(identity);
    return identity;
  }

  /** A complete pairing. Both sides have to show the same number. */
  async agent(owner: Workspace, name: string, projectIds: string[], id?: string): Promise<Workspace> {
    const invitation = new Invitation(owner, { name, ...(id === undefined ? {} : { id }) }, projectIds);
    await invitation.start();
    const shown: string[] = [];
    const store = this.store(name);
    const paired = pairAgent(store, invitation.code, (text) => { shown.push(text); }, 10);
    paired.catch(() => undefined);
    let request = null;
    while (request === null || shown.length === 0) {
      request = await invitation.check();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (shown[0]?.replace(/\D/g, '') !== request.number) throw new Error(`Different numbers: ${String(shown[0])}, ${request.number}`);
    await invitation.approve();
    return new Workspace(await paired, store);
  }
}
