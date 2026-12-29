import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PNG } from 'pngjs';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { entryHash, type Entry } from '../../src/e2e/entry.js';
import { checkAssignee, versionIdOf } from '../src/expected.js';
import { boardTools, createMcpServer } from '../src/mcp.js';
import { Workspace, type Project } from '../src/project.js';
import { LocalUi } from '../src/ui.js';
import { openDoor, TestServer } from './server.js';

// Several clients with real keys, next to all other tests
vi.setConfig({ testTimeout: 60_000 });

let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let iris: Workspace;
let project: Project;
let target: { project_id: string; ticket_id: string };
let version: string;
let asHermes: Call;
let asIris: Call;
const clients: Client[] = [];

type Args = Record<string, unknown>;
type Call = (tool: string, args?: Args) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Refusal { text: string; present: any } // eslint-disable-line @typescript-eslint/no-explicit-any

async function connect(workspace: Workspace): Promise<Call> {
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([createMcpServer(workspace).connect(far), client.connect(near)]);
  clients.push(client);
  return async (name, args = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: name === 'batch' ? args : { ...target, ...args } }) as { content: { text: string }[]; isError?: boolean };
    if (isError === true) throw new Error(content[0]?.text);
    return JSON.parse(content[0]?.text ?? '');
  };
}
const read = (text: string): Refusal => {
  expect(text).toMatch(/^version_conflict: /);
  return { text, present: JSON.parse(text.split('Present state: ')[1] ?? '') };
};
const refusal = async (call: Call, tool: string, args: Args = {}): Promise<Refusal> => read(await call(tool, args).then((value) => { throw new Error(`Not refused: ${JSON.stringify(value)}`); }, (error: unknown) => (error as Error).message));
const batch = async (call: Call, ...operations: [string, Args?][]): Promise<any[]> => // eslint-disable-line @typescript-eslint/no-explicit-any
  call('batch', { operations: operations.map(([op, args]) => ({ op, args: { ...target, ...args } })) });
/** The connection breaks once the server has done the next write, so that the client cannot look either. */
async function loseAnswers(work: () => Promise<unknown>): Promise<void> {
  let isLost = false;
  server.tamper = (req, answer): unknown => {
    isLost ||= req.method === 'POST' && req.path.endsWith('/entries');
    return isLost ? null : answer;
  };
  await expect(work()).rejects.toThrow();
  server.tamper = undefined;
}
/** What the entry this many places after `version` is called. */
const later = async (places: number, id = target.ticket_id): Promise<string> => {
  const seq = Number(version.split('-')[0]) + places;
  return versionIdOf({ seq, hash: entryHash((await iris.open(project.id)).entries[seq - 1] as Entry) }, 'ticket', id);
};
const newestDiagram = async (id: string): Promise<string> => (await asIris('list_process_diagrams')).find((diagram: { id: string }) => diagram.id === id).version_id;
const FLOW = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', lane: 'user', label: 'Open' }, { id: 'b', type: 'end', lane: 'user', label: 'Done' }], flows: [{ from: 'a', to: 'b' }] };

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  [hermes, iris] = [await server.agent(owner, 'Hermes', [project.id]), await server.agent(owner, 'Iris', [project.id])];
  const ticketId = await project.createTicket({ title: 'One', description: 'Text' });
  target = { project_id: project.id, ticket_id: ticketId };
  [asHermes, asIris] = [await connect(hermes), await connect(iris)];
  version = (await asHermes('get_ticket')).version_id;
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await server.stop();
});

