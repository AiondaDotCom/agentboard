import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { AgentboardDB } from '../../src/db/database.js';
import { BoardService } from '../../src/services/board.service.js';
import { pubsub, EVENTS } from '../../src/graphql/pubsub.js';
import { createAuditMiddleware } from '../../src/api/middleware/audit.js';
import { createProjectRoutes } from '../../src/api/routes/projects.js';
import { createTicketRoutes } from '../../src/api/routes/tickets.js';
import { createBatchRoutes } from '../../src/api/routes/batch.js';
import { createProjectTrashRoutes, createTicketTrashRoutes } from '../../src/api/routes/trash.js';
import type { Agent, DeletedProject, DeletedTicket, Project, Ticket } from '../../src/types.js';

let dir: string;
let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let adminKey: string;
let cookie: string;
let hermes: Agent;
let other: Agent;
let project: Project;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-trash-'));
  db = new AgentboardDB(path.join(dir, 'board.db'));
  service = new BoardService(db);
  adminKey = service.resetKey('admin');
  cookie = `agentboard_session=${service.signIn(adminKey) ?? ''}`;
  hermes = service.createAgent('Hermes');
  other = service.createAgent('Other');
  project = service.createProject('Secret project');
  app = express();
  app.use(express.json());
  app.use('/api', createAuditMiddleware(db));
  app.use('/api/projects', createProjectRoutes(service));
  app.use('/api/projects/:id', createTicketRoutes(service));
  app.use('/api/projects/:id', createTicketTrashRoutes(service));
  app.use('/api/batch', createBatchRoutes(service));
  app.use('/api/trash', createProjectTrashRoutes(service));
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const rawFiles = (): string => fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'latin1')).join('');
const ticket = (title: string, column = 'backlog', group?: string, dependsOn?: string[]): Ticket =>
  service.createTicket(project.id, title, `${title} description`, column, hermes.id, group, undefined, dependsOn);
const deletedTicket = (id: string): DeletedTicket => service.getDeletedTicket(project.id, id).ticket;

