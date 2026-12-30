import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { ApolloServer } from '@apollo/server';
import type { GraphQLServerListener } from '@apollo/server';
import { expressMiddleware } from '@apollo/server/express4';
import { useServer } from 'graphql-ws/lib/use/ws';
import { WebSocketServer } from 'ws';
import { makeExecutableSchema } from '@graphql-tools/schema';
import type { IResolvers } from '@graphql-tools/utils';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { AgentboardDB } from './db/database.js';
import { BoardService } from './services/board.service.js';
import { registerMcpTools, MCP_INSTRUCTIONS } from './mcp-server.js';
import { typeDefs } from './graphql/schema.js';
import { createResolvers, type GraphqlContext } from './graphql/resolvers.js';
import { createAgentRoutes } from './api/routes/agents.js';
import { createProjectRoutes } from './api/routes/projects.js';
import { createTicketRoutes, createHumanTicketRoutes } from './api/routes/tickets.js';
import { createAdminRoutes } from './api/routes/admin.js';
import { createE2eRoutes } from './api/routes/e2e.js';
import { createProjectTrashRoutes, createTicketTrashRoutes } from './api/routes/trash.js';
import { LiveConnections } from './api/live-connections.js';
import { TransportEndpoint } from './api/transport.js';
import { readEnvironmentKeys } from './credentials.js';
import { pubsub, EVENTS } from './graphql/pubsub.js';
import { createAuditRoutes } from './api/routes/audit.js';
import { createBatchRoutes } from './api/routes/batch.js';
import { createSearchRoutes } from './api/routes/search.js';
import { createHtmlDraftRoutes } from './api/routes/html-drafts.js';
import { createProcessDiagramRoutes } from './api/routes/process-diagrams.js';
import { createRuntimeRoutes } from './api/routes/runtime.js';
import { jsonBodies } from './api/middleware/json-bodies.js';
import { createAuditMiddleware } from './api/middleware/audit.js';
import { createApiGateMiddleware, createPersonAuthMiddleware, hasValidCredential, mayOpenSocket, parseCookies, isPerson } from './api/middleware/auth.js';
import { securityHeaders } from './api/middleware/security-headers.js';
import { protectDatabase } from './db/file-mode.js';
import { warnAboutProxy } from './api/middleware/proxy-warning.js';
import { databasePath, isEncryptedOnly, loadServerConfig, localBaseUrl, describeBinding, trustedProxies } from './config.js';

const SERVER_CONFIG = loadServerConfig();

// ---------------------------------------------------------------------------
// Session management (persistent in SQLite)
// ---------------------------------------------------------------------------
const TEN_YEARS = 10 * 365 * 24 * 3600;

/** True for a defined, non-empty string (the old truthiness check on `string | undefined`). */
function isNonEmpty(value: string | undefined): value is string {
  return value !== undefined && value !== '';
}

/** JSON-RPC request id from an (untyped) parsed request body, if any. */
function jsonRpcId(body: unknown): unknown {
  return (body as { id?: unknown } | null | undefined)?.id;
}

// ---------------------------------------------------------------------------
// Database + Service layer
// ---------------------------------------------------------------------------
// Checked before the database is opened: a short key must not change anything.
const environmentKeys = readEnvironmentKeys();
protectDatabase(databasePath());
const db = new AgentboardDB(databasePath(), (['admin', 'runtime'] as const).filter((kind) => environmentKeys[kind] !== undefined), environmentKeys.admin);
const service = new BoardService(db);
service.applyEnvironmentKeys(environmentKeys);

/** Repeats an unfinished wipe and says so once, because old keys or deleted content may still be on disk. */
let wipeWarned = false;
function wipeRemovedContent(): void {
  const done = db.scrubIfPending();
  if (!done && !wipeWarned) console.warn('Deleted content or old keys are still in the database file. Another program keeps it open. Close it, the server then removes them by itself.');
  wipeWarned = !done;
}
wipeRemovedContent();

const unreadable = db.e2e.unreadableIds();
if (unreadable.length > 0) console.warn(`This version cannot open ${String(unreadable.length)} encrypted projects of format 1. Nothing of them was deleted: ${unreadable.join(', ')}`);

