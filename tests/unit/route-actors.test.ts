import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { AgentboardDB } from '../../src/db/database.js';
import { BoardService } from '../../src/services/board.service.js';
import { createApiGateMiddleware, SESSION_COOKIE } from '../../src/api/middleware/auth.js';
import { createAuditMiddleware } from '../../src/api/middleware/audit.js';
import { createAgentRoutes } from '../../src/api/routes/agents.js';
import { createProjectRoutes } from '../../src/api/routes/projects.js';
import { createHumanTicketRoutes, createTicketRoutes } from '../../src/api/routes/tickets.js';

// Routes shared by humans and agents, mounted behind the gate as in server.ts:
// a change must be logged under whoever sent the credential.
describe('Who a change is logged for', () => {
  let db: AgentboardDB;
  let service: BoardService;
  let app: express.Express;
  let agent: { id: string; apiKey: string };
  let projectId: string;
  let otherId: string;
  let ticketId: string;

  beforeEach(() => {
    db = new AgentboardDB(':memory:');
    service = new BoardService(db);
    app = express();
    app.use(express.json());
    app.use('/api', createAuditMiddleware(db));
    app.use('/api', createApiGateMiddleware({
      hasSession: (token): boolean => db.hasSession(token),
      getAgentByApiKey: (key): { id: string } | undefined => service.getAgentByApiKey(key),
      isAdminKey: (key): boolean => service.isAdminKey(key),
    }));
    app.use('/api/agents', createAgentRoutes(service));
    app.use('/api/projects', createProjectRoutes(service));
    app.use('/api/projects/:id', createTicketRoutes(service));
    app.use('/api/projects/:id', createHumanTicketRoutes(service));
    db.createSession('human');
    agent = service.createAgent('editor');
    projectId = service.createProject('p').id;
    otherId = service.createProject('other').id;
    ticketId = service.createTicket(projectId, 'T').id;
  });

  afterEach(() => {
    db.close();
  });

  const columns = [{ id: 'concept_backlog', title: 'A', instruction: 'New' }, { id: 'done', title: 'B' }];
  type Call = [name: string, method: 'put' | 'post' | 'patch' | 'delete', path: string, body: Record<string, unknown>];
  const shared = (): Call[] => [
    ['columns', 'put', `/api/projects/${projectId}/columns`, { columns }],
    ['close', 'post', `/api/projects/${projectId}/tickets/${ticketId}/close`, {}],
    ['open', 'post', `/api/projects/${projectId}/tickets/${ticketId}/open`, {}],
    ['assign', 'post', `/api/projects/${projectId}/tickets/${ticketId}/assign`, { assignee_id: agent.id }],
    ['unassign', 'post', `/api/projects/${projectId}/tickets/${ticketId}/assign`, {}],
    ['project', 'post', `/api/projects/${projectId}/tickets/${ticketId}/project`, { target_project_id: otherId }],
  ];

  /** Agent ids in every record written by the call: audit log, notifications, activity. */
  async function actorsOf([, method, path, body]: Call, headers: Record<string, string>): Promise<{ status: number; audit: unknown[]; events: unknown[] }> {
    const auditBefore = new Set(db.getAllAuditEntries(1000).map((e) => e.id));
    const eventsBefore = new Set(db.getBoardEvents().map((e) => e.id));
    const res = await request(app)[method](path).set(headers).send(body);
    return {
      status: res.status,
      audit: db.getAllAuditEntries(1000).filter((e) => !auditBefore.has(e.id)).map((e) => e.agentId),
      events: db.getBoardEvents().filter((e) => !eventsBefore.has(e.id)).map((e) => e.actorName),
    };
  }

  it.each(['columns', 'close', 'open', 'assign', 'unassign', 'project'])('%s: the agent with an agent key, nobody with a session', async (name) => {
    const call = shared().find(([n]) => n === name)!;
    const human = await actorsOf(call, { Cookie: `${SESSION_COOKIE}=human` });
    expect(human.status).toBe(200);
    expect(new Set([...human.audit, ...human.events])).toEqual(new Set([null, '']));

    if (name === 'project') service.moveTicketToProject(otherId, ticketId, projectId);
    const byAgent = await actorsOf(call, { 'X-Api-Key': agent.apiKey });
    expect(byAgent.status).toBe(200);
    expect(byAgent.audit.length).toBeGreaterThan(0);
    expect(new Set(byAgent.audit)).toEqual(new Set([agent.id]));
    expect(byAgent.events).toEqual(['editor']);
  });

  it('close and open name the agent in history and activity, and a human only without one', async () => {
    const url = `/api/projects/${projectId}/tickets/${ticketId}`;
    await request(app).post(`${url}/close`).set('X-Api-Key', agent.apiKey);
    await request(app).post(`${url}/open`).set('X-Api-Key', agent.apiKey);
    await request(app).post(`${url}/close`).set('Cookie', `${SESSION_COOKIE}=human`);
    expect(db.getRevisionsByTicket(ticketId).map((r) => r.agentId).sort()).toEqual([agent.id, agent.id, null].sort());
    const moves = db.getActivitiesByProject(projectId).filter((a) => a.action === 'ticket_moved');
    expect(moves.map((a) => [a.agentId, a.details])).toEqual(expect.arrayContaining([
      [agent.id, 'Moved to done'], [agent.id, 'Moved to rework'], [null, 'Human closed → done'],
    ]));
  });

  it('deleting a ticket is logged for the agent', async () => {
    const result = await actorsOf(['delete', 'delete', `/api/projects/${projectId}/tickets/${ticketId}`, {}], { 'X-Api-Key': agent.apiKey });
    expect(result).toEqual({ status: 204, audit: [agent.id, agent.id], events: ['editor'] });
  });

  it('admin routes log an agent that identifies itself, nobody with the admin key alone', async () => {
    const admin = { 'X-Admin-Key': service.resetKey('admin') };
    const calls: Call[] = [
      ['create', 'post', '/api/projects', { name: 'new' }],
      ['update', 'patch', `/api/projects/${projectId}`, { name: 'renamed' }],
      ['delete', 'delete', `/api/projects/${otherId}`, {}],
    ];
    for (const call of calls.slice(0, 2)) {
      expect(new Set((await actorsOf(call, admin)).audit)).toEqual(new Set([null]));
    }
    for (const call of calls) {
      expect(new Set((await actorsOf(call, { ...admin, 'X-Api-Key': agent.apiKey })).audit), call[0]).toEqual(new Set([agent.id]));
    }
  });

  it('creating and deleting an agent names the acting agent, nobody with the admin key alone', async () => {
    const admin = { 'X-Admin-Key': service.resetKey('admin') };
    for (const [headers, id, actorName] of [[admin, null, ''], [{ ...admin, 'X-Api-Key': agent.apiKey }, agent.id, 'editor']] as const) {
      // The name of a removed agent stays taken
      const name = `new ${String(id)}`;
      expect(await actorsOf(['create', 'post', '/api/agents', { name }], headers)).toEqual({ status: 201, audit: [id, id], events: [actorName] });
      const created = service.getAllAgents().find((a) => a.name === name)!;
      expect(await actorsOf(['delete', 'delete', `/api/agents/${created.id}`, {}], headers)).toEqual({ status: 204, audit: [id, id], events: [actorName] });
    }
    const business = db.getAllAuditEntries(1000).filter((e) => e.path.startsWith("agent 'new "));
    expect(business.map((e) => [e.method, e.agentId]).sort()).toEqual([['CREATE', null], ['CREATE', agent.id], ['DEACTIVATE', null], ['DEACTIVATE', agent.id]].sort());
  });

  it('an agent deleting itself leaves both audit entries and its name in the notification', async () => {
    const headers = { 'X-Admin-Key': service.resetKey('admin'), 'X-Api-Key': agent.apiKey };
    const result = await actorsOf(['delete', 'delete', `/api/agents/${agent.id}`, {}], headers);
    expect(result).toEqual({ status: 204, audit: [agent.id, agent.id], events: ['editor'] });
    expect(db.getAllAuditEntries().find((e) => e.path === "agent 'editor'" && e.method === 'DEACTIVATE')!.requestBody).toBe('by itself');
  });

  it('an invalid agent key beside a valid session names nobody', async () => {
    const result = await actorsOf(shared()[0]!, { Cookie: `${SESSION_COOKIE}=human`, 'X-Api-Key': 'ab-nope' });
    expect(result.status).toBe(200);
    expect(new Set(result.audit)).toEqual(new Set([null]));
  });
});