describe('deleting a ticket', () => {
  it('hides it everywhere but keeps comments, history, drafts and diagrams', () => {
    const t = ticket('Hidden');
    service.createComment(project.id, t.id, hermes.id, 'Keep me');
    service.htmlDrafts.save(project.id, t.id, 'Mockup', '<p>x</p>', hermes.id);
    const deleted = vi.fn();
    const spy = vi.spyOn(pubsub, 'publish').mockImplementation((event, payload) => { if (event === EVENTS.TICKET_DELETED) deleted(payload); });
    service.deleteTicket(project.id, t.id, hermes.id);
    spy.mockRestore();
    expect(deleted).toHaveBeenCalledWith({ ticketDeleted: t.commentCount === 0 ? { ...t, commentCount: 1 } : t, projectId: project.id });

    expect(() => service.getTicket(project.id, t.id)).toThrow('Ticket not found');
    expect(() => service.getTicket(project.id, t.id.slice(0, 8))).toThrow('Ticket not found');
    expect(service.getTicketsByProject(project.id)).toMatchObject({ data: [], total: 0 });
    expect(service.searchTickets('Hidden')).toEqual([]);
    expect(service.searchTickets(t.id)).toEqual([]);
    expect(() => service.createComment(project.id, t.id, hermes.id, 'late')).toThrow('Ticket not found');
    expect(() => service.updateTicket(project.id, t.id, { title: 'late' })).toThrow('Ticket not found');
    expect(() => service.moveTicketToProject(project.id, t.id, service.createProject('x').id)).toThrow('Ticket not found');

    expect(service.getDeletedTickets(project.id)).toEqual([expect.objectContaining({ id: t.id, deletedBy: hermes.id })]);
    expect(service.getDeletedTicket(project.id, t.id)).toMatchObject({
      comments: [{ body: 'Keep me', agentId: hermes.id }], drafts: ['Mockup'], processDiagrams: [],
      revisions: [{ field: 'deleted', agentId: hermes.id }],
    });
  });

  it('ends dependencies in both directions and logs them', () => {
    const base = ticket('Base');
    const middle = ticket('Middle', 'backlog', undefined, [base.id]);
    const top = ticket('Top', 'backlog', undefined, [middle.id]);
    service.deleteTicket(project.id, middle.id, hermes.id);
    expect(service.getTicket(project.id, top.id).dependsOn).toEqual([]);
    expect(service.getRevisionsByTicket(project.id, top.id)).toMatchObject([{ field: 'depends_on', oldValue: middle.id, newValue: '' }]);
    expect(service.getDeletedTicket(project.id, middle.id).revisions).toMatchObject([{ field: 'depends_on', oldValue: base.id }, { field: 'deleted' }]);
    expect(service.moveTicket(project.id, top.id, 'done').column).toBe('done');
  });

  it('comes back in the first column without its assignee, whoever has the group now', () => {
    const t = ticket('Grouped', 'in_progress', 'G');
    const second = ticket('Second', 'backlog', 'G');
    service.assignTicket(project.id, t.id, hermes.id);
    service.deleteTicket(project.id, t.id);
    service.assignTicket(project.id, second.id, other.id);

    const restored = service.restoreTicket(project.id, t.id);
    expect(restored).toMatchObject({ id: t.id, column: 'concept_backlog', assigneeId: null, group: 'G' });
    expect(service.getRevisionsByTicket(project.id, t.id).map((r) => r.field)).toEqual(['assigneeId', 'deleted', 'deleted', 'assigneeId', 'column']);
    expect(service.getDeletedTickets(project.id)).toEqual([]);
    expect(() => service.restoreTicket(project.id, t.id)).toThrow('Deleted ticket not found');
    expect(() => service.assignTicket(project.id, t.id, hermes.id)).toThrow(/claimed by agent "Other"/);
  });

  it('restores an unassigned ticket', () => {
    const t = ticket('Free');
    service.deleteTicket(project.id, t.id);
    expect(service.restoreTicket(project.id, t.id).assigneeId).toBeNull();
  });
});

describe('deleting a project', () => {
  it('works the same over REST, batch and service, and people can restore it', async () => {
    const t = ticket('Inside');
    service.createComment(project.id, t.id, hermes.id, 'Comment');
    const viaBatch = service.createProject('Batch');
    const byPerson = service.createProject('Person');
    expect((await request(app).delete(`/api/projects/${project.id}`).set('X-Api-Key', hermes.apiKey)).status).toBe(204);
    await request(app).post('/api/batch').set('X-Api-Key', hermes.apiKey).send({ operations: [{ op: 'delete_project', args: { project_id: viaBatch.id } }] });
    expect((await request(app).delete(`/api/projects/${byPerson.id}`).set('Cookie', cookie)).status).toBe(204);
    expect((await request(app).delete(`/api/projects/${byPerson.id}`).set('X-Api-Key', 'wrong').set('Cookie', cookie)).status).toBe(403);

    expect(service.getAllProjects()).toEqual([]);
    expect(service.searchTickets('Inside')).toEqual([]);
    expect(() => service.getTicket(project.id, t.id)).toThrow('Project not found');
    expect(() => service.createTicket(project.id, 'late')).toThrow('Project not found');
    expect(() => service.updateProject(project.id, { name: 'late' })).toThrow('Project not found');
    expect(() => service.getDeletedTickets(project.id)).toThrow('Project not found');

    const trash = (await request(app).get('/api/trash').set('Cookie', cookie)).body as DeletedProject[];
    expect(trash.map((p) => [p.name, p.deletedBy, p.ticketCount]).sort()).toEqual([
      ['Batch', hermes.id, 0], ['Person', null, 0], ['Secret project', hermes.id, 1],
    ]);
    const restored = await request(app).post(`/api/trash/${project.id}/restore`).set('Cookie', cookie);
    expect(restored.body).toMatchObject({ id: project.id, name: 'Secret project' });
    expect(service.getCommentsByTicket(project.id, t.id)).toHaveLength(1);
    expect((await request(app).post(`/api/trash/${project.id}/restore`).set('Cookie', cookie)).status).toBe(404);
  });
});