// Clean up MCP sessions older than 30 days
db.pruneOldMcpSessions(30);

// Connections stay open after their check, so end them when a key or session
// ends. The interval also notices changes by the command on the server.
const liveConnections = new LiveConnections();
void (async (): Promise<void> => {
  for await (const event of pubsub.subscribe(EVENTS.CREDENTIALS_CHANGED)) {
    void event;
    liveConnections.closeInvalid();
  }
})();
setInterval(() => { liveConnections.closeInvalid(); }, 5000).unref();

// ---------------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------------
const app: express.Express = express();
const proxies = trustedProxies();
if (proxies.length > 0) app.set('trust proxy', proxies);
app.use(warnAboutProxy());
app.use(cors());
app.use(securityHeaders);
// The same requests, encrypted once more. Before the parsers and logs below, which
// see each request when it comes out of the encryption.
const httpServer = createServer(app);
const transport = new TransportEndpoint(httpServer, service.e2e.serverKeys(), {
  isKnown: (headers): boolean => hasValidCredential(service, headers),
  signIn: (session, input): { version: number; token: string } => service.devices.signIn(session, input),
  credentials: (): string[] => service.credentialHashes(),
});
app.use('/e', transport.routes());
if (isEncryptedOnly()) app.use(transport.refuseReadable());
app.use(jsonBodies(service, transport.strangers));

// ---------------------------------------------------------------------------
// Auth routes (public – no session required)
// ---------------------------------------------------------------------------
app.post('/api/auth/login', (req, res): void => {
  // Checked on every login, so a replaced key takes effect without a restart.
  const token = service.signIn((req.body as { key?: unknown } | null | undefined)?.key);
  if (token !== undefined) {
    res.setHeader('Set-Cookie', `agentboard_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TEN_YEARS}`);
    res.json({ ok: true });
  } else {
    res.status(401).json({ error: 'Invalid admin key' });
  }
});

app.post('/api/auth/logout', (req, res): void => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies['agentboard_session'];
  if (isNonEmpty(token)) service.signOut(token);
  res.setHeader('Set-Cookie', 'agentboard_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/auth/status', (req, res): void => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies['agentboard_session'];
  res.json({ authenticated: isNonEmpty(token) && service.hasSession(token) });
});

// High-frequency telemetry is deliberately outside the audit middleware so
// browser status polls do not grow the audit log every 15 seconds.
app.use('/api/runtime', createRuntimeRoutes(service));

// Bodies hold a new admin key, so these routes also stay out of the audit log
// (the service records the change itself).
app.use('/api/admin', createAdminRoutes(service));

// Same here: the service logs kinds and ids, never encrypted bodies. Pairing
// must work without a credential, so this is mounted before the gate and every
// other route in it checks its caller.
app.use('/api/e2e', createE2eRoutes(service));

// Audit middleware – logs every API call (infrastructure, stays at HTTP layer)
app.use('/api', createAuditMiddleware(db));

// Nothing below is public: every /api call needs a browser session, an agent
// key or the admin key (logged by the audit middleware above, also when 401).
app.use('/api', createApiGateMiddleware(service));

// REST routes – all go through the service layer
app.use('/api/agents', createAgentRoutes(service));
app.use('/api/projects', createProjectRoutes(service));
app.use('/api/projects/:id', createHtmlDraftRoutes(service, cookie => { const token = parseCookies(cookie)['agentboard_session']; return token !== undefined && token !== '' && service.hasSession(token); }));
app.use('/api/projects/:id', createProcessDiagramRoutes(service, cookie => { const token = parseCookies(cookie)['agentboard_session']; return token !== undefined && token !== '' && service.hasSession(token); }));
app.use('/api/projects/:id', createTicketRoutes(service));
app.use('/api/projects/:id', createHumanTicketRoutes(service));
app.use('/api/projects/:id', createTicketTrashRoutes(service));
app.use('/api/trash', createProjectTrashRoutes(service));
// Holds the content of deleted tickets too, so it is for people only
app.use('/api/audit', createPersonAuthMiddleware(service), createAuditRoutes(service));
app.use('/api/batch', createBatchRoutes(service));
app.use('/api/search', createSearchRoutes(service));

