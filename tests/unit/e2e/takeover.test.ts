import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import express from 'express';
import { PNG } from 'pngjs';
import request from 'supertest';
import { createAuthMiddleware } from '../../../src/api/middleware/auth.js';
import { createBatchRoutes } from '../../../src/api/routes/batch.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { createHtmlDraftRoutes } from '../../../src/api/routes/html-drafts.js';
import { anyBody } from '../../../src/api/middleware/json-bodies.js';
import { createProcessDiagramRoutes } from '../../../src/api/routes/process-diagrams.js';
import { createProjectRoutes } from '../../../src/api/routes/projects.js';
import { createHumanTicketRoutes, createTicketRoutes } from '../../../src/api/routes/tickets.js';
import { createTicketTrashRoutes } from '../../../src/api/routes/trash.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { entryHash, type Admin, type Entry } from '../../../src/e2e/entry.js';
import { generateKeyPair, type KeyPair } from '../../../src/e2e/keys.js';
import type { TakeoverSource } from '../../../src/e2e/takeover-source.js';
import { EVENTS, pubsub } from '../../../src/graphql/pubsub.js';
import { registerMcpTools } from '../../../src/mcp-server.js';
import { BoardService } from '../../../src/services/board.service.js';
import { BATCH_OPS, type Agent, type Project, type Ticket } from '../../../src/types.js';
import { callServer, SealedForge, type Submission } from './sealed-forge.js';

const ADMIN_KEY = 'a'.repeat(40);
const [owner, hermes] = [generateKeyPair(), generateKeyPair()];

let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let agents: { hermes: Agent; iris: Agent };
let old: Project;
let other: Project;
let ticket: Ticket;
let elsewhere: Ticket;
let removed: string;
let forge: SealedForge;
const person = { 'X-Admin-Key': ADMIN_KEY };

const start = (source = old.id, from = forge): Submission => from.creation([{ agentId: agents.hermes.id, name: 'Hermes', keys: hermes.publicKeys }], source);
const step = (name: 'release' | 'reject'): Admin => ({ takeover: { step: name } });
const deleteSource = (source = old.id): Admin => ({ takeover: { step: 'delete-source', source } });

const send = (submission: Submission): void => {
  if (submission.entry.seq === 1) service.e2e.create(submission, 'person');
  else service.e2e.append(forge.projectId, submission, 'person');
  forge.accept(submission);
};
/** Content if nothing else is said. */
const add = (admin?: Admin): void => { send(forge.sign(owner, admin === undefined ? {} : { admin })); };
/** By the server, and by every client. */
const refused = (author: KeyPair, submission: Submission, reason: RegExp): void => {
  expect(() => forge.accept(submission)).toThrow(reason);
  expect(() => service.e2e.append(forge.projectId, submission, author === owner ? 'person' : { agentId: agents.hermes.id })).toThrow(reason);
};
const refuse = (author: KeyPair, admin: Admin | undefined, reason: RegExp): void => { refused(author, forge.sign(author, admin === undefined ? {} : { admin }), reason); };
const stored = (): string => JSON.stringify([db.getAllProjects(), [old.id, other.id].map((id) => [db.getTicketsForPurge(id), db.getDeletedTickets(id)]), db.getCommentsByTicket(ticket.id), db.getRevisionsByTicket(ticket.id)]);

beforeEach(() => {
  db = new AgentboardDB(':memory:');
  service = new BoardService(db);
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  service.e2e.setOwner(owner.publicKeys);
  agents = { hermes: service.createAgent('Hermes'), iris: service.createAgent('Iris') };
  old = service.createProject('Old');
  other = service.createProject('Other');
  ticket = service.createTicket(old.id, 'Ticket', undefined, undefined, agents.hermes.id);
  service.assignTicket(old.id, ticket.id, agents.iris.id);
  service.createComment(old.id, ticket.id, agents.iris.id, 'Old comment');
  elsewhere = service.createTicket(other.id, 'Elsewhere');
  removed = service.createTicket(old.id, 'Removed').id;
  service.deleteTicket(old.id, removed);
  forge = new SealedForge(owner);

  app = express();
  app.use(anyBody({ limit: 72 * 1024 * 1024 }));
  app.use('/api/e2e', createE2eRoutes(service));
  app.use('/api/projects', createProjectRoutes(service));
  app.use('/api/projects/:id', createHtmlDraftRoutes(service, () => true), createProcessDiagramRoutes(service, () => true), createTicketRoutes(service), createHumanTicketRoutes(service), createTicketTrashRoutes(service));
  app.use('/api/batch', createAuthMiddleware(service), createBatchRoutes(service));
});
afterEach(() => { db.close(); });