describe('removing an agent', () => {
  it('frees its tickets in every column and keeps its comments and authorship', () => {
    const done = ticket('Done', 'done', 'G');
    const open = ticket('Open', 'backlog', 'G');
    const foreign = ticket('Foreign');
    service.assignTicket(project.id, done.id, hermes.id);
    service.assignTicket(project.id, foreign.id, other.id);
    service.createComment(project.id, done.id, hermes.id, 'Still here');
    service.deactivateAgent(hermes.id);

    expect(service.getAgentByApiKey(hermes.apiKey)).toBeUndefined();
    expect(service.getActiveAgents().map((a) => a.name)).toEqual(['Other']);
    expect(service.getTicket(project.id, done.id)).toMatchObject({ agentId: hermes.id, assigneeId: null });
    expect(service.getRevisionsByTicket(project.id, done.id).at(-1)).toMatchObject({ field: 'assigneeId', oldValue: hermes.id, newValue: '' });
    expect(service.getCommentsByTicket(project.id, done.id)[0]?.agentId).toBe(hermes.id);
    expect(service.getTicket(project.id, foreign.id).assigneeId).toBe(other.id);
    service.openTicket(project.id, done.id);
    expect(service.assignTicket(project.id, open.id, other.id).assigneeId).toBe(other.id);
    expect(() => service.assignTicket(project.id, open.id, hermes.id)).toThrow(/was removed/);
    expect(() => service.createAgent('Hermes')).toThrow(/Reactivate it instead/);
  });

  it('drops assignments in a hidden project once it returns, even after reactivation', () => {
    const t = ticket('Hidden work');
    const kept = ticket('Kept');
    service.assignTicket(project.id, t.id, hermes.id);
    service.assignTicket(project.id, kept.id, other.id);
    service.deleteProject(project.id);
    service.deactivateAgent(hermes.id);
    service.reactivateAgent(hermes.id);
    service.restoreProject(project.id);
    expect(service.getTicket(project.id, t.id).assigneeId).toBeNull();
    expect(service.getTicket(project.id, kept.id).assigneeId).toBe(other.id);
    expect(service.getRevisionsByTicket(project.id, t.id).at(-1)).toMatchObject({ field: 'assigneeId', newValue: '' });
  });
});