// Activity log route
app.get('/api/projects/:id/activity', (req, res): void => {
  try {
    const projectId = req.params.id;
    const activities = service.getActivitiesByProject(projectId);
    res.json(activities);
  } catch {
    res.status(404).json({ error: 'Project not found' });
  }
});

// ---------------------------------------------------------------------------
// MCP Server (embedded, same process – shares PubSub for realtime)
//
// Every MCP request requires X-Api-Key header with a valid agent API key.
// The agent identity is bound to the MCP session on initialization.
// ---------------------------------------------------------------------------

// Per-session state: transport + agent identity
interface McpSession {
  transport: StreamableHTTPServerTransport;
  agentId: string;
  lastUsedAt: number;
  /** Open GET /mcp SSE streams – a session with a live stream is never idle. */
  openStreams: number;
}
const mcpSessions = new Map<string, McpSession>();

// Every session holds its own McpServer (~2.6 MB heap). Most clients never send
// DELETE /mcp, so idle sessions are evicted from memory. The DB record stays,
// so the next request with that session ID is auto-recovered transparently.
const MCP_SESSION_IDLE_MS = 30 * 60 * 1000;
setInterval(() => {
  const cutoff = Date.now() - MCP_SESSION_IDLE_MS;
  let evicted = 0;
  for (const [sid, session] of mcpSessions) {
    if (session.openStreams > 0 || session.lastUsedAt >= cutoff) continue;
    mcpSessions.delete(sid); // delete first: onclose then keeps the DB record
    void session.transport.close().catch(() => undefined);
    evicted++;
  }
  db.pruneOldMcpSessions(30);
  service.operations.removeExpired();
  wipeRemovedContent();
  if (evicted > 0) console.info(`[MCP] Evicted ${evicted} idle session(s), ${mcpSessions.size} active`);
}, 60 * 1000).unref();

/** Validate X-Api-Key header and return the agent, or send 401/403. */
function authenticateMcpRequest(
  req: express.Request,
  res: express.Response,
): { id: string; name: string } | null {
  const apiKey = req.headers['x-api-key'] as string | undefined;
  if (!isNonEmpty(apiKey)) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Missing X-Api-Key header. Every MCP request must include an X-Api-Key header with a valid agent API key. Example: -H "X-Api-Key: ab-your-key-here"',
        data: { recovery: 'add_api_key_header' },
      },
      id: null,
    });
    return null;
  }
  const agent = service.getAgentByApiKey(apiKey);
  if (!agent) {
    res.status(403).json({
      jsonrpc: '2.0',
      error: {
        code: -32002,
        message: `Invalid API key "${apiKey.slice(0, 8)}...". This key is not registered. Check your API key or ask the admin to verify it in the Agentboard UI under "agents".`,
        data: { recovery: 'check_api_key' },
      },
      id: null,
    });
    return null;
  }
  return agent;
}

/** Helper: create a new MCP transport + server for an agent.
 *  If reuseSessionId is given, the transport will reuse that session ID
 *  instead of generating a new one (used for auto-recovery). */
async function createMcpTransport(
  agentId: string,
  agentName: string,
  reuseSessionId?: string,
): Promise<StreamableHTTPServerTransport> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: isNonEmpty(reuseSessionId) ? (): string => reuseSessionId : (): string => randomUUID(),
    onsessioninitialized: (sid: string): void => {
      mcpSessions.set(sid, { transport, agentId, lastUsedAt: Date.now(), openStreams: 0 });
      db.createMcpSession(sid, agentId);
    },
  });

  transport.onclose = (): void => {
    const sid = transport.sessionId;
    // Only a real close (DELETE / client gone) drops the DB record; an idle
    // eviction has already removed the map entry and keeps it for recovery.
    if (isNonEmpty(sid) && mcpSessions.get(sid)?.transport === transport) {
      mcpSessions.delete(sid);
      db.deleteMcpSession(sid);
    }
  };

  const mcp = new McpServer({ name: 'agentboard', version: '1.0.0' }, { instructions: MCP_INSTRUCTIONS });
  registerMcpTools(mcp, service, agentId, agentName);
  await mcp.connect(transport as unknown as Parameters<typeof mcp.connect>[0]);
  return transport;
}