describe('rules of a takeover', () => {
  it('goes from the start to the release', () => {
    send(start());
    expect(forge.state.takeover).toEqual({ source: old.id, status: 'running' });
    add();
    add(step('release'));
    expect(forge.state.takeover?.status).toBe('released');
    // From now on it is a project like any other, and the takeover is over
    service.e2e.append(forge.projectId, forge.do(hermes), { agentId: agents.hermes.id });
    refuse(owner, step('reject'), /No takeover is running/);
    refuse(owner, step('release'), /No takeover is running/);
  });

  it('lets nobody but the owner write until then', () => {
    send(start());
    add();
    refuse(hermes, undefined, /still being taken over/);
    refuse(hermes, { project: { step: 'delete' } }, /still being taken over/);
    refuse(hermes, step('release'), /Only the owner/);
    refuse(hermes, step('reject'), /Only the owner/);
    refuse(owner, { takeover: { step: 'start', source: old.id } }, /together with the new project/);
    refused(owner, forge.sign(owner, { admin: step('release'), count: 2 }), /entry of its own/);
    refuse(owner, { ...step('release'), project: { step: 'delete' } }, /entry of its own/);
    // Whoever leaves in the meantime gets no further key
    send(forge.membership([]));
    expect(forge.state).toMatchObject({ epoch: 2, takeover: { status: 'running' } });
  });

  it('needs a start that names another project', () => {
    const fresh = new SealedForge(owner);
    expect(() => fresh.accept(start(fresh.projectId, fresh))).toThrow(/names the readable project/);
    expect(() => service.e2e.create(start(fresh.projectId, fresh), 'person')).toThrow(/names the readable project/);
  });

  it('hides a rejected project for good', () => {
    send(start());
    add();
    add(step('reject'));
    expect(forge.state).toMatchObject({ takeover: { status: 'rejected' }, deleted: { seq: 3 } });
    refuse(owner, { project: { step: 'restore' } }, /cannot be restored/);
    refuse(owner, undefined, /is deleted/);
    send(forge.purge());
    // Even then it stays known what happened
    expect(new BoardService(db).e2e.takeoverOf(old.id)).toBeUndefined();
    expect(forge.state).toMatchObject({ purged: true, takeover: { source: old.id, status: 'rejected' } });
  });
});

