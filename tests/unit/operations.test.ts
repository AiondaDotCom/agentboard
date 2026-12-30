import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { v7 } from 'uuid';
import { signCard } from '../../src/e2e/entry.js';
import { generateKeyPair } from '../../src/e2e/keys.js';
import { AgentboardDB } from '../../src/db/database.js';
import { EVENTS, PubSub, pubsub } from '../../src/graphql/pubsub.js';
import { BoardService } from '../../src/services/board.service.js';
import { OPERATION_LIFETIME } from '../../src/services/operations.js';
import { BATCH_OPS, type BatchOperationResult, type Ticket } from '../../src/types.js';

const SCREENSHOT = PNG.sync.write(new PNG({ width: 390, height: 800 })).toString('base64');

let dir: string;
let db: AgentboardDB;
let service: BoardService;
let agentId: string;
let projectId: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-operations-'));
  db = new AgentboardDB(path.join(dir, 'board.db'));
  service = new BoardService(db);
  agentId = db.createAgent('worker').id;
  projectId = service.createProject('Readable').id;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (op: string, args: object, ids: { operation_id?: unknown; object_id?: unknown } = {}, actor = agentId): BatchOperationResult =>
  service.executeBatch([{ op, args, ...('operation_id' in ids ? { data_set: db.restores.dataSet() } : {}), ...ids }], actor)[0] as BatchOperationResult;
const tickets = (): Ticket[] => service.getTicketsByProject(projectId, null, {}).data;
const newTicket = (title = 'One'): object => ({ project_id: projectId, title });
/** Every operation twice, as after a lost answer. */
const twice = (op: string, args: object, objectId?: string): [BatchOperationResult, BatchOperationResult] => {
  const ids = { operation_id: v7(), ...(objectId === undefined ? {} : { object_id: objectId }) };
  return [run(op, args, ids), run(op, args, ids)];
};