/** Helper: build an LLM-friendly JSON-RPC error response. */
function mcpError(
  res: express.Response,
  status: number,
  code: number,
  message: string,
  data: Record<string, string>,
  reqId?: unknown,
): void {
  res.status(status).json({
    jsonrpc: '2.0',
    error: { code, message, data },
    id: reqId ?? null,
  });
}

/** Auto-recover a stale/lost MCP session transparently.
 *  Creates a new transport with the same session ID and runs the
 *  initialize handshake internally via Web Standard Request objects
 *  (bypasses the @hono/node-server wrapper that needs real Node HTTP objects). */
async function autoRecoverMcpSession(
  agentId: string,
  agentName: string,
  sessionId: string,
): Promise<StreamableHTTPServerTransport> {
  // Remove stale DB record if present
  db.deleteMcpSession(sessionId);

  const transport = await createMcpTransport(agentId, agentName, sessionId);

  // Access the internal (private) web standard transport directly
  const webTransport = (transport as unknown as { _webStandardTransport: WebStandardStreamableHTTPServerTransport })._webStandardTransport;

  // Step 1: Synthetic initialize request using Web Standard Request
  const initBody = {
    jsonrpc: '2.0', method: 'initialize', id: '__auto_recover__',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'agentboard-auto-recovery', version: '1.0.0' },
    },
  };
  const initRequest = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Accept': 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(initBody),
  });

  const initResponse = await webTransport.handleRequest(initRequest, { parsedBody: initBody });
  // Drain the SSE response stream to ensure the handshake completes
  if (initResponse.body) {
    const reader = initResponse.body.getReader();
    let done = false;
    while (!done) ({ done } = await reader.read());
  }

  // Step 2: Initialized notification to complete protocol handshake
  const notifBody = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const notifRequest = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Accept': 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify(notifBody),
  });
  await webTransport.handleRequest(notifRequest, { parsedBody: notifBody });

  console.info(`[MCP] Auto-recovered session ${sessionId} for agent ${agentName}`);
  return transport;
}

