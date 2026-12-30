import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { makeExecutableSchema } from '@graphql-tools/schema';
import type { IResolvers } from '@graphql-tools/utils';
import express, { type Request, type Response } from 'express';
import { graphql } from 'graphql';
import { useServer } from 'graphql-ws/lib/use/ws';
import { WebSocketServer } from 'ws';
import type { AgentboardDB } from '../../src/db/database.js';
import { BoardRuleError } from '../../src/e2e/board.js';
import type { ChainHead, Entry } from '../../src/e2e/entry.js';
import { E2eError } from '../../src/e2e/encoding.js';
import { EVENTS, pubsub } from '../../src/graphql/pubsub.js';
import { createResolvers, type GraphqlContext } from '../../src/graphql/resolvers.js';
import { typeDefs } from '../../src/graphql/schema.js';
import { DEFAULT_COLUMNS, type AgentPublic, type BoardEvent, type Comment, type Ticket } from '../../src/types.js';
import { ValidationError } from '../../src/services/errors.js';
import { AgentProjects } from './agent-projects.js';
import { ServerError } from './api.js';
import { reasonOf } from './connection.js';
import { attachmentRoutes } from './attachment-routes.js';
import { ignoreClosedBrowser } from './broken-connection.js';
import { attachmentTitles } from './attachment-view.js';
import { OwnerChangedError } from '../../src/e2e/owner-change.js';
import { MessageError } from './message.js';
import { removeAgent } from './owner-projects.js';
import { OWNER_ROUTES, ownerKeyRoutes, type KeyDoor } from './owner-routes.js';
import { OnlyThereError, purgeProject } from './only-there.js';
import { forgottenAgents } from './restore.js';
import { RESTORE_ROUTES, restoreRoutes } from './restore-routes.js';
import { freshToken } from './board-token.js';
import type { OwnerDoor } from './owner.js';
import { START } from './package.js';
import { Invitation } from './pairing.js';
import { Previews } from './previews.js';
import { TamperError, type Project, type Workspace } from './project.js';
import type { Identity } from './store.js';
import { activityViews, agentOf, changeOf, commentViews, deletedTicketViews, projectView, refusedViews, revisionViews, ticketView, ticketViews } from './view.js';
import { checkProject, ConflictError, withProjectVersion, withVersion } from './expected.js';
import { createOnce } from './repeated.js';
import { takeOverRoutes, TakeOverRuns } from './take-over-runs.js';
import { PlainOperations } from './plain-operations.js';
import { ticketRoutes } from './ticket-routes.js';

const CLOSED = 'Open the address that "agentboard-client ui" shows';
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "connect-src 'self'", "frame-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

/** Events about drafts and process diagrams. The frontend reloads those sections because of these words. */
const ATTACHMENT = /^(HTML draft|User approved HTML draft|Process diagram)/;

export interface UiFiles {
  /** The frontend of the server, unchanged. */
  readonly board: string;
  /** Additions for the local client. */
  readonly local: string;
  /** Libraries of the frontend. */
  readonly marked: string;
  readonly dompurify: string;
}

class LockedError extends Error {}

/** What the board needs to let the owner in. */
export interface Door extends Pick<OwnerDoor, 'state' | 'protect' | 'unlock' | 'confirm' | 'lock' | 'recoveryFile' | 'requestChange' | 'beginChange'>, KeyDoor {
  workspaceOf(identity: Identity): Workspace;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
}

/**
 * The board on the computer of the owner. The browser gets decrypted data from
 * here only, never from the server. Everything is limited to this computer and
 * to whoever has the address with the token.
 */
export class LocalUi {
  private readonly events: BoardEvent[] = [];
  private readonly followed = new Set<string>();
  private readonly stops: (() => void)[] = [];
  private readonly previews = new Previews();
  private readonly invitations = new Map<string, Invitation>();
  private readonly takeOvers = new TakeOverRuns((error) => { this.report(error); }, () => this.refresh());
  private readonly server: Server;
  private readonly sockets: WebSocketServer;
  /** Browsers may try either address for "localhost". Nobody else may answer there. */
  private readonly second = createServer();
  private opened: Workspace | undefined;
  private readonly waiting: ((workspace: Workspace) => void)[] = [];
  private known: Project[] = [];
  private problem: string | null = null;