describe('deleting for good', () => {
  const purge = (id: string, deletionId: unknown, key = adminKey): request.Test =>
    request(app).delete(`/api/projects/${project.id}/trash/${id}`).set('X-Admin-Key', key).send({ deletion_id: deletionId });

  it('is only for admins, and restoring only for people', async () => {
    const t = ticket('Protected');
    service.deleteTicket(project.id, t.id);
    const { deletionId } = deletedTicket(t.id);
    const base = `/api/projects/${project.id}/trash`;
    for (const [method, url] of [['get', base], ['get', `${base}/${t.id}`], ['post', `${base}/${t.id}/restore`], ['get', '/api/trash'], ['post', `/api/trash/${project.id}/restore`]] as const) {
      expect((await request(app)[method](url).set('X-Api-Key', hermes.apiKey)).status).toBe(403);
      expect((await request(app)[method](url)).status).toBe(401);
    }
    expect((await request(app).delete(`${base}/${t.id}`).set('X-Api-Key', hermes.apiKey).send({ deletion_id: deletionId })).status).toBe(401);
    expect((await request(app).delete(`${base}/${t.id}`).set('Cookie', cookie).send({ deletion_id: deletionId })).status).toBe(401);
    expect((await request(app).delete(`/api/trash/${project.id}`).set('Cookie', cookie)).status).toBe(401);
    expect(deletedTicket(t.id).title).toBe('Protected');
    expect((await request(app).get(base).set('Cookie', cookie)).body).toHaveLength(1);
    expect((await request(app).get(`${base}/${t.id}`).set('X-Admin-Key', adminKey)).body.ticket.id).toBe(t.id);
    expect((await purge(t.id, deletionId)).body).toEqual({ deleted: true, wiped: true });
    expect((await request(app).post(`${base}/${t.id}/restore`).set('Cookie', cookie)).status).toBe(404);
  });

  it('needs a deleted object and the current deletion', async () => {
    const t = ticket('Again');
    expect((await purge(t.id, 'x')).status).toBe(404);
    expect(() => service.purgeProject(project.id, 'x')).toThrow(/Only deleted projects/);
    service.deleteTicket(project.id, t.id);
    const first = deletedTicket(t.id).deletionId;
    service.restoreTicket(project.id, t.id);
    service.createComment(project.id, t.id, hermes.id, 'Added after the decision');
    service.deleteTicket(project.id, t.id);
    expect((await purge(t.id, first)).status).toBe(409);
    expect((await purge(t.id, undefined)).status).toBe(409);
    expect(service.getDeletedTicket(project.id, t.id).comments).toHaveLength(1);
    expect((await purge(t.id, deletedTicket(t.id).deletionId)).status).toBe(200);
  });

  it('removes every copy of a ticket from tables, logs and the database file', async () => {
    const auth = { 'X-Api-Key': hermes.apiKey };
    const url = `/api/projects/${project.id}/tickets`;
    const created = await request(app).post(url).set(auth).send({ title: 'Marker-first-title', description: 'Marker-description' });
    const id = created.body.id as string;
    await request(app).patch(`${url}/${id.slice(0, 8)}`).set(auth).send({ title: 'Marker-second-title', group: 'Marker-group', blocked_reason: 'Marker-reason' });
    await request(app).post(`${url}/${id}/comments`).set(auth).send({ body: 'Marker-comment' });
    await request(app).post('/api/batch').set(auth).send({ operations: [
      { op: 'update_ticket', args: { project_id: project.id, ticket_id: `#${id.slice(0, 8)}`, description: 'Marker-batch' } },
      { op: 'get_ticket', args: { project_id: project.id, ticket_id: id } },
    ] });
    service.htmlDrafts.save(project.id, id, 'Marker-draft', '<p>Marker-html</p>', hermes.id);
    const twin = service.createTicket(project.id, 'Marker-first-title', 'Twin stays', undefined, other.id);
    db.logAudit(null, 'CREATE', "ticket 'Marker-first-title'", 200, 'Marker-legacy');
    service.deleteTicket(project.id, id, hermes.id);
    expect(rawFiles()).toContain('Marker-comment');

    expect((await purge(id, deletedTicket(id).deletionId)).body).toEqual({ deleted: true, wiped: true });
    expect(rawFiles().match(/Marker-[a-z-]+/g)?.filter((marker) => marker !== 'Marker-first-title') ?? []).toEqual([]);
    expect(service.getTicket(project.id, twin.id)).toMatchObject({ title: 'Marker-first-title', description: 'Twin stays' });
    expect(db.getAllBoardEvents().filter((event) => event.ticketId === id).every((event) => event.ticketTitle === '' && event.detail === '')).toBe(true);
    // Who did what and when is still there
    const kinds = db.getAuditRowsForPurge().filter((entry) => entry.ticketId === id).map((entry) => entry.method);
    expect(kinds).toEqual(expect.arrayContaining(['CREATE', 'COMMENT', 'DELETE', 'PURGE']));
    const legacy = db.getAuditRowsForPurge().find((entry) => entry.method === 'CREATE' && entry.ticketId === null && entry.path.startsWith('ticket'));
    expect(legacy).toMatchObject({ path: 'ticket [removed]', requestBody: '[removed]' });
  });

  it('removes a whole project, its old names and all its tickets', async () => {
    const keep = service.createProject('Kept project');
    const moved = ticket('Moved away');
    service.moveTicketToProject(project.id, moved.id, keep.id, undefined, hermes.id);
    const inside = await request(app).post(`/api/projects/${project.id}/tickets`).set('X-Api-Key', hermes.apiKey).send({ title: 'Marker-inside' });
    await request(app).patch(`/api/projects/${project.id}`).set('X-Admin-Key', adminKey).send({ name: 'Marker-renamed', description: 'Marker-about' });
    service.getTicketsByProject(project.id, hermes.id);
    const viaApi = await request(app).post('/api/projects').set('X-Admin-Key', adminKey).send({ name: 'Unrelated', description: 'stays' });
    service.deleteProject(project.id, hermes.id);
    const [trashed] = service.getDeletedProjects();
    const purgeProject = (deletionId: unknown): request.Test =>
      request(app).delete(`/api/trash/${project.id}`).set('X-Admin-Key', adminKey).send({ deletion_id: deletionId });
    expect((await purgeProject('old')).status).toBe(409);
    expect((await purgeProject(trashed?.deletionId)).body).toEqual({ deleted: true, wiped: true });

    expect(rawFiles()).not.toMatch(/Marker-|Secret project/);
    expect(service.getDeletedProjects()).toEqual([]);
    expect(service.getTicket(keep.id, moved.id).title).toBe('Moved away');
    expect(JSON.stringify(db.getAuditRowsForPurge())).toContain('Unrelated');
    expect(viaApi.status).toBe(201);
    const raw = db as unknown as { db: { prepare: (sql: string) => { all: () => unknown[] } } };
    expect(raw.db.prepare('SELECT id, kind FROM purged_objects ORDER BY kind').all()).toEqual([
      { id: project.id, kind: 'project' }, { id: inside.body.id, kind: 'ticket' },
    ]);
  });
});