describe('repeated operations', () => {
  it('create a project, ticket and comment once, with the id of the client', () => {
    const [projectOf, ticketOf, commentOf] = [randomUUID(), randomUUID(), randomUUID()];
    const target = { project_id: projectId, ticket_id: ticketOf };
    const answers = [
      twice('create_project', { name: 'New' }, projectOf),
      twice('create_ticket', newTicket(), ticketOf),
      twice('add_comment', { ...target, body: 'Done' }, commentOf),
    ];
    for (const [index, [first, second]] of answers.entries()) {
      expect((first.result as { id: string }).id).toBe([projectOf, ticketOf, commentOf][index]);
      expect(first.repeated).toBeUndefined();
      expect(second).toMatchObject({ ok: true, repeated: true, result: { id: (first.result as { id: string }).id } });
    }
    expect(service.getAllProjects(null).filter(({ name }) => name === 'New')).toHaveLength(1);
    expect(tickets()).toHaveLength(1);
    expect(service.getCommentsByTicket(projectId, ticketOf, null)).toHaveLength(1);
  });

  it('answer with the current state after any other change', () => {
    const { id } = run('create_ticket', newTicket()).result as Ticket;
    const target = { project_id: projectId, ticket_id: id };
    const other = service.createProject('Other').id;
    const repeated = (op: string, args: object): unknown => {
      const [first, second] = twice(op, args);
      expect(first, op).toMatchObject({ ok: true });
      expect(second, op).toMatchObject({ ok: true, repeated: true });
      return second.result;
    };
    expect(repeated('update_project', { project_id: projectId, name: 'Renamed' })).toMatchObject({ name: 'Renamed' });
    expect(repeated('update_ticket', { ...target, title: 'Two' })).toMatchObject({ title: 'Two' });
    expect(repeated('move_ticket', { ...target, column: 'done' })).toMatchObject({ column: 'done' });
    expect(repeated('assign_ticket', { ...target, assignee_id: agentId })).toMatchObject({ assigneeId: agentId });

    const [saved, again] = twice('save_html_draft', { ...target, title: 'Draft', html: '<p>Hello</p>' });
    expect(again.result).toMatchObject({ id: (saved.result as { id: string }).id, version: 1 });
    const draft = { ...target, draft_id: (saved.result as { id: string }).id, version: 1 };
    const shot = repeated('add_draft_screenshot', { ...draft, png_base64: SCREENSHOT, width: 390, height: 800, theme: 'light' }) as { id: string } | undefined;
    expect(shot?.id).toMatch(/-/);
    expect(repeated('review_html_draft', { ...draft, status: 'needs_changes', findings: 'Too small', screenshot_ids: [shot?.id], visually_inspected: true })).toMatchObject({ reviewStatus: 'needs_changes' });
    expect(service.htmlDrafts.list(projectId, id)).toHaveLength(1);

    const diagram = { title: 'Flow', lanes: [{ id: 'a', name: 'User' }], nodes: [{ id: 's', type: 'start', label: 'Go', lane: 'a' }, { id: 'e', type: 'end', label: 'Stop', lane: 'a' }], flows: [{ from: 's', to: 'e' }] };
    const { id: diagramId } = repeated('save_process_diagram', { ...target, ...diagram }) as { id: string };
    expect(service.processDiagrams.list(projectId, id)).toHaveLength(1);
    expect(run('delete_process_diagram', { ...target, diagram_id: diagramId, expected_version: 2 })).toMatchObject({ ok: false });
    expect(repeated('delete_process_diagram', { ...target, diagram_id: diagramId, expected_version: 1 })).toEqual({ deleted: true });

    expect(repeated('move_ticket_to_project', { ...target, target_project_id: other })).toMatchObject({ id, projectId: other });
    expect(repeated('delete_ticket', { project_id: other, ticket_id: id })).toEqual({ deleted: true });
    expect(repeated('delete_project', { project_id: other })).toEqual({ deleted: true });
  });

  it('do not mark anything as read, and only name the id if the object is gone', () => {
    const ids = { operation_id: v7(), object_id: randomUUID() };
    run('create_ticket', newTicket(), ids);
    const read = vi.spyOn(pubsub, 'publish');
    run('create_ticket', newTicket(), ids);
    expect(read.mock.calls.filter(([event]) => event !== EVENTS.AUDIT_ADDED)).toEqual([]);
    service.deleteTicket(projectId, ids.object_id, null);
    expect(run('create_ticket', newTicket(), ids)).toMatchObject({ ok: true, repeated: true, result: { id: ids.object_id } });
    expect(tickets()).toEqual([]);
  });

  it('are judged again after a refusal, because nothing had happened', () => {
    const ids = { operation_id: v7(), object_id: randomUUID() };
    expect(run('create_ticket', { project_id: projectId, title: '' }, ids)).toMatchObject({ ok: false });
    expect(run('create_ticket', newTicket(), ids)).toMatchObject({ ok: true, result: { id: ids.object_id } });
  });

  it('Wiederholung mit anderer Anfrage: reads nothing else, and every repetition is in the audit log', () => {
    const target = run('create_ticket', newTicket('Mine')).result as Ticket;
    const secret = service.createTicket(projectId, 'Secret', 'Nobody has asked for this').id;
    const args = { project_id: projectId, ticket_id: target.id, title: 'Changed' };
    const ids = { operation_id: v7() };
    run('update_ticket', args, ids);
    for (const other of [{ ...args, ticket_id: secret }, { ...args, title: 'Something else' }]) {
      const answer = run('update_ticket', other, ids);
      expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('something else') as string });
      expect(JSON.stringify(answer)).not.toContain('Nobody has asked');
    }
    const repeats = (): string[] => service.getAuditEntriesByAgent(agentId, 100).filter(({ method }) => method === 'REPEAT').map(({ path: resource }) => resource);
    expect(repeats()).toEqual([]);
    // The order of the fields says nothing
    expect(run('update_ticket', { title: 'Changed', ticket_id: target.id, project_id: projectId }, ids)).toMatchObject({ repeated: true, result: { id: target.id } });
    expect(repeats()).toEqual([`update_ticket on ticket '${target.id}'`]);
  });

  it('Gekürzte Ticket-ID: stays with the ticket that was changed', () => {
    const [first, second] = ['11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000002'];
    run('create_ticket', newTicket('First'), { operation_id: v7(), object_id: first });
    const args = { project_id: projectId, ticket_id: '#11111111', title: 'Changed' };
    const ids = { operation_id: v7() };
    expect(run('update_ticket', args, ids)).toMatchObject({ ok: true, result: { id: first } });
    service.deleteTicket(projectId, first as string, null);
    run('create_ticket', newTicket('Second'), { operation_id: v7(), object_id: second });
    expect(run('update_ticket', args, ids).result).toEqual({ id: first });
  });

  it('belong to one agent and to one operation', () => {
    const ids = { operation_id: v7(), object_id: randomUUID() };
    run('create_ticket', newTicket(), ids);
    expect(run('add_comment', { project_id: projectId, ticket_id: ids.object_id, body: 'x' }, { operation_id: ids.operation_id })).toMatchObject({ ok: false, error: expect.stringContaining('something else') as string });
    expect(run('create_ticket', newTicket(), { ...ids, object_id: randomUUID() })).toMatchObject({ ok: false });
    const other = db.createAgent('other').id;
    expect(run('create_ticket', newTicket('Mine'), { operation_id: ids.operation_id }, other)).toMatchObject({ ok: true, result: { title: 'Mine' } });
  });

  it('never reuse an id, also not that of an encrypted project or of something deleted for good', () => {
    const encrypted = randomUUID();
    db.e2e.createProject(encrypted, signCard(encrypted, generateKeyPair()));
    const { id } = run('create_ticket', newTicket()).result as Ticket;
    for (const used of [projectId, id, encrypted]) expect(run('create_project', { name: 'Twin' }, { operation_id: v7(), object_id: used })).toMatchObject({ ok: false, error: 'This id is already in use' });
  });

  it('change nothing without an id, for a read or for a person', () => {
    expect(run('list_tickets', { project_id: projectId }, { operation_id: v7() })).toMatchObject({ ok: true });
    const ids = { operation_id: v7(), data_set: db.restores.dataSet() };
    service.executeBatch([{ op: 'create_ticket', args: newTicket(), ...ids }]);
    service.executeBatch([{ op: 'create_ticket', args: newTicket(), ...ids }], null);
    run('create_ticket', newTicket());
    expect(tickets()).toHaveLength(3);
  });
});