  constructor(private readonly door: Door, private readonly files: UiFiles, private readonly token = freshToken()) {
    const schema = makeExecutableSchema({ typeDefs, resolvers: createResolvers(this.data(), (ticket) => this.commentsOf(ticket)) as IResolvers });
    this.server = createServer(this.routes(schema));
    this.sockets = new WebSocketServer({ server: this.server, path: '/graphql', verifyClient: ({ req }: { req: IncomingMessage }): boolean => this.isAllowed(req) });
    this.second.on('request', (req, res) => { this.server.emit('request', req, res); });
    this.second.on('upgrade', (req, socket, head) => { this.server.emit('upgrade', req, socket, head); });
    this.sockets.on('connection', ignoreClosedBrowser);
    // Only the owner gets this far
    useServer({ schema, context: (): GraphqlContext => ({ isPerson: () => true }) }, this.sockets as unknown as Parameters<typeof useServer>[1]);
  }

  /** Returns the address to open. It contains the token, so it is only for the person at this computer. */
  async start(port = 0): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      await listen(this.server, port, '127.0.0.1');
      try {
        await listen(this.second, this.port, '::1');
        break;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') break; // No IPv6 here
        await new Promise((resolve) => this.server.close(resolve));
        if (port !== 0 || attempt === 5) throw error;
      }
    }
    // Passkeys need a name, they do not work with an IP address
    return `http://localhost:${String(this.port)}/#token=${this.token}`;
  }

  /** For commands that need the keys: resolves as soon as the owner has unlocked in the browser. */
  unlocked(): Promise<Workspace> {
    return new Promise((resolve) => { this.waiting.push(resolve); });
  }

  async stop(): Promise<void> {
    this.close();
    for (const server of [this.server, this.second].filter(({ listening }) => listening)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  private get workspace(): Workspace {
    if (this.opened === undefined) throw new LockedError('Locked. Unlock Agentboard first');
    return this.opened;
  }

  /** After unlocking: loads and checks everything, then follows the server. */
  private async open(identity: Identity): Promise<void> {
    this.close();
    const workspace = this.door.workspaceOf(identity);
    this.opened = workspace;
    // Offline, the local copies are shown, and the timer tries again
    await this.refresh().then(() => (this.opened === workspace ? workspace.join(this.known) : undefined)).catch(this.report);
    if (this.opened !== workspace) throw new LockedError('It was locked in the meantime. Unlock again');
    const past = this.known.flatMap((project) => project.entries.flatMap((entry) => this.boardEvents(project, entry)));
    past.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    for (const event of past) this.addEvent(event);
    const timer = setInterval(() => { this.refresh().catch(this.report); }, 60_000);
    this.stops.push(() => { clearInterval(timer); });
    for (const resolve of this.waiting.splice(0)) resolve(workspace);
  }

  /** Forgets keys and content and ends what the browser still follows. */
  private close(): void {
    for (const stop of this.stops.splice(0)) stop();
    for (const client of this.sockets.clients) client.terminate();
    this.opened = undefined;
    this.known = [];
    this.problem = null;
    this.events.length = 0;
    this.followed.clear();
    this.invitations.clear();
    this.takeOvers.stop();
    this.previews.clear();
  }

  private get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  private readonly report = (error: unknown): void => {
    // Being offline passes by itself, a wrong answer does not
    if (error instanceof TamperError || error instanceof OwnerChangedError) this.problem = error.message;
    console.error((error as Error).message);
  };

  /** The right address: another website cannot reach this one under a name of its own. */
  private isOwnAddress({ headers }: IncomingMessage): boolean {
    const { host = '', origin } = headers;
    return [`127.0.0.1:${String(this.port)}`, `localhost:${String(this.port)}`].includes(host) && (origin === undefined || origin === `http://${host}`);
  }

  /** Address and token. A WebSocket names the token as a protocol, everything else in a header. */
  private isAllowed(req: IncomingMessage): boolean {
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((name) => name.trim());
    const token = req.headers['x-agentboard-token'] ?? protocols.find((name) => name.startsWith('token.'))?.slice(6) ?? '';
    return this.isOwnAddress(req) && typeof token === 'string' && this.isToken(token);
  }

  private isToken(value: string): boolean {
    const [given, expected] = [Buffer.from(value), Buffer.from(this.token)];
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  // ---- Data and events ----

  private get projects(): Project[] {
    return this.known.filter((project) => project.state.deleted === null);
  }

  private async refresh(): Promise<void> {
    const workspace = this.workspace;
    const known = await workspace.refresh();
    // Locked in the meantime
    if (this.opened !== workspace) return;
    this.known = known;
    for (const project of this.known) this.follow(project);
    for (const problem of this.workspace.problems.values()) this.report(problem);
  }

  private follow(project: Project): void {
    if (this.followed.has(project.id)) return;
    this.followed.add(project.id);
    if (!this.known.includes(project)) this.known.push(project);
    this.stops.push(project.onEntry((entry) => { this.publish(project, entry); }));
    this.stops.push(project.follow(this.report));
  }

  /** Decrypted events for the browser, in the same form as the server sends them for plain projects. */
  private publish(project: Project, entry: Entry): void {
    const projectId = project.id;
    for (const activity of activityViews(project, entry)) {
      const ticket = activity.ticketId === null ? undefined : project.state.tickets.get(activity.ticketId);
      pubsub.publish(EVENTS.ACTIVITY_ADDED, { activityAdded: activity, projectId });
      if (ticket === undefined) continue;
      const view = ticketView(project, ticket);
      if (activity.action === 'comment_added') {
        const id = changeOf(project, entry, activity)?.objectId;
        pubsub.publish(EVENTS.COMMENT_ADDED, { commentAdded: commentViews(project, ticket).find((comment) => comment.id === id), projectId });
      } else if (activity.action === 'ticket_deleted') pubsub.publish(EVENTS.TICKET_DELETED, { ticketDeleted: view, projectId });
      else if (activity.action === 'ticket_created' || activity.action === 'ticket_restored') pubsub.publish(EVENTS.TICKET_CREATED, { ticketCreated: view, projectId });
      else if (activity.action === 'ticket_moved') pubsub.publish(EVENTS.TICKET_MOVED, { ticketMoved: view, projectId });
      else pubsub.publish(EVENTS.TICKET_UPDATED, { ticketUpdated: view, projectId });
    }
    const { admin } = entry;
    if ((admin?.project !== undefined || admin?.takeover !== undefined || admin?.close !== undefined || project.changesAt(entry.seq).some((change) => change.kind.startsWith('project.'))) && !project.state.purged) pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: projectView(project) });
    if (admin?.access !== undefined) pubsub.publish(EVENTS.AGENT_CHANGED, { agentChanged: this.agents()[0] ?? { id: '', name: '', createdAt: '' } });
    for (const event of this.boardEvents(project, entry)) pubsub.publish(EVENTS.BOARD_EVENT_ADDED, { boardEventAdded: this.addEvent(event) });
  }

  private addEvent(event: BoardEvent): BoardEvent {
    const numbered = { ...event, id: this.events.length + 1 };
    this.events.push(numbered);
    return numbered;
  }

  private boardEvents(project: Project, entry: Entry): BoardEvent[] {
    if (project.state.purged) return [];
    const { name, columns } = projectView(project);
    return activityViews(project, entry).map(({ action, ticketId, agentId, timestamp, details }) => {
      const ticket = ticketId === null ? undefined : project.state.tickets.get(ticketId);
      const view = ticket === undefined ? undefined : ticketView(project, ticket);
      return {
        id: 0, kind: action, projectId: project.id, projectName: name, ticketId, ticketTitle: view?.title ?? '', timestamp,
        actorName: this.agents().find((agent) => agent.id === agentId)?.name ?? '', detail: ATTACHMENT.test(details) ? details : columns.find((column) => column.id === view?.column)?.title ?? '',
      };
    });
  }

  /** Everyone who is or was a member or is prepared for that, as signed by the owner. */
  private agents(): AgentPublic[] {
    const found = new Map<string, AgentPublic>();
    for (const { state } of this.known) {
      for (const { agentId, name, computer } of state.authors.values()) {
        if (agentId === null || computer === true) continue;
        const isActive = state.members.some((member) => member.agentId === agentId) || found.get(agentId)?.deactivatedAt === null;
        found.set(agentId, { id: agentId, name, createdAt: '', deactivatedAt: isActive ? null : new Date(state.createdAt).toISOString() });
      }
    }
    for (const { agentId, name } of this.workspace.preparedAgents()) if (found.get(agentId)?.deactivatedAt !== null) found.set(agentId, { id: agentId, name, createdAt: '', deactivatedAt: null });
    return [...found.values()];
  }

  /** Agents of the server the owner can invite with their id. The name the owner has signed counts before the one of the server. */
  private async invitable(): Promise<{ id: string; name: string; paired: boolean }[]> {
    const agents = await this.workspace.api.call<{ id: string; name: string; paired: boolean }[]>('GET', '/agents');
    const signed = new Map(this.agents().map(({ id, name }) => [id, name]));
    return [...agents, ...forgottenAgents(this.workspace, agents).map((agent) => ({ ...agent, paired: false }))].map(({ id, name, paired }) => ({ id, name: signed.get(id) ?? name, paired }));
  }

  /** The part of the database the resolvers of the server read. */
  private data(): AgentboardDB {
    const find = (id: string): Project | undefined => this.projects.find((project) => project.id === id);
    const source: Pick<AgentboardDB, 'getAllProjects' | 'getProject' | 'getAllAgents' | 'getAgentById' | 'getTicketsByProject'> = {
      getAllProjects: () => this.projects.map(projectView),
      getProject: (id) => { const project = find(id); return project === undefined ? undefined : projectView(project); },
      getAllAgents: () => this.agents(),
      getAgentById: (id) => this.agents().find((agent) => agent.id === id),
      getTicketsByProject: (id) => {
        const project = find(id);
        const data = project === undefined ? [] : ticketViews(project);
        return { data, total: data.length, page: 1, per_page: data.length, total_pages: 1 };
      },
    };
    return source as AgentboardDB;
  }

  /** A member can choose the id of its ticket, so another project may have the same one. */
  private commentsOf({ id, projectId }: Pick<Ticket, 'id' | 'projectId'>): Comment[] {
    const project = this.projects.find((each) => each.id === projectId);
    const ticket = project?.state.tickets.get(id);
    return project === undefined || ticket === undefined ? [] : commentViews(project, ticket);
  }

  // ---- HTTP ----

  private routes(schema: ReturnType<typeof makeExecutableSchema>): express.Express {
    const app = express();
    app.disable('x-powered-by');
    app.use((req, res, next) => {
      res.setHeader('Content-Security-Policy', CSP);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      if (!this.isOwnAddress(req)) { res.status(401).json({ error: CLOSED }); return; }
      next();
    });
    app.use(this.previews.routes());
    // The files of the board are no secret, everything with content is
    app.use(['/api', '/graphql'], (req, res, next) => {
      if (this.isAllowed(req)) next();
      else res.status(401).json({ error: CLOSED });
    });
    // Only for whoever has the address of this board. As much as one entry may have
    app.use(express.json({ limit: '48mb' }));
    this.doorRoutes(app);
    app.use(['/api', '/graphql'], (_req, res, next) => {
      if (this.opened !== undefined) next();
      else res.status(423).json({ error: 'Locked. Unlock Agentboard first' });
    });
    app.post('/graphql', (req, res, next) => {
      const { query } = req.body as { query: string };
      void graphql({ schema, source: query }).then((result) => res.json(result), next);
    });
    this.boardRoutes(app);
    this.ownerRoutes(app);
    ownerKeyRoutes(app, this.door, (work) => this.answer(work), () => this.workspace, async (identity) => { await this.open(identity); return { open: true }; });
    restoreRoutes(app, (work) => this.answer(work), () => this.workspace, async (identity) => { await this.open(identity); return { open: true }; });
    takeOverRoutes(app, this.takeOvers, () => this.workspace, (work) => this.answer(work));
    app.use('/api', (_req, res) => { res.status(404).json({ error: 'Not available for encrypted projects yet' }); });

    app.get('/vendor/marked.js', (_req, res) => { res.sendFile(this.files.marked); });
    app.get('/vendor/dompurify.js', (_req, res) => { res.sendFile(this.files.dompurify); });
    const page = (_req: Request, res: Response): void => {
      if (this.opened === undefined) { res.sendFile(path.join(this.files.local, 'door.html')); return; }
      const html = fs.readFileSync(path.join(this.files.board, 'index.html'), 'utf8');
      res.type('html').send(html
        .replace('<head>', '<head>\n  <script src="/access.js"></script>')
        .replace('</head>', '  <link rel="stylesheet" href="/local.css">\n</head>')
        .replace('</body>', '  <script src="/local.js"></script>\n  <script src="/edit-ticket.js"></script>\n  <script src="/uncounted.js"></script>\n  <script src="/take-over.js"></script>\n</body>'));
    };
    app.get('/login.html', (_req, res) => { res.type('text').send(CLOSED); });
    app.get(['/protect', '/new-keys', '/join-keys'], (_req, res) => { res.sendFile(path.join(this.files.local, 'door.html')); });
    app.get('/', page);
    app.get(/^\/projects(\/|$)/, page);
    app.use(express.static(this.files.local));
    app.use(express.static(this.files.board));
    return app;
  }

  private boardRoutes(app: express.Express): void {
    const find = (req: Request): Project => {
      const project = this.projects.find(({ id }) => id === req.params['id']);
      if (project === undefined) throw new BoardRuleError('not_found', 'Project not found');
      return project;
    };
    /** For everything about the content. */
    const readable = (req: Request): Project => {
      const project = find(req);
      project.requireKnownRules();
      return project;
    };
    const ticket = (req: Request): [Project, ReturnType<Project['requireTicket']>] => {
      const project = find(req);
      return [project, project.requireTicket(String(req.params['ticketId']))];
    };
    const base = '/api/projects/:id';
    const show = (project: Project): object => withProjectVersion(project, projectView(project));
    app.get('/api/projects', this.answer(() => this.projects.map(show)));
    app.post('/api/projects', this.answer(async (req) => {
      const { name, description } = req.body as { name?: string; description?: string };
      const { project, isRepeated } = await createOnce(this.workspace, new PlainOperations(this.workspace.store), req.body as Record<string, unknown>, (ids) => this.workspace.create(name ?? '', description ?? '', DEFAULT_COLUMNS, [], undefined, ids));
      if (!this.followed.has(project.id)) for (const entry of project.entries) this.publish(project, entry);
      this.follow(project);
      return { ...show(project), ...(isRepeated ? { repeated: true } : {}) };
    }));
    app.get(base, this.answer((req) => show(find(req))));
    app.delete(base, this.answer((req) => { const project = find(req); return project.delete(checkProject(project, (req.body as { expected_version?: string }).expected_version)); }));
    ticketRoutes(app, base, (work) => this.answer(work), readable, ticket, () => new PlainOperations(this.workspace.store));
    app.get(`${base}/uncounted`, this.answer((req) => refusedViews(find(req))));
    app.get(`${base}/activity`, this.answer((req) => { const project = find(req); return project.entries.flatMap((entry) => activityViews(project, entry)).reverse(); }));

    app.get(`${base}/tickets/:ticketId/comments`, this.answer((req) => commentViews(...ticket(req))));
    app.get(`${base}/tickets/:ticketId/revisions`, this.answer((req) => revisionViews(...ticket(req))));
    attachmentRoutes(app, `${base}/tickets/:ticketId`, this.previews, (work) => this.answer(work), ticket);
    app.get(`${base}/trash`, this.answer((req) => { const project = readable(req); return deletedTicketViews(project).map((view) => withVersion(project, view)); }));
    app.get(`${base}/trash/:ticketId`, this.answer((req) => {
      const project = readable(req);
      const deleted = project.state.tickets.get(String(req.params['ticketId']));
      if (!deleted?.deleted) throw new BoardRuleError('not_found', 'Deleted ticket not found');
      return { ticket: withVersion(project, ticketView(project, deleted)), comments: commentViews(project, deleted), revisions: revisionViews(project, deleted), ...attachmentTitles(deleted) };
    }));
    app.post(`${base}/trash/:ticketId/restore`, this.answer((req) => find(req).restoreTicket(String(req.params['ticketId']))));
    app.delete(`${base}/trash/:ticketId`, this.answer((req) => find(req).purgeTicket(String(req.params['ticketId']), deletionOf(req))));

    app.get('/api/search', this.answer((req) => {
      const wanted = (typeof req.query['q'] === 'string' ? req.query['q'] : '').trim().replace(/^#/, '').toLowerCase();
      if (wanted === '') return [];
      return this.projects.flatMap((project) => {
        const { name, columns } = projectView(project);
        return ticketViews(project).filter((view) => view.id.includes(wanted) || view.title.toLowerCase().includes(wanted))
          .map((view) => ({ ...withVersion(project, view), projectName: name, columnTitle: columns.find((column) => column.id === view.column)?.title ?? view.column }));
      }).slice(0, 20);
    }));
    app.get('/api/notifications', this.answer((req) => {
      const before = Number(req.query['before'] ?? Number.MAX_SAFE_INTEGER);
      return this.events.filter((event) => event.id < before).slice(-100).reverse();
    }));
    app.get('/api/agents', this.answer(() => this.agents()));
    app.get('/api/audit', this.answer(() => []));
    app.get('/api/runtime', this.answer(() => ({ working: 0, idle: 0, codexWorking: 0, claudeWorking: 0, openCodeWorking: 0, cursorWorking: 0, workingSince: null, workingForSeconds: 0, hosts: [] })));
  }

  /** The browser asks for the passkey, everything else happens here. */
  private doorRoutes(app: express.Express): void {
    const { door } = this;
    const enter = async (identity: Identity): Promise<{ open: true }> => { await this.open(identity); return { open: true }; };
    app.get('/api/local/door', this.answer(async () => ({ ...await door.state(), start: START })));
    app.post('/api/local/door/protect', this.answer(async (req) => {
      const { password, phrase, passkeys } = req.body as Parameters<Door['protect']>[0];
      return enter(await door.protect({ password, phrase, passkeys }));
    }));
    app.post('/api/local/door/change', this.answer((req) => {
      const { code, keys, join } = req.body as { code?: string; keys?: boolean; join?: boolean };
      if (code !== undefined) return door.beginChange(code);
      door.requestChange(join === true ? 'join' : keys === true ? 'keys' : 'factors');
      return null;
    }));
    app.post('/api/local/door/unlock', this.answer(async (req) => {
      const { password, phrase, passkey, file } = req.body as { password?: string; phrase?: string; passkey?: { credentialId: string; prf: string }; file?: unknown };
      const result = await door.unlock({ ...(password === undefined ? {} : { password }), ...(phrase === undefined ? {} : { phrase }), ...(passkey === undefined ? {} : { passkey }) }, file);
      return 'compare' in result ? result : enter(result);
    }));
    app.post('/api/local/door/confirm', this.answer(async (req) => enter(await door.confirm((req.body as { without_other?: boolean } | undefined)?.without_other === true))));
    app.post('/api/local/door/lock', this.answer(() => { door.lock(); this.close(); }));
    app.get('/api/local/door/file', this.answer(() => door.recoveryFile()));
  }

  private ownerRoutes(app: express.Express): void {
    const deleted = (req: Request): Project => {
      const project = this.known.find(({ id, state }) => id === req.params['id'] && state.deleted !== null);
      if (project === undefined) throw new BoardRuleError('not_found', 'Deleted project not found');
      return project;
    };
    app.get('/api/trash', this.answer(() => this.known.flatMap((project) => {
      const { deleted: deletion } = project.state;
      if (deletion === null || project.state.purged) return [];
      const deletedBy = agentOf(project, deletion.author);
      return [{ ...projectView(project), deletedAt: new Date(deletion.time).toISOString(), deletedBy, deletionId: `${String(deletion.seq)}:${deletion.hash}`, ticketCount: ticketViews(project).length }];
    })));
    app.post('/api/trash/:id/restore', this.answer((req) => deleted(req).restore()));
    // Without the way that ends all sessions at once: it would end the one of this computer as well
    app.post('/api/admin/key', this.answer((req) => this.workspace.api.request('POST', '/api/admin/key', { new_key: (req.body as { new_key?: unknown }).new_key }, { 'X-Admin-Key': String(req.headers['x-admin-key'] ?? '') })));
    app.delete('/api/trash/:id', this.answer((req) => purgeProject(this.workspace, deleted(req), deletionOf(req), (req.body as { accept_only_here?: string }).accept_only_here)));

    app.get('/api/local/status', this.answer(() => ({ server: this.workspace.identity.server, problem: this.problem ?? [...this.workspace.problems.values()][0]?.message ?? this.projects.find(({ isOutdated, state }) => !isOutdated && state.stuck !== null)?.state.stuck ?? null, outdated: this.workspace.outdated })));
    app.get('/api/local/server-agents', this.answer(() => this.invitable()));
    const invitations = ['/api/local/invitations', `${RESTORE_ROUTES}/invitations`];
    app.post(invitations, this.answer(async (req) => {
      const { name, agent_id: chosen, project_ids: projectIds = [] } = req.body as { name?: string; agent_id?: string; project_ids?: string[] };
      const invitable = await this.invitable();
      const existing = invitable.find(({ id }) => id === chosen);
      if (chosen !== undefined && existing === undefined) throw new BoardRuleError('not_found', 'This agent no longer exists on the server');
      const wanted = existing?.name ?? name?.trim() ?? '';
      if (wanted === '') throw new BoardRuleError('invalid', 'Choose a name');
      const id = chosen ?? invitable.find((agent) => agent.name === wanted)?.id;
      const invitation = new Invitation(this.workspace, { name: wanted, ...(id === undefined ? {} : { id }) }, projectIds);
      await invitation.start();
      this.invitations.set(invitation.pairingId, invitation);
      return { id: invitation.pairingId, notes: invitation.notes, code: invitation.code, command: `${START} pair ${invitation.code}` };
    }));
    const invitationOf = (req: Request): Invitation => {
      const invitation = this.invitations.get(String(req.params['id']));
      if (invitation === undefined) throw new BoardRuleError('not_found', 'This code was used or has expired. Create a new one');
      return invitation;
    };
    const each = (more = ''): string[] => invitations.map((route) => `${route}/:id${more}`);
    app.get(each(), this.answer((req) => invitationOf(req).check()));
    app.post(each('/approve'), this.answer(async (req) => { await invitationOf(req).approve(); this.invitations.delete(String(req.params['id'])); }));
    app.post(each('/reject'), this.answer(async (req) => { await invitationOf(req).reject(); this.invitations.delete(String(req.params['id'])); }));
    app.get('/api/local/members', this.answer(() => new AgentProjects(this.workspace).view()));
    app.patch('/api/local/members/:agentId/projects', this.answer((req) => {
      const { add = [], remove = [] } = req.body as { add?: string[]; remove?: string[] };
      return new AgentProjects(this.workspace).change(String(req.params['agentId']), add, remove);
    }));
    app.delete('/api/local/members/:agentId', this.answer((req) => removeAgent(this.workspace, String(req.params['agentId']))));
  }

  private answer(work: (req: Request) => unknown): express.RequestHandler {
    return (req, res): void => {
      void Promise.resolve().then(() => {
        if (this.problem !== null && req.method !== 'GET' && !req.path.startsWith('/api/local/door') && !req.path.startsWith(OWNER_ROUTES)) throw new TamperError(this.problem);
        return work(req);
      }).then((value) => { res.json(value ?? null); }, (error: unknown) => {
        if (error instanceof TamperError || error instanceof OwnerChangedError) this.report(error);
        const status = error instanceof BoardRuleError ? { not_found: 404, invalid: 400, forbidden: 403, group_claimed: 409, dependencies_open: 409, project_deleted: 409, changed: 409, takeover_running: 409, outdated: 409 }[error.code]
          : error instanceof ServerError ? error.status : error instanceof LockedError ? 423 : error instanceof MessageError ? 409 : error instanceof E2eError || error instanceof ValidationError ? 400 : 502;
        res.status(status).json({
          error: error instanceof ConflictError ? error.summary : reasonOf(error),
          ...(error instanceof ConflictError ? { present: error.present } : {}),
          ...(error instanceof BoardRuleError && error.code === 'outdated' ? { code: 'version_conflict' } : {}),
          ...(error instanceof MessageError ? { messages: error.messages } : {}),
          ...(error instanceof OnlyThereError ? { only_here: error.found.digest } : {}),
        });
      });
    };
  }
}

function deletionOf(req: Request): ChainHead {
  const [seq = '', hash = ''] = ((req.body as { deletion_id?: string }).deletion_id ?? '').split(':');
  return { seq: Number(seq), hash };
}