describe('events of a change that is undone', () => {
  const heard = (work: () => void): string[] => {
    const { emitter } = pubsub as unknown as { emitter: { emit: (event: string) => boolean } };
    const events: string[] = [];
    const emit = vi.spyOn(emitter, 'emit').mockImplementation((event) => { events.push(event); return true; });
    try { work(); } finally { emit.mockRestore(); }
    return events;
  };

  it('do not go out when an agent is removed or a project comes back', () => {
    const [first, second] = ['One', 'Two'].map((title) => service.createTicket(project.id, title)) as [Ticket, Ticket];
    for (const { id } of [first, second]) service.assignTicket(project.id, id, hermes.id);
    // The second of two tickets cannot be released any more
    const assign = db.assignTicket.bind(db);
    const failSecond = (): void => {
      let calls = 0;
      vi.spyOn(db, 'assignTicket').mockImplementation((...given) => { if (++calls === 2) throw new Error('Disk full'); return assign(...given); });
    };
    failSecond();
    let events: string[] = [];
    const attempt = (work: () => void): void => { events = heard(() => { expect(work).toThrow('Disk full'); }); };
    attempt(() => { service.deactivateAgent(hermes.id); });
    expect(events).toEqual([]);
    expect(service.getTicket(project.id, first.id).assigneeId).toBe(hermes.id);
    vi.restoreAllMocks();

    service.deleteProject(project.id);
    vi.spyOn(db, 'getVoidAssignments').mockReturnValue([first, second]);
    failSecond();
    attempt(() => { service.restoreProject(project.id); });
    expect(events).toEqual([]);
    expect(db.getDeletedProject(project.id)).toBeDefined();
    vi.restoreAllMocks();
    service.restoreProject(project.id);
    expect(heard(() => { service.deactivateAgent(hermes.id); }).filter((event) => event === EVENTS.TICKET_UPDATED)).toHaveLength(2);
  });
});