describe('notes about operations', () => {
  it('are saved together with the change or not at all, and events wait for both', () => {
    const published = vi.spyOn(pubsub, 'publish');
    vi.spyOn(db.operations, 'add').mockImplementationOnce(() => { throw new Error('Disk full'); });
    const heard: string[] = [];
    const emitter = (pubsub as unknown as { emitter: { emit: (event: string) => boolean } }).emitter;
    vi.spyOn(emitter, 'emit').mockImplementation((event) => { heard.push(event); return true; });
    const ids = { operation_id: v7(), object_id: randomUUID() };
    expect(run('create_ticket', newTicket(), ids)).toMatchObject({ ok: false, error: 'Disk full' });
    expect(published).toHaveBeenCalledWith(EVENTS.TICKET_CREATED, expect.anything());
    expect(heard).not.toContain(EVENTS.TICKET_CREATED);
    expect(tickets()).toEqual([]);
    run('create_ticket', newTicket(), ids);
    expect(heard).toContain(EVENTS.TICKET_CREATED);
  });

  it('hold no content and disappear after seven days', () => {
    run('create_ticket', newTicket('Top secret title'), { operation_id: v7(), object_id: randomUUID() });
    const raw = (db as unknown as { db: { prepare: (sql: string) => { all: () => object[] } } }).db;
    const notes = (): object[] => raw.prepare('SELECT * FROM operations').all();
    expect(notes()).toHaveLength(1);
    expect(JSON.stringify(notes())).not.toContain('secret');
    vi.useFakeTimers({ now: Date.now() + OPERATION_LIFETIME + 1000, toFake: ['Date'] });
    service.operations.removeExpired();
    expect(notes()).toEqual([]);
  });

  it('are missed after seven days, but the object still tells what happened', () => {
    const [live, deleted, purged, comment] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const old = v7({ msecs: Date.now() - OPERATION_LIFETIME - 1000 });
    for (const id of [live, deleted, purged]) run('create_ticket', newTicket(), { operation_id: v7(), object_id: id });
    run('add_comment', { project_id: projectId, ticket_id: deleted, body: 'x' }, { operation_id: v7(), object_id: comment });
    for (const id of [deleted, purged]) service.deleteTicket(projectId, id, null);
    const { deletionId } = service.getDeletedTickets(projectId).find(({ id }) => id === purged) as { deletionId: string };
    service.purgeTicket(projectId, purged, deletionId);
    const stateOf = (id?: string): unknown => {
      const { ok, code, object } = run('create_ticket', newTicket(), { operation_id: old, ...(id === undefined ? {} : { object_id: id }) });
      expect({ ok, code }).toEqual({ ok: false, code: 'operation_expired' });
      return object;
    };
    expect([live, deleted, purged, comment, projectId, randomUUID(), undefined].map(stateOf)).toEqual(['live', 'deleted', 'purged', 'deleted', 'live', 'unknown', 'unknown']);
    expect(tickets()).toHaveLength(1);
    expect(run('create_ticket', newTicket(), { operation_id: v7(), object_id: purged })).toMatchObject({ ok: false });
  });

  it('cover every operation that changes something', () => {
    const old = v7({ msecs: Date.now() - OPERATION_LIFETIME - 1000 });
    for (const op of BATCH_OPS.filter((name) => !/^(get|list)_/.test(name))) expect(run(op, {}, { operation_id: old }).code, op).toBe('operation_expired');
  });

  it('need valid ids, otherwise nothing of the list runs', () => {
    const good = v7();
    const refused = (ids: object, op = 'create_ticket'): void => {
      expect(() => service.executeBatch([{ op: 'create_ticket', args: newTicket() }, { op, args: newTicket(), data_set: 'x', ...ids }], agentId)).toThrow(/Operation #1/);
    };
    refused({ operation_id: 7 });
    refused({ operation_id: randomUUID() });
    refused({ operation_id: good, data_set: undefined });
    refused({ operation_id: good, data_set: 5 });
    refused({ object_id: randomUUID() });
    refused({ operation_id: good, object_id: 'short' });
    refused({ operation_id: good, object_id: 5 });
    refused({ operation_id: good, object_id: randomUUID() }, 'update_ticket');
    expect(() => service.executeBatch([1, 2].map(() => ({ op: 'create_ticket', args: newTicket(), operation_id: good, data_set: 'x' })), agentId)).toThrow(/used twice/);
    expect(tickets()).toEqual([]);
    expect(run('create_ticket', newTicket(), { operation_id: v7({ msecs: Date.now() + 60 * 60 * 1000 }) })).toMatchObject({ ok: false, error: expect.stringContaining('clock') as string });
  });
});

it('hands out events after the work, also from within', async () => {
  const bus = new PubSub();
  const events = bus.subscribe('A');
  expect(bus.afterwards(() => { bus.publish('A', { n: 1 }); return 'done'; })).toBe('done');
  expect(() => bus.afterwards(() => { bus.publish('A', { n: 2 }); throw new Error('No'); })).toThrow('No');
  bus.publish('A', { n: 3 });
  expect([(await events.next()).value, (await events.next()).value]).toEqual([{ n: 1 }, { n: 3 }]);
});

it('holds events of a part back until the whole has succeeded', async () => {
  const bus = new PubSub();
  const events = bus.subscribe('A');
  const publish = (n: number) => (): void => { bus.publish('A', { n }); };
  expect(() => bus.afterwards(() => { bus.afterwards(publish(1)); publish(2)(); throw new Error('No'); })).toThrow('No');
  bus.afterwards(() => {
    expect(() => bus.afterwards(() => { publish(3)(); throw new Error('Part'); })).toThrow('Part');
    bus.afterwards(publish(4));
    publish(5)();
  });
  expect([(await events.next()).value, (await events.next()).value]).toEqual([{ n: 4 }, { n: 5 }]);
});