// POST /mcp – JSON-RPC messages + initialization
app.post('/mcp', async (req, res) => {
  // Check Accept header before SDK does (SDK returns a cryptic 406)
  const accept = req.headers.accept ?? '';
  if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
    mcpError(res, 406, -32000,
      'Missing required Accept header. Your HTTP request must include the header: Accept: application/json, text/event-stream — This is required by the MCP StreamableHTTP transport. Most MCP client libraries set this automatically. If you are using curl or a raw HTTP client, add: -H "Accept: application/json, text/event-stream"',
      { recovery: 'add_accept_header', required_header: 'Accept: application/json, text/event-stream' },
      jsonRpcId(req.body));
    return;
  }

  const agent = authenticateMcpRequest(req, res);
  if (!agent) return;


  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const reqId = jsonRpcId(req.body);

  try {
    // Case 1: Active in-memory session
    const session = isNonEmpty(sessionId) ? mcpSessions.get(sessionId) : undefined;
    if (isNonEmpty(sessionId) && session !== undefined) {
      if (session.agentId !== agent.id) {
        mcpError(res, 403, -32002, 'Session belongs to a different agent. Use the X-Api-Key that created this session, or send a new "initialize" request to start a fresh session.', { recovery: 'send_initialize', reason: 'wrong_agent' }, reqId);
        return;
      }
      session.lastUsedAt = Date.now();
      db.touchMcpSession(sessionId);
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    // Case 2: Initialize request → create new session
    if (isInitializeRequest(req.body)) {
      const transport = await createMcpTransport(agent.id, agent.name);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    // Case 3: Stale/unknown session ID → auto-recover transparently
    if (isNonEmpty(sessionId)) {
      const persistedAgentId = db.getMcpSessionAgentId(sessionId);
      if (isNonEmpty(persistedAgentId) && persistedAgentId !== agent.id) {
        mcpError(res, 403, -32002, 'Session belongs to a different agent.', { recovery: 'send_initialize', reason: 'wrong_agent' }, reqId);
        return;
      }
      // Auto-recover: recreate session with same ID so the client continues seamlessly
      const transport = await autoRecoverMcpSession(agent.id, agent.name, sessionId);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    // Case 4: No session ID and not an initialize request
    mcpError(res, 400, -32000,
      'Missing MCP session. Send an "initialize" request first to establish a session.',
      { recovery: 'send_initialize', reason: 'no_session' }, reqId);
  } catch {
    if (!res.headersSent) {
      mcpError(res, 500, -32603,
        'Internal server error. Please retry your request. If the error persists, try sending a fresh "initialize" request.',
        { recovery: 'retry_or_reinitialize' }, reqId);
    }
  }
});

// GET /mcp – SSE stream for server notifications
app.get('/mcp', async (req, res) => {
  const agent = authenticateMcpRequest(req, res);
  if (!agent) return;


  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const session = isNonEmpty(sessionId) ? mcpSessions.get(sessionId) : undefined;
  if (!isNonEmpty(sessionId) || session === undefined) {
    const reason = isNonEmpty(sessionId)
      ? (isNonEmpty(db.getMcpSessionAgentId(sessionId)) ? 'server_restart' : 'unknown_session')
      : 'no_session';
    mcpError(res, 400, -32000,
      'Invalid or missing MCP session ID. Action required: Send a new "initialize" request to POST /mcp with your X-Api-Key header first.',
      { recovery: 'send_initialize', reason });
    return;
  }
  if (session.agentId !== agent.id) {
    mcpError(res, 403, -32002, 'Session belongs to a different agent.', { recovery: 'send_initialize', reason: 'wrong_agent' });
    return;
  }
  session.openStreams++;
  const apiKey = req.headers['x-api-key'] as string;
  const forget = liveConnections.add(() => service.getAgentByApiKey(apiKey) !== undefined, () => { res.end(); });
  res.on('close', () => {
    forget();
    session.openStreams--;
    session.lastUsedAt = Date.now();
  });
  await session.transport.handleRequest(req, res);
});

// DELETE /mcp – session termination
app.delete('/mcp', async (req, res) => {
  const agent = authenticateMcpRequest(req, res);
  if (!agent) return;


  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const session = isNonEmpty(sessionId) ? mcpSessions.get(sessionId) : undefined;
  if (!isNonEmpty(sessionId) || session === undefined) {
    if (isNonEmpty(sessionId)) db.deleteMcpSession(sessionId);
    mcpError(res, 400, -32000, 'Invalid or missing session ID.', { recovery: 'send_initialize' });
    return;
  }
  if (session.agentId !== agent.id) {
    mcpError(res, 403, -32002, 'Session belongs to a different agent.', { recovery: 'send_initialize', reason: 'wrong_agent' });
    return;
  }
  db.deleteMcpSession(sessionId);
  await session.transport.handleRequest(req, res);
});

// ---------------------------------------------------------------------------
// Session guard – protects UI (static files + GraphQL). API & MCP are above.
// ---------------------------------------------------------------------------
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(currentDir, '..', 'public');
const LOGIN_FILES = new Set(['/login.html', '/login.js', '/theme.css', '/i18n.js', '/aionda_logo.png']);

app.use((req, res, next): void => {
  // Only what the login page needs is accessible without a session
  if (LOGIN_FILES.has(req.path)) { next(); return; }

  const cookies = parseCookies(req.headers.cookie);
  const token = cookies['agentboard_session'];
  if (isNonEmpty(token) && service.hasSession(token)) { next(); return; }

  // Non-HTML requests (JS, CSS, images) from unauthenticated clients → 401
  const accept = req.headers.accept ?? '';
  if (!accept.includes('text/html')) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // Remember the requested page (e.g. a deep link to a project) for after login
  const returnTo = req.originalUrl === '/' ? '' : `?next=${encodeURIComponent(req.originalUrl)}`;
  res.redirect(`/login.html${returnTo}`);
});

// Static files
app.get('/api/notifications', (req, res): void => {
  const before = req.query['before'] === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query['before']);
  if (!Number.isSafeInteger(before) || before < 1) {
    res.status(400).json({ error: 'Invalid event cursor' });
    return;
  }
  res.json(db.getBoardEvents(before));
});

// Browser libraries come from the pinned npm packages, never from a CDN
const resolveModule = createRequire(import.meta.url).resolve;
app.get('/vendor/marked.js', (_req, res) => {
  res.sendFile(path.join(path.dirname(resolveModule('marked')), 'marked.umd.js'));
});
app.get('/vendor/dompurify.js', (_req, res) => {
  res.sendFile(resolveModule('dompurify/dist/purify.min.js'));
});

app.use(express.static(publicDir));

// Client-side routes (/projects/:id, /projects/:id/tickets/:ticketId) → SPA shell
app.get(/^\/projects(\/|$)/, (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// ---------------------------------------------------------------------------
// GraphQL (Apollo + graphql-ws)
// ---------------------------------------------------------------------------
const schema = makeExecutableSchema({
  typeDefs,
  resolvers: createResolvers(db) as IResolvers,
});

const wsServer = new WebSocketServer({
  noServer: true,
  path: '/graphql',
  // The upgrade bypasses Express, so the WebSocket needs its own check.
  verifyClient: (info: { req: IncomingMessage }): boolean => mayOpenSocket(service, info.req.headers),
} as ConstructorParameters<typeof WebSocketServer>[0]);

transport.attach(wsServer);

wsServer.on('connection', (socket, req) => {
  // 4403 tells the client that signing in again is needed, not a retry.
  const forget = liveConnections.add(() => hasValidCredential(service, req.headers), () => { socket.close(4403, 'Forbidden'); });
  socket.on('close', forget);
});

const serverCleanup = useServer({
  schema,
  context: (ctx): GraphqlContext => {
    const { headers } = (ctx.extra as { request: IncomingMessage }).request;
    return {
      isPerson: (): boolean => isPerson(service, headers),
      canReadEncrypted: (projectId): boolean => {
        const apiKey = headers['x-api-key'];
        if (apiKey === undefined) return hasValidCredential(service, headers) && service.e2e.canRead(projectId, 'person');
        const agent = service.getAgentByApiKey(String(apiKey));
        return agent !== undefined && service.e2e.canRead(projectId, { agentId: agent.id });
      },
    };
  },
}, wsServer as unknown as Parameters<typeof useServer>[1]);

const apollo = new ApolloServer({
  schema,
  plugins: [
    {
      serverWillStart(): Promise<GraphQLServerListener> {
        return Promise.resolve({
          async drainServer(): Promise<void> {
            await serverCleanup.dispose();
          },
        });
      },
    },
  ],
});

async function start(): Promise<void> {
  await apollo.start();

  app.use(
    '/graphql',
    expressMiddleware(apollo) as unknown as express.RequestHandler,
  );

  const base = localBaseUrl(SERVER_CONFIG);
  const wsBase = base.replace(/^http/, 'ws');
  const keyHint = service.hasKey('admin')
    ? 'set, only its hash is stored'
    : 'none yet, create one: npm run keys -- reset admin';
  httpServer.listen(SERVER_CONFIG.port, SERVER_CONFIG.host, () => {
    console.info(`
╔═══════════════════════════════════════════════════════════╗
║           🤖  A I   A G E N T B O A R D  🤖
╠═══════════════════════════════════════════════════════════╣
║  Listen:    ${describeBinding(SERVER_CONFIG.host)}, port ${String(SERVER_CONFIG.port)}
║  HTTP:      ${base}
║  GraphQL:   ${base}/graphql
║  WebSocket: ${wsBase}/graphql
║  MCP:       ${base}/mcp
╠═══════════════════════════════════════════════════════════╣
║  Admin key: ${keyHint}
╚═══════════════════════════════════════════════════════════╝
    `);
  });
}

start().catch((err: unknown) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

export { app, db, service, httpServer };