describe('the old project', () => {
  const tools = (): Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>> => {
    const found = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
    registerMcpTools({ registerTool: (name: string, _config: unknown, handler: never) => { found.set(name, handler); }, tool: (name: string, _text: string, _schema: unknown, handler: never) => { found.set(name, handler); } } as unknown as McpServer, service, agents.hermes.id, 'Hermes');
    return found;
  };
  /** Arguments that would work in a project that can be changed. */
  const writes = (): Record<string, Record<string, unknown>> => {
    const target = { project_id: old.id, ticket_id: ticket.id };
    const draft = { ...target, draft_id: 'x', version: 1 };
    return {
      update_project: { project_id: old.id, name: 'Changed' }, delete_project: { project_id: old.id },
      create_ticket: { project_id: old.id, title: 'More' }, update_ticket: { ...target, title: 'Changed' }, move_ticket: { ...target, column: 'done' },
      move_ticket_to_project: { ...target, target_project_id: other.id }, assign_ticket: { ...target, assignee_id: agents.hermes.id }, delete_ticket: target,
      add_comment: { ...target, body: 'More' }, save_html_draft: { ...target, title: 'Draft', html: '<p>x</p>' },
      add_draft_screenshot: { ...draft, png_base64: 'x', width: 390, height: 1, theme: 'light' },
      review_html_draft: { ...draft, status: 'passed', findings: 'x', screenshot_ids: [], visually_inspected: true },
      save_process_diagram: { ...target, title: 'Diagram', lanes: [], nodes: [], flows: [] }, delete_process_diagram: { ...target, diagram_id: 'x' },
    };
  };

  it.each(['running', 'released'] as const)('refuses every change while the takeover is %s', async (status) => {
    send(start());
    if (status === 'released') add(step('release'));
    const before = stored();
    const message = status === 'running' ? /being taken over into the encrypted project .* until the owner/ : /read-only archive.*encrypted project/;
    const reads = ['list_projects', 'get_project', 'create_project', 'list_tickets', 'get_ticket', 'get_comments', 'get_ticket_history', 'list_agents', 'list_html_drafts', 'get_html_draft', 'list_process_diagrams', 'get_process_diagram'];
    // A new operation has to be added to one of the two lists
    expect([...Object.keys(writes()), ...reads].sort()).toEqual([...BATCH_OPS].sort());

    const mcp = tools();
    const into = { project_id: other.id, ticket_id: elsewhere.id, target_project_id: old.id };
    for (const [name, args] of [...Object.entries(writes()), ['move_ticket_to_project', into], ['assign_ticket', { project_id: old.id, ticket_id: ticket.id }]] as [string, Record<string, unknown>][]) {
      const answer = await mcp.get(name)?.(args);
      expect([name, answer?.isError, answer?.content[0]?.text]).toEqual([name, true, expect.stringMatching(message)]);
      const { body } = await request(app).post('/api/batch').set('X-Api-Key', agents.hermes.apiKey).send({ operations: [{ op: name, args }] });
      expect((body as { results: unknown[] }).results).toEqual([{ op: name, ok: false, error: expect.stringMatching(message) as unknown }]);
    }

    const base = `/api/projects/${old.id}`;
    const one = `${base}/tickets/${ticket.id}`;
    const agent = { 'X-Api-Key': agents.hermes.apiKey };
    const session = { 'X-Admin-Key': ADMIN_KEY };
    const picture = `${one}/drafts/x/versions/1`;
    const deletion = db.getDeletedTicket(old.id, removed)?.deletionId;
    const routes: ['post' | 'patch' | 'put' | 'delete', string, object, object][] = [
      ['patch', base, session, { name: 'x' }], ['put', `${base}/columns`, session, { columns: old.columns }], ['delete', base, session, {}], ['delete', base, agent, {}],
      ['post', `${base}/tickets`, agent, { title: 'x' }], ['patch', one, agent, { title: 'x' }], ['patch', `${one}/move`, agent, { column: 'done' }],
      ['patch', `${one}/project`, agent, { target_project_id: other.id }], ['patch', `${one}/assign`, agent, { assignee_id: agents.hermes.id }], ['delete', one, agent, {}], ['post', `${one}/comments`, agent, { body: 'x' }],
      ['post', `${one}/open`, session, {}], ['post', `${one}/close`, session, {}], ['post', `${one}/project`, session, { target_project_id: other.id }], ['post', `${one}/assign`, session, { assignee_id: agents.hermes.id }],
      ['post', `/api/projects/${other.id}/tickets/${elsewhere.id}/project`, session, { target_project_id: old.id }], ['patch', `/api/projects/${other.id}/tickets/${elsewhere.id}/project`, agent, { target_project_id: old.id }],
      ['post', `${base}/trash/${removed}/restore`, session, {}], ['delete', `${base}/trash/${removed}`, session, { deletion_id: deletion }],
      ['post', `${one}/drafts`, agent, { title: 'x', html: 'x' }], ['post', `${picture}/approve`, session, {}],
      ['post', `${picture}/screenshots`, agent, { png_base64: 'x', width: 390, height: 1, theme: 'light' }],
      ['post', `${picture}/review`, agent, { status: 'passed', findings: 'x', screenshot_ids: [], visually_inspected: true }],
      ['post', `${one}/process-diagrams`, agent, { title: 'x', lanes: [], nodes: [], flows: [] }], ['delete', `${one}/process-diagrams/x`, session, {}],
    ];
    for (const [method, route, headers, body] of routes) {
      const answer = await request(app)[method](route).set(headers).send(body);
      expect([route, answer.status, answer.body]).toEqual([route, 409, { error: expect.stringMatching(message) as unknown, code: 'write_protected' }]);
    }
    expect(stored()).toBe(before);
    // Reading still works and says where the work continues
    expect(service.getProject(old.id).takenOver).toEqual({ projectId: forge.projectId, status });
    expect(service.getAllProjects().map(({ takenOver }) => takenOver?.status)).toEqual([status, undefined]);
    expect(service.getTicket(old.id, ticket.id).title).toBe('Ticket');
  });

  it('can be changed again after a rejection, and taken over once more', () => {
    const changed = vi.fn();
    const publish = vi.spyOn(pubsub, 'publish').mockImplementation((name: string) => { if (name === EVENTS.PROJECT_CHANGED) changed(); return Promise.resolve(); });
    send(start());
    // An agent can be removed at any time, but what is being compared must not change
    service.deactivateAgent(agents.iris.id);
    expect(service.getTicket(old.id, ticket.id).assigneeId).toBe(agents.iris.id);
    add(step('reject'));
    expect(changed).toHaveBeenCalledTimes(2);
    publish.mockRestore();
    expect(service.getTicket(old.id, ticket.id).assigneeId).toBeNull();
    service.createComment(old.id, ticket.id, agents.hermes.id, 'Again');
    expect(service.getProject(old.id).takenOver).toBeUndefined();
    forge = new SealedForge(owner);
    send(start());
    expect(service.e2e.takeoverOf(old.id)).toEqual({ projectId: forge.projectId, status: 'running' });
  });

  it('can only be taken over once at a time, and only if it exists', () => {
    send(start());
    const second = new SealedForge(owner);
    expect(() => service.e2e.create(start(old.id, second), 'person')).toThrow(/already being taken over/);
    expect(() => service.e2e.create(start('unknown-project', second), 'person')).toThrow(/not found/);
    expect(service.e2e.list('person')).toHaveLength(1);
  });

  it('stays locked if the new one is damaged', () => {
    send(start());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(db.e2e, 'chain').mockImplementation(function* () { yield { seq: 5 } as Entry; });
    const restarted = new BoardService(db);
    expect(() => { restarted.deleteTicket(old.id, ticket.id); }).toThrow(/being taken over/);
    vi.restoreAllMocks();
  });

  const remove = (headers: object, body: object): ReturnType<typeof callServer> => callServer(app, 'delete', `/takeovers/${old.id}`, headers, body);
  const signed = (admin: Admin): { project_id: string; submission: Submission } => ({ project_id: forge.projectId, submission: forge.sign(owner, { admin }) });

  it('is deleted for good only after the release, by the administrator and with a signed entry', async () => {
    expect((await remove(person, signed(deleteSource()))).status).toBe(409);
    send(start());
    expect((await remove(person, signed(deleteSource()))).status).toBe(409);
    expect(() => forge.accept(forge.sign(owner, { admin: deleteSource() }))).toThrow(/after the release/);
    add(step('release'));
    const body = signed(deleteSource());
    expect((await remove({}, body)).status).toBe(401);
    expect((await remove({ 'X-Api-Key': agents.hermes.apiKey }, body)).status).toBe(401);
    expect((await remove(person, { ...body, project_id: 'another' })).status).toBe(409);
    expect((await remove(person, { project_id: forge.projectId })).body.error).toMatch(/signed entry .* missing/);
    // Neither the entry without the key nor the key with another entry
    expect(() => service.e2e.append(forge.projectId, body.submission, 'person')).toThrow(/together with the admin key/);
    expect((await remove(person, signed({ project: { step: 'delete' } }))).status).toBe(403);
    expect(() => forge.accept(forge.sign(owner, { admin: deleteSource(other.id) }))).toThrow(/Only the readable project of this takeover/);
    expect((await remove(person, signed(deleteSource(other.id)))).status).toBe(400);
    expect(() => forge.accept(forge.sign(hermes, { admin: deleteSource() }))).toThrow(/Only the owner/);
    expect(db.getProject(old.id)).toBeDefined();

    const { body: answer } = await remove(person, body);
    forge.accept(body.submission);
    expect(answer).toEqual({ wiped: true, head: forge.state.head });
    expect(forge.state.takeover).toEqual({ source: old.id, status: 'released', sourceDeleted: true });
    expect([db.getProject(old.id), db.getDeletedProject(old.id), db.getCommentsByTicket(ticket.id)]).toEqual([undefined, undefined, []]);
    expect(JSON.stringify(db.getAllAuditEntries())).not.toContain('Old comment');
    // A repeated request adds nothing, and there is only one such entry
    expect((await remove(person, body)).body).toEqual(answer);
    expect((await remove(person, { project_id: forge.projectId })).body).toEqual({ wiped: true, head: null });
    expect(() => forge.accept(forge.sign(owner, { admin: deleteSource() }))).toThrow(/already deleted/);
    expect(db.e2e.entries(forge.projectId, 0)).toHaveLength(3);
    // The new project is not affected, and still knows it after a restart
    const restarted = new BoardService(db);
    expect(restarted.e2e.list('person')).toMatchObject([{ id: forge.projectId, deleted: false }]);
    expect(restarted.e2e.takeoverOf(old.id)).toEqual({ projectId: forge.projectId, status: 'released', sourceDeleted: true });
  });

  it('is deleted together with the entry or not at all', async () => {
    send(start());
    add(step('release'));
    const body = signed(deleteSource());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(db, 'purgeProject').mockImplementationOnce(() => { throw new Error('Disk full'); });
    expect((await remove(person, body)).status).toBe(500);
    expect(db.getProject(old.id)).toBeDefined();
    expect(service.e2e.takeoverOf(old.id)).toEqual({ projectId: forge.projectId, status: 'released' });
    expect((await remove(person, body)).status).toBe(200);
    vi.restoreAllMocks();
  });

  it('can still be deleted when the new one was removed for good, and nothing else changes there', async () => {
    send(start());
    add(step('release'));
    add({ project: { step: 'delete' } });
    expect((await remove(person, signed(deleteSource()))).status).toBe(409);
    send(forge.purge());
    refuse(owner, { project: { step: 'restore' } }, /removed for good/);
    refused(owner, forge.membership([]), /removed for good/);
    refused(owner, forge.sign(owner, { admin: deleteSource(), count: 2 }), /removed for good|together with the admin key/);
    expect(() => forge.accept(forge.sign(hermes, { admin: deleteSource() }))).toThrow(/Only the owner/);
    const body = signed(deleteSource());
    expect((await remove(person, body)).body).toMatchObject({ wiped: true });
    forge.accept(body.submission);
    expect(forge.state).toMatchObject({ purged: true, takeover: { sourceDeleted: true } });
    expect(db.getProject(old.id)).toBeUndefined();
    refuse(owner, { project: { step: 'restore' } }, /removed for good/);
    expect(() => forge.accept(forge.sign(owner, { admin: deleteSource() }))).toThrow(/already deleted/);
  });

  it('is deleted only together with the state of the copy in which the rest was saved', async () => {
    send(start());
    add(step('release'));
    const copy = new SealedForge(owner);
    const append = (submission: Submission): void => { service.e2e.append(copy.projectId, submission, 'person'); copy.accept(submission); };
    const created = copy.creation([]);
    service.e2e.create(created, 'person');
    copy.accept(created);
    const seen = copy.state.head.hash;
    append(copy.sign(owner));
    const body = signed(deleteSource());
    for (const saved of [{ id: copy.projectId, head: seen }, { id: copy.projectId }, { id: 'elsewhere', head: seen }]) {
      const answer = await remove(person, { ...body, saved });
      expect([answer.status, (answer.body as { code: string }).code]).toEqual([409, 'saved_copy_changed']);
    }
    for (const saved of [null, 'x', { id: 1, head: seen }]) expect((await remove(person, { ...body, saved })).status).toBe(400);
    expect(db.getProject(old.id)).toBeDefined();
    expect(db.e2e.entries(forge.projectId, 0)).toHaveLength(2);
    const saved = { id: copy.projectId, head: copy.state.head.hash };
    expect((await remove(person, { ...body, saved })).status).toBe(200);
    forge.accept(body.submission);
    expect(db.getProject(old.id)).toBeUndefined();
    // The answer was lost, and work goes on in the copy
    append(copy.sign(owner));
    expect((await remove(person, { ...body, saved })).status).toBe(200);
    expect((await remove(person, { project_id: forge.projectId, head: forge.state.head.hash, saved })).status).toBe(200);
  });

  it('can be deleted again without a new entry when a backup brought it back', async () => {
    send(start());
    add(step('release'));
    // The state after such a restore: the decision is there, and so is the project
    const { submission } = signed(deleteSource());
    service.e2e.append(forge.projectId, submission, 'person', () => undefined);
    expect(service.getProject(old.id).takenOver).toMatchObject({ sourceDeleted: true });
    expect(() => { service.createTicket(old.id, 'x'); }).toThrow(/read-only archive/);
    // In the trash as well
    db.deleteProject(old.id, null);
    // Only for the state that was compared: what was removed in the new one since could be left only here
    const [, before, now] = db.e2e.entries(forge.projectId, 0).map(({ entry }) => entryHash(entry));
    for (const head of [undefined, before]) expect((await remove(person, { project_id: forge.projectId, head })).status).toBe(409);
    expect((await remove(person, { project_id: forge.projectId, head: now, saved: { id: 'gone', head: now } })).status).toBe(409);
    expect(db.getDeletedProject(old.id)).toBeDefined();
    expect((await remove(person, { project_id: forge.projectId, head: now })).body).toEqual({ wiped: true, head: null });
    expect([db.getProject(old.id), db.getDeletedProject(old.id)]).toEqual([undefined, undefined]);
    expect(db.e2e.entries(forge.projectId, 0)).toHaveLength(3);
  });
});