describe('a ticket that somebody else has changed since it was read', () => {
  beforeEach(async () => { await asIris('update_ticket', { title: 'By Iris', expected_version: version }); });

  it('is not overwritten, also when the client has fetched the change', async () => {
    const { present } = await refusal(asHermes, 'update_ticket', { title: 'By Hermes', expected_version: version });
    expect(present).toMatchObject({ fields: ['title'], ticket: { title: 'By Iris', version_id: await later(1) } });
    // Whoever has read the new one in the meantime still names the old one
    await asHermes('get_ticket');
    await refusal(asHermes, 'update_ticket', { title: 'By Hermes', expected_version: version });
    // Another field is not in the way, but it needs a version as well
    expect((await refusal(asHermes, 'update_ticket', { description: 'New' })).text).toContain('has to be the');
    expect(await asHermes('update_ticket', { description: 'New', expected_version: version })).toMatchObject({ title: 'By Iris', description: 'New' });
    expect(await asHermes('update_ticket', { title: 'By Hermes', expected_version: present.ticket.version_id })).toMatchObject({ title: 'By Hermes', description: 'New' });
  });

  it('is not overwritten when reading and writing happen at once', async () => {
    const [, written] = await Promise.allSettled([asHermes('get_ticket'), asHermes('update_ticket', { title: 'By Hermes', expected_version: version }), asHermes('get_ticket')]);
    expect(written).toMatchObject({ status: 'rejected' });
    expect((await asHermes('get_ticket')).title).toBe('By Iris');
  });

  it('is not deleted', async () => {
    await asIris('add_comment', { body: 'Important' });
    await asIris('save_html_draft', { title: 'Screen', html: '<p>x</p>' });
    const { present } = await refusal(asHermes, 'delete_ticket', { expected_version: version });
    expect(present.changes).toMatchObject([{ field: 'title', value: 'By Iris', agentId: iris.identity.agentId }, { field: 'comment', value: 'Important' }, { field: 'attachment', value: expect.stringContaining('Screen') }]);
    expect((await refusal(asHermes, 'delete_ticket')).present).not.toHaveProperty('changes');
    // A comment alone is enough
    await asIris('add_comment', { body: 'Wait' });
    expect((await refusal(asHermes, 'delete_ticket', { expected_version: present.ticket.version_id })).present.changes).toMatchObject([{ value: 'Wait' }]);
    expect(await asHermes('delete_ticket', { expected_version: await later(4) })).toEqual({ deleted: true, id: target.ticket_id });
  });

  it('stops a whole batch, which names every conflict and the saved state only', async () => {
    const results = await batch(asHermes, ['update_ticket', { description: 'Mine', expected_version: version }], ['update_ticket', { title: 'By Hermes', expected_version: version }], ['delete_ticket', { expected_version: version }], ['add_comment', { body: 'Hi' }]);
    expect(results.map(({ ok }) => ok)).toEqual([false, false, false, false]);
    for (const index of [1, 2]) expect(read(results[index].error).present.ticket).toMatchObject({ title: 'By Iris', description: 'Text', version_id: await later(1) });
    for (const index of [0, 3]) expect(results[index].error).toMatch(/#1 \(update_ticket\) failed/);
    expect(await asHermes('get_ticket')).toMatchObject({ description: 'Text', commentCount: 0, version_id: await later(1) });
    const again = await batch(asHermes, ['update_ticket', { title: 'By Hermes', expected_version: await later(1) }], ['delete_ticket', { expected_version: await later(1) }]);
    expect(again.map(({ ok }) => ok)).toEqual([true, true]);
  });

  it('gets the present state for a version that does not exist here, or is none', async () => {
    const [seq, hash = ''] = version.split('-');
    for (const unknown of [`99-${hash}`, `${String(seq)}-${'0'.repeat(16)}`, `0-${hash}`]) {
      const { text, present } = await refusal(asHermes, 'update_ticket', { description: 'x', expected_version: unknown });
      expect(text).toMatch(/does not exist here/);
      expect(present).toMatchObject({ fields: ['description'], ticket: { description: 'Text', version_id: await later(1) } });
      expect((await refusal(asHermes, 'delete_ticket', { expected_version: unknown })).present).not.toHaveProperty('changes');
    }
    for (const wrong of [String(seq), `${String(seq)}-${hash.slice(0, 15)}`, 'x']) expect((await refusal(asHermes, 'update_ticket', { title: 'x', expected_version: wrong })).text).toMatch(/has to be the `version_id`/);
  });

  it('belongs to one object, also if an entry has changed several', async () => {
    const other = await asIris('create_ticket', { title: 'Other', description: 'Unread' });
    const [first, second, draft, diagram] = await batch(asIris, ['update_ticket', { title: 'A', expected_version: await later(2) }], ['update_ticket', { ticket_id: other.id, title: 'B', expected_version: other.version_id }],
      ['save_html_draft', { ticket_id: other.id, title: 'Screen', html: 'One' }], ['save_process_diagram', { ticket_id: other.id, title: 'Flow', ...FLOW }]);
    const ids = [first, draft, diagram].map(({ result }) => result.version_id as string);
    expect(new Set(ids.map((id) => id.split('-')[0])).size).toBe(1);
    expect(new Set(ids).size).toBe(3);
    expect(second.result).toMatchObject({ title: 'B' });
    for (const wrong of ids) {
      for (const [tool, args] of [['update_ticket', { description: 'Mine' }], ['delete_ticket', {}]] as const) {
        const { text, present } = await refusal(asHermes, tool, { ...args, ticket_id: other.id, expected_version: wrong });
        expect(text).toMatch(/belongs to something else/);
        expect(present.ticket).toMatchObject({ title: 'B', description: 'Unread' });
      }
    }
    const { version: number, id } = diagram.result;
    expect((await refusal(asHermes, 'delete_process_diagram', { ticket_id: other.id, diagram_id: id, expected_version: ids[1] })).present).toMatchObject({ version: number, version_id: ids[2] });
    await asHermes('update_ticket', { title: 'Mine', expected_version: ids[0] });
    await asHermes('save_html_draft', { ticket_id: other.id, title: 'Screen', html: 'Two', draft_id: draft.result.id, expected_version: ids[1] });
    await asHermes('delete_process_diagram', { ticket_id: other.id, diagram_id: id, expected_version: ids[2] });
  });

  it('is not known from before it was created', async () => {
    const { id } = await asIris('create_ticket', { title: 'New', description: 'Unread' });
    for (const [tool, args] of [['update_ticket', { description: 'x' }], ['delete_ticket', {}]] as const) {
      const { text, present } = await refusal(asHermes, tool, { ...args, ticket_id: id, expected_version: await later(1, id) });
      expect(text).toMatch(/has to be the `version_id`/);
      expect(present.ticket.description).toBe('Unread');
    }
    await asHermes('delete_ticket', { ticket_id: id, expected_version: await later(2, id) });
  });

  it('has to be read itself, because a list leaves out the content', async () => {
    const draft = await asHermes('save_html_draft', { title: 'Screen', html: 'One' });
    const lists = [(await asHermes('list_tickets')).data, await asHermes('list_html_drafts'), ...(await batch(asHermes, ['list_html_drafts'], ['add_comment', { body: 'Hi' }])).slice(0, 1).map(({ result }) => result)];
    for (const [first] of lists) expect(Object.keys(first).filter((name) => name.startsWith('version_') || ['description', 'html'].includes(name))).toEqual([]);
    expect((await asHermes('get_html_draft', { draft_id: draft.id, version: 1 })).version_id).toBe(draft.version_id);
  });
});

describe('ordinary work', () => {
  it('moves, assigns and comments without a version and names what was there before', async () => {
    const { agentId } = iris.identity;
    expect(await asHermes('move_ticket', { column: 'in_progress' })).toMatchObject({ column: 'in_progress', previous: { column: 'concept_backlog' } });
    expect(await asHermes('move_ticket', { column: 'in_progress' })).toMatchObject({ column: 'in_progress', repeated: true });
    expect(await asHermes('move_ticket', { column: 'in_progress' })).not.toHaveProperty('previous');
    expect(await asHermes('assign_ticket', { assignee_id: agentId })).toMatchObject({ previous: { assigneeId: null } });
    // Taken from somebody else only with a version, and by whoever has it at any time
    const { present } = await refusal(asHermes, 'assign_ticket', {});
    expect(present).toMatchObject({ fields: ['assigneeId'], ticket: { assigneeId: agentId } });
    await refusal(asHermes, 'assign_ticket', { assignee_id: hermes.identity.agentId });
    expect(await asHermes('assign_ticket', { assignee_id: hermes.identity.agentId, expected_version: present.ticket.version_id })).toMatchObject({ previous: { assigneeId: agentId } });
    expect(await asHermes('assign_ticket', {})).toMatchObject({ assigneeId: null, previous: { assigneeId: hermes.identity.agentId } });
    expect(await asHermes('assign_ticket', {})).toMatchObject({ repeated: true });
    expect(await asHermes('add_comment', { body: 'Hi' })).toMatchObject({ body: 'Hi', previous: { commentCount: 0 } });
    // Whoever names a version wants it checked
    expect(await asIris('move_ticket', { column: 'done', expected_version: version })).toMatchObject({ column: 'done', previous: { column: 'in_progress' } });
    expect(await asHermes('update_ticket', { column: 'backlog' })).toMatchObject({ column: 'backlog' });
    expect((await refusal(asIris, 'assign_ticket', { assignee_id: agentId, expected_version: version })).present.fields).toEqual(['assigneeId']);
    await refusal(asIris, 'add_comment', { body: 'Yes', expected_version: version });
  });

  it('gives a free ticket to one of two agents who take it at once', async () => {
    const take = (call: Call, { identity }: Workspace): Promise<unknown> => call('assign_ticket', { assignee_id: identity.agentId });
    const results = await Promise.allSettled([take(asHermes, hermes), take(asIris, iris)]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const isHermes = results[0].status === 'fulfilled';
    const winner = (isHermes ? hermes : iris).identity.agentId;
    const { reason } = results.find(({ status }) => status === 'rejected') as PromiseRejectedResult;
    expect(read((reason as Error).message).present.ticket.assigneeId).toBe(winner);
    expect((await asHermes('get_ticket')).assigneeId).toBe(winner);
    const [again] = await batch(isHermes ? asIris : asHermes, ['assign_ticket', { assignee_id: (isHermes ? iris : hermes).identity.agentId }]);
    expect(read(again.error).present.ticket.assigneeId).toBe(winner);
  });

  it('checks again on the newest state if somebody was faster between the check and the server', async () => {
    const theirs = await iris.open(project.id);
    const opened = await hermes.open(project.id);
    let runs = 0;
    const check = checkAssignee(opened, undefined, hermes.identity.agentId);
    await expect(opened.together(async (staged) => {
      // Hermes has found it free. Now Iris takes it, before anything arrives at the server
      if (++runs === 1) await theirs.updateTicket(target.ticket_id, { assignee: iris.identity.agentId });
      await staged.updateTicket(target.ticket_id, { assignee: hermes.identity.agentId }, check);
    })).rejects.toThrow(/^version_conflict/);
    expect(runs).toBe(2);
    expect((await asHermes('get_ticket')).assigneeId).toBe(iris.identity.agentId);
  });

  it('needs no version for what the same batch has created, and own steps are no conflict', async () => {
    const id = (await asHermes('create_ticket', { title: 'Other' })).id as string;
    const results = await batch(asHermes, ['update_ticket', { title: 'A', expected_version: version }], ['update_ticket', { title: 'B', expected_version: version }], ['add_comment', { body: 'Hi' }], ['delete_ticket', { expected_version: version }],
      ['update_ticket', { ticket_id: id, title: 'No version' }]);
    expect(results.map(({ ok }) => ok)).toEqual([false, false, false, false, false]);
    expect(results[4].error).toMatch(/^version_conflict.*has to be the `version_id`/);
    const listed = await asHermes('get_ticket', { ticket_id: id });
    expect((await batch(asHermes, ['update_ticket', { ticket_id: id, title: 'A', expected_version: listed.version_id }], ['update_ticket', { ticket_id: id, title: 'B', expected_version: listed.version_id }], ['delete_ticket', { ticket_id: id, expected_version: listed.version_id }])).map(({ ok }) => ok)).toEqual([true, true, true]);

    const { id: diagram, version_id: first } = await asHermes('save_process_diagram', { title: 'Flow', ...FLOW });
    const [, second] = await batch(asHermes, ['save_process_diagram', { title: 'Better', ...FLOW, diagram_id: diagram, expected_version: first }], ['delete_process_diagram', { diagram_id: diagram, expected_version: first }]);
    // The format allows one step per draft or diagram in an entry. That is no conflict with somebody else
    expect(second.error).toMatch(/^This was saved earlier in the same batch/);
  });

  it('names versions in the answers of a batch that exist once it is saved', async () => {
    const [created, listed, diagram] = await batch(asHermes, ['create_ticket', { title: 'New' }], ['list_tickets'], ['save_process_diagram', { title: 'Flow', ...FLOW }]);
    const { id: ticketId, version_id: id } = created.result as { id: string; version_id: string };
    expect(Object.fromEntries(listed.result.data.map((ticket: { id: string; version_id?: string }) => [ticket.id, ticket.version_id]))).toEqual({ [ticketId]: undefined, [target.ticket_id]: undefined });
    expect(diagram.result).toMatchObject({ version: 1, version_id: await newestDiagram(diagram.result.id) });
    expect(id).toBe((await asHermes('get_ticket', { ticket_id: ticketId })).version_id);
    await asHermes('update_ticket', { ticket_id: ticketId, title: 'Newer', expected_version: id });
    await asHermes('delete_process_diagram', { diagram_id: diagram.result.id, expected_version: diagram.result.version_id });
  });

  it('names no version for a state that a later step of the batch has changed', async () => {
    const draft = await asHermes('save_html_draft', { title: 'Screen', html: 'One' });
    const other = await asHermes('create_ticket', { title: 'Other' });
    const { version_id: before } = await asHermes('update_ticket', { depends_on: [other.id], expected_version: (await asHermes('get_ticket')).version_id });
    const results = await batch(asHermes, ['get_ticket'], ['move_ticket', { ticket_id: other.id, column: 'done' }], ['get_ticket'], ['move_ticket', { column: 'in_progress' }], ['get_ticket'], ['get_html_draft', { draft_id: draft.id, version: 1 }],
      ['update_ticket', { title: 'Mine', expected_version: before }], ['get_ticket'], ['save_html_draft', { title: 'Screen', html: 'Two', draft_id: draft.id, expected_version: draft.version_id }]);
    expect(results.filter(({ ok }) => !ok)).toEqual([]);
    const all = results.map(({ result }) => (Array.isArray(result) ? result[0] : result));
    for (const index of [0, 2, 3, 4, 5, 6, 7]) {
      expect(all[index]).not.toHaveProperty('version_id');
      expect(all[index].version_note).toMatch(/Read it again/);
    }
    expect(all[4]).toMatchObject({ title: 'One', column: 'in_progress' });
    await asHermes('update_ticket', { ticket_id: other.id, title: 'Newer', expected_version: all[1].version_id });

    const [, , last] = await batch(asHermes, ['move_ticket', { column: 'done' }], ['get_ticket'], ['update_ticket', { title: 'Last', expected_version: (await asHermes('get_ticket')).version_id }]);
    await asHermes('update_ticket', { title: 'Next', expected_version: last.result.version_id });
    // Deleting another ticket changes this one as well
    const [shown] = await batch(asHermes, ['get_ticket'], ['delete_ticket', { ticket_id: other.id, expected_version: (await asHermes('get_ticket', { ticket_id: other.id })).version_id }]);
    expect(shown.result).not.toHaveProperty('version_id');
    expect(shown.result.dependsOn).toEqual([other.id]);
  });

  it('lets the steps of one batch change and delete what it has created', async () => {
    const opened = await hermes.open(project.id);
    await opened.together(async (staged) => {
      const tools = boardTools(hermes, () => Promise.resolve(staged));
      const run = async (tool: string, args: Args): Promise<{ id: string }> => await tools[tool]?.run({ ...target, ...args }) as { id: string };
      const { id: ticket_id } = await run('create_ticket', { title: 'New' }); // eslint-disable-line @typescript-eslint/naming-convention
      expect(await run('update_ticket', { ticket_id, title: 'Better' })).toMatchObject({ title: 'Better' });
      const { id } = await run('save_process_diagram', { ticket_id, title: 'Flow', ...FLOW });
      await expect(run('delete_process_diagram', { ticket_id, diagram_id: id })).rejects.toThrow(/^This was saved earlier/);
      expect(await run('delete_ticket', { ticket_id })).toEqual({ deleted: true, id: ticket_id });
    });
    expect((await asHermes('list_tickets')).total).toBe(1);
  });
});

describe('drafts and process diagrams', () => {
  it('keep a newer version, whatever the session has read since', async () => {
    const { id } = await asHermes('save_process_diagram', { title: 'Flow', ...FLOW });
    let seen = '';
    for (const number of [1, 2, 3]) {
      seen = await newestDiagram(id);
      await asIris('save_process_diagram', { title: `Flow ${String(number)}`, ...FLOW, diagram_id: id, expected_version: seen });
    }
    await asHermes('list_process_diagrams');
    // The number is only for reading
    for (const args of [{ expected_version: seen }, { expected_version: 4 }, { expected_version: `4-${'0'.repeat(16)}` }, {}]) {
      expect((await refusal(asHermes, 'delete_process_diagram', { diagram_id: id, ...args })).present).toMatchObject({ version: 4, title: 'Flow 3' });
      const [result] = await batch(asHermes, ['delete_process_diagram', { diagram_id: id, ...args }]);
      expect(read(result.error).present.version).toBe(4);
      await refusal(asHermes, 'save_process_diagram', { title: 'Mine', ...FLOW, diagram_id: id, ...args });
    }
    expect(await asHermes('list_process_diagrams')).toHaveLength(4);
    expect(await asHermes('delete_process_diagram', { diagram_id: id, expected_version: await newestDiagram(id) })).toEqual({ deleted: true, id, versions: 4 });
    await expect(asHermes('delete_process_diagram', { diagram_id: 'unknown', expected_version: version })).rejects.toThrow(/not found/);
    await expect(asHermes('save_process_diagram', { title: 'x', ...FLOW, diagram_id: id, expected_version: version })).rejects.toThrow(/not found/);
  });
});

describe('after a restored backup', () => {
  /** What the server had before entry `seq`, with clients that begin again. */
  async function restore(seq: number): Promise<void> {
    const { db } = server.db as unknown as { db: { prepare: (sql: string) => { run: (seq: number) => void } } };
    for (const table of ['sealed_blocks', 'sealed_entries']) db.prepare(`DELETE FROM ${table} WHERE seq >= ?`).run(seq);
    (server.service.e2e as unknown as { states: Map<string, unknown> }).states.clear();
    for (const { store } of [hermes, iris]) store.remove(`projects/${project.id}.chain`);
    [hermes, iris] = [new Workspace(hermes.identity, hermes.store), new Workspace(iris.identity, iris.store)];
    [asHermes, asIris] = [await connect(hermes), await connect(iris)];
  }

  it('the same number does not stand for other content', async () => {
    const diagram = await asIris('save_process_diagram', { title: 'Flow', ...FLOW });
    const lostDiagram = await asIris('save_process_diagram', { title: 'Lost', ...FLOW, diagram_id: diagram.id, expected_version: diagram.version_id });
    const lost = await asIris('update_ticket', { title: 'Lost', expected_version: version });
    await restore(Number(lostDiagram.version_id.split('-')[0]));
    const newDiagram = await asIris('save_process_diagram', { title: 'Other', ...FLOW, diagram_id: diagram.id, expected_version: diagram.version_id });
    const other = await asIris('update_ticket', { title: 'Other', expected_version: version });

    const numberOf = (answer: { version_id: string }): string => answer.version_id.split('-')[0] ?? '';
    expect([numberOf(other), numberOf(newDiagram), newDiagram.version]).toEqual([numberOf(lost), numberOf(lostDiagram), lostDiagram.version]);
    const { text, present } = await refusal(asHermes, 'update_ticket', { title: 'Mine', expected_version: lost.version_id });
    expect(text).toMatch(/Perhaps a backup was restored/);
    expect(present.ticket).toMatchObject({ title: 'Other', version_id: other.version_id });
    await refusal(asHermes, 'delete_ticket', { expected_version: lost.version_id });
    for (const [tool, args] of [['delete_process_diagram', {}], ['save_process_diagram', { title: 'Mine', ...FLOW }]] as const) {
      const refused = await refusal(asHermes, tool, { ...args, diagram_id: diagram.id, expected_version: lostDiagram.version_id });
      expect(refused.text).toMatch(/Perhaps a backup was restored/);
      expect(refused.present).toMatchObject({ title: 'Other', version: 2, version_id: newDiagram.version_id });
    }
    await asHermes('update_ticket', { title: 'Mine', expected_version: other.version_id });
  });

  it('a screenshot, a review and an approval count only for the draft that was looked at', async () => {
    const png = PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64');
    const image = { png_base64: png, width: 390, height: 200, theme: 'light' };
    const first = await asIris('save_html_draft', { title: 'Screen', html: 'One' });
    const lost = await asIris('save_html_draft', { title: 'Screen', html: 'Lost', draft_id: first.id, expected_version: first.version_id });
    await restore(Number(lost.version_id.split('-')[0]));
    const other = await asIris('save_html_draft', { title: 'Screen', html: 'Other', draft_id: first.id, expected_version: first.version_id });
    expect([other.version, other.version_id.split('-')[0]]).toEqual([lost.version, lost.version_id.split('-')[0]]);
    const seen = { draft_id: first.id, version: 2 };
    const shot = await asIris('add_draft_screenshot', { ...seen, ...image, expected_version: other.version_id });
    const review = { ...seen, status: 'needs_changes', findings: 'x', screenshot_ids: [shot.id], visually_inspected: true };
    for (const [tool, args] of [['add_draft_screenshot', { ...seen, ...image }], ['review_html_draft', review]] as const) {
      const { text, present } = await refusal(asHermes, tool, { ...args, expected_version: lost.version_id });
      expect(text).toMatch(/Perhaps a backup was restored/);
      expect(present).toMatchObject({ html: 'Other', version: 2, version_id: other.version_id, review: null });
      expect((await refusal(asHermes, tool, args)).text).toMatch(/has to be the `version_id`/);
      await asHermes(tool, { ...args, expected_version: other.version_id });
    }

    const store = server.store('owner');
    store.remove(`projects/${project.id}.chain`);
    const root = path.resolve(import.meta.dirname, '../..');
    const ui = new LocalUi(openDoor(new Workspace(owner.identity, store)), { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' });
    const address = new URL(await ui.start());
    try {
      const post = async (route: string, body: object): Promise<{ status: number; body: unknown }> => {
        const response = await fetch(address.origin + route, { method: 'POST', headers: { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
      };
      await post('/api/local/door/unlock', {});
      const approve = (expected?: string): ReturnType<typeof post> => post(`/api/projects/${project.id}/tickets/${target.ticket_id}/drafts/${String(first.id)}/versions/2/approve`, { expected_version: expected });
      for (const wrong of [lost.version_id, undefined]) expect(await approve(wrong)).toMatchObject({ status: 409, body: { code: 'version_conflict', present: { version_id: other.version_id, approvedAt: null } } });
      expect(await approve(other.version_id)).toMatchObject({ status: 200, body: { approvedAt: expect.any(String) } });
    } finally {
      await ui.stop();
    }
  });
});

describe('a call that is repeated because its answer got lost', () => {
  it('is done and no conflict with the own change', async () => {
    const changes: [string, Args, Args][] = [
      ['update_ticket', { title: 'Mine', expected_version: version }, { title: 'Mine' }],
      ['move_ticket', { column: 'in_progress', expected_version: version }, { column: 'in_progress' }],
      ['assign_ticket', { assignee_id: hermes.identity.agentId, expected_version: version }, { assigneeId: hermes.identity.agentId }],
      ['add_comment', { body: 'Once', }, { body: 'Once' }],
    ];
    for (const [tool, args, result] of changes) {
      await loseAnswers(() => asHermes(tool, args));
      const repeated = await asHermes(tool, args);
      expect(repeated).toMatchObject({ result, repeated: true });
      expect(repeated).not.toHaveProperty('previous');
    }
    expect(await asHermes('get_comments')).toHaveLength(1);

    const draft = await asHermes('save_html_draft', { title: 'Screen', html: 'One' });
    const diagram = await asHermes('save_process_diagram', { title: 'Flow', ...FLOW });
    const saves: [string, Args][] = [
      ['save_html_draft', { title: 'Screen', html: 'Two', draft_id: draft.id, expected_version: draft.version_id }],
      ['save_process_diagram', { title: 'Flow 2', ...FLOW, diagram_id: diagram.id, expected_version: diagram.version_id }],
    ];
    for (const [tool, args] of saves) {
      await loseAnswers(() => asHermes(tool, args));
      expect(await asHermes(tool, args)).toMatchObject({ result: { version: 2 }, repeated: true });
      await refusal(asHermes, tool, args);
      await refusal(asHermes, tool, { ...args, title: 'Something else' });
      await refusal(asIris, tool, args);
    }
    const remove = { diagram_id: diagram.id, expected_version: await newestDiagram(diagram.id) };
    await loseAnswers(() => asHermes('delete_process_diagram', remove));
    expect(await asHermes('delete_process_diagram', remove)).toMatchObject({ result: { deleted: true, id: diagram.id }, repeated: true });
    await expect(asIris('delete_process_diagram', remove)).rejects.toThrow(/not found/);

    const last = { expected_version: (await asHermes('get_ticket')).version_id as string };
    await loseAnswers(() => asHermes('delete_ticket', last));
    expect(await asHermes('delete_ticket', last)).toMatchObject({ result: { deleted: true, id: target.ticket_id }, repeated: true });
    await expect(asIris('delete_ticket', last)).rejects.toThrow(/not found/);
  });

  it('succeeds without a second change although somebody else has changed the same since', async () => {
    for (const run of [(args: Args): Promise<any> => asHermes('update_ticket', args), async (args: Args): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const [outcome] = await batch(asHermes, ['update_ticket', args]);
      if (outcome.ok === false) throw new Error(outcome.error as string);
      return outcome.repeated === true ? outcome : outcome.result;
    }]) {
      const args = { title: `Mine ${version}`, expected_version: version };
      await loseAnswers(() => run(args));
      const theirs = await asIris('update_ticket', { title: 'By Iris', expected_version: await later(1) });
      expect(await run(args)).toMatchObject({ result: { title: 'By Iris', version_id: theirs.version_id }, repeated: true });
      expect(await asIris('get_ticket')).toMatchObject({ title: 'By Iris', version_id: await later(2) });
      // Once answered, the same call is a new one
      await refusal((_tool, again) => run(again ?? {}), 'update_ticket', args);
      version = theirs.version_id;
    }
  });

  it('is carried out if it had not arrived, and only then checked', async () => {
    server.tamper = (req, answer): unknown => { if (req.method === 'POST' && req.path.endsWith('/entries')) server.cut(); return answer; };
    const append = server.service.e2e.append.bind(server.service.e2e);
    server.service.e2e.append = (): never => { throw new Error('Not reached'); };
    const args = { title: 'Mine', expected_version: version };
    await expect(asHermes('update_ticket', args)).rejects.toThrow();
    server.tamper = undefined;
    server.service.e2e.append = append;
    await asIris('update_ticket', { title: 'By Iris', expected_version: version });
    expect((await refusal(asHermes, 'update_ticket', args)).present.ticket.title).toBe('By Iris');
  });

  it('names what it has created, or only the id if that is gone', async () => {
    const calls: [string, Args, Args][] = [
      ['create_ticket', { title: 'Once' }, { title: 'Once' }],
      ['save_html_draft', { title: 'Screen', html: 'x' }, { title: 'Screen', version: 1 }],
      ['save_process_diagram', { title: 'Flow', ...FLOW }, { title: 'Flow', version: 1 }],
      ['add_comment', { body: 'Once' }, { body: 'Once' }],
    ];
    for (const [tool, args, result] of calls) {
      await loseAnswers(() => asHermes(tool, args));
      expect(await asHermes(tool, args)).toMatchObject({ result: { ...result, id: expect.any(String) }, repeated: true });
    }
    const rename = { name: 'Renamed', expected_version: (await asHermes('get_project')).version_id as string };
    await loseAnswers(() => asHermes('update_project', rename));
    expect(await asHermes('update_project', rename)).toMatchObject({ result: { name: 'Renamed', id: project.id, version_id: expect.any(String) }, repeated: true });
    expect((await asHermes('list_tickets')).total).toBe(2);
    expect((await asHermes('get_ticket')).commentCount).toBe(1);
    const lost: [string, Args][] = [['create_ticket', { title: 'A' }], ['create_ticket', { title: 'B' }], ['get_ticket', {}]];
    await loseAnswers(async () => { const [first] = await batch(asHermes, ...lost); if (first.ok === false) throw new Error(first.error as string); });
    expect(await batch(asHermes, ...lost)).toMatchObject([{ ok: true, repeated: true, result: { title: 'A' } }, { ok: true, repeated: true, result: { title: 'B' } }, { ok: true, result: { id: target.ticket_id } }]);
    expect((await asHermes('list_tickets')).total).toBe(4);

    await loseAnswers(() => asHermes('move_ticket', { column: 'done' }));
    await asIris('delete_ticket', { expected_version: (await asIris('get_ticket')).version_id });
    expect(await asHermes('move_ticket', { column: 'done' })).toMatchObject({ result: { id: target.ticket_id }, repeated: true });
  });

  it('is also done in a batch', async () => {
    const steps: [string, Args][] = [['update_ticket', { title: 'Mine', expected_version: version }], ['move_ticket', { column: 'done' }]];
    await loseAnswers(async () => { const [first] = await batch(asHermes, ...steps); if (first.ok === false) throw new Error(first.error as string); });
    expect(await batch(asHermes, ...steps)).toMatchObject([{ ok: true, repeated: true }, { ok: true, repeated: true }]);
  });
});