describe('reading the old project for the takeover', () => {
  const read = async (from: number | string, headers: object = person): Promise<request.Response> => request(app).get(`/api/e2e/takeovers/${old.id}?from=${String(from)}`).set(headers);

  it('is for people only and shows everything', async () => {
    expect((await read(0, { 'X-Api-Key': agents.hermes.apiKey })).status).toBe(403);
    expect((await read(0, {})).status).toBe(401);
    for (const wrong of [-1, 'x']) expect((await read(wrong)).status).toBe(400);
    const { body } = await request(app).get(`/api/e2e/takeovers/${old.id}`).set(person);
    expect(body).toMatchObject({
      project: { id: old.id, name: 'Old' }, takenOverBy: null, next: null,
      agents: [{ id: agents.hermes.id, name: 'Hermes' }, { id: agents.iris.id, name: 'Iris' }],
      tickets: [
        { id: ticket.id, agentId: agents.hermes.id, assigneeId: agents.iris.id, deletion: null, comments: [{ body: 'Old comment', agentId: agents.iris.id }] },
        { id: removed, deletion: { agentId: null, dependsOn: [], neededBy: [] } },
      ],
    });
    send(start());
    expect((await read(0)).body).toMatchObject({ takenOverBy: forge.projectId });
  });

  it('shows the latest version of drafts and diagrams, also of deleted tickets', async () => {
    const png = PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64');
    const drafts = service.htmlDrafts;
    const first = drafts.save(old.id, ticket.id, 'Screen', '<p>x</p>', agents.hermes.id);
    drafts.screenshot(old.id, ticket.id, first.id, 1, { png_base64: png, width: 390, height: 200, theme: 'dark' }, agents.hermes.id);
    drafts.save(old.id, ticket.id, 'Screen 2', '<p>y</p>', agents.iris.id, first.id, 1);
    const shot = drafts.screenshot(old.id, ticket.id, first.id, 2, { png_base64: png, width: 390, height: 200, theme: 'light' }, agents.hermes.id);
    drafts.review(old.id, ticket.id, first.id, 2, 'needs_changes', 'Fine', [shot.id], true, agents.hermes.id);
    drafts.approve(old.id, ticket.id, first.id, 2);
    const flow = { lanes: [{ id: 'l', name: 'User' }], nodes: [{ id: 's', type: 'start', lane: 'l', label: 'Go' }, { id: 'e', type: 'end', lane: 'l', label: 'End' }], flows: [{ from: 's', to: 'e' }] };
    const gone = service.createTicket(old.id, 'Gone').id;
    const diagram = service.processDiagrams.save(old.id, gone, 'Flow', flow, agents.hermes.id);
    const second = drafts.save(old.id, gone, 'Of a deleted ticket', '<p>z</p>', agents.hermes.id);
    service.deleteTicket(old.id, gone);

    const { tickets } = (await read(0)).body as TakeoverSource;
    const of = (id: string): TakeoverSource['tickets'][number] | undefined => tickets.find((each) => each.id === id);
    expect(of(ticket.id)?.drafts).toEqual([{
      id: first.id, version: 2, title: 'Screen 2', agentId: agents.iris.id, createdAt: expect.any(String) as string, approvedAt: expect.any(String) as string,
      review: expect.objectContaining({ status: 'needs_changes', findings: 'Fine' }) as unknown, screenshots: [shot],
    }]);
    expect(of(gone)?.diagrams).toMatchObject([{ id: diagram.id, version: 1, title: 'Flow', nodes: [{ id: 's', ref: 'S1' }, { id: 'e', ref: 'S2' }], flows: [{ ref: 'F1' }] }]);

    const file = (route: string, headers: object = person): request.Test => request(app).get(`/api/e2e/takeovers/${old.id}/drafts/${route}`).set(headers);
    expect((await file(`${first.id}/2`)).body).toEqual({ html: '<p>y</p>' });
    expect((await file(`${second.id}/1`)).body).toEqual({ html: '<p>z</p>' });
    expect((await file(`${first.id}/2/screenshots/${shot.id}`)).body).toEqual({ png_base64: png });
    for (const wrong of [`${first.id}/3`, `${first.id}/x`, 'unknown/1', `${first.id}/1/screenshots/${shot.id}`]) expect((await file(wrong)).status).toBe(404);
    expect((await file(`${first.id}/2`, { 'X-Api-Key': agents.hermes.apiKey })).status).toBe(403);
    // An earlier version, to compare a copy with it
    const version = (route: string, project = old.id, headers: object = person): request.Test => request(app).get(`/api/e2e/takeovers/${project}/versions/${route}`).set(headers);
    expect((await version(`${first.id}/2`)).body).toEqual({ drafts: of(ticket.id)?.drafts.filter(({ id }) => id === first.id), diagrams: [] });
    expect((await version(`${first.id}/1`)).body).toMatchObject({ drafts: [{ id: first.id, version: 1, title: 'Screen', review: null, screenshots: [{ theme: 'dark' }] }], diagrams: [] });
    expect((await version(`${diagram.id}/1`)).body).toEqual({ drafts: [], diagrams: of(gone)?.diagrams });
    for (const wrong of [`${first.id}/3`, `${diagram.id}/x`, 'unknown/1']) expect((await version(wrong)).status).toBe(404);
    expect((await version(`${first.id}/2`, other.id)).status).toBe(404);
    expect((await version(`${first.id}/2`, old.id, { 'X-Api-Key': agents.hermes.apiKey })).status).toBe(403);
    // A draft of another project is not part of this takeover
    expect((await request(app).get(`/api/e2e/takeovers/${other.id}/drafts/${first.id}/2`).set(person)).status).toBe(404);
  });

  it('lists the projects and the agents that can be chosen, for people only', async () => {
    const get = (route: string, headers: object = person): request.Test => request(app).get(`/api/e2e/${route}`).set(headers);
    for (const route of ['takeovers', 'agents']) expect((await get(route, { 'X-Api-Key': agents.hermes.apiKey })).status).toBe(403);
    send(start());
    service.deactivateAgent(agents.iris.id);
    expect((await get('takeovers')).body).toEqual(expect.arrayContaining([
      { id: old.id, name: 'Old', takenOver: { projectId: forge.projectId, status: 'running' } }, { id: other.id, name: other.name },
    ]));
    expect((await get('agents')).body).toEqual([{ id: agents.hermes.id, name: 'Hermes', paired: false }]);
  });

  it('delivers a large project in parts', () => {
    const large = Array.from({ length: 3 }, (_, index) => service.createTicket(old.id, `Large ${String(index)}`, 'x'.repeat(2_500_000)).id);
    const seen: string[] = [];
    const parts: TakeoverSource[] = [];
    for (let from: number | null = 0; from !== null;) {
      const part: TakeoverSource & { next: number | null } = service.getTakeoverSource(old.id, from);
      parts.push(part);
      seen.push(...part.tickets.map(({ id }) => id));
      from = part.next;
    }
    expect(parts).toHaveLength(3);
    expect(seen.sort()).toEqual([ticket.id, removed, ...large].sort());
  });

  it('knows which dependencies ended with a deletion', () => {
    const [base, middle, top] = ['Base', 'Middle', 'Top'].map((title) => service.createTicket(old.id, title).id) as [string, string, string];
    service.updateTicket(old.id, middle, { dependsOn: [base, ticket.id] });
    service.updateTicket(old.id, top, { dependsOn: [middle] });
    service.deleteTicket(old.id, middle, agents.iris.id);
    const { deletion } = service.getTakeoverSource(old.id, 0).tickets.find(({ id }) => id === middle) ?? {};
    expect(deletion).toMatchObject({ agentId: agents.iris.id, neededBy: [top] });
    expect([...deletion?.dependsOn ?? []].sort()).toEqual([base, ticket.id].sort());
  });
});
