import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PNG } from 'pngjs';
import { EVENTS, pubsub } from '../../src/graphql/pubsub.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { ValidationError } from '../../src/services/errors.js';
import { approveDraft, deleteDiagram, saveDiagram, saveDraft } from '../src/attachments.js';
import { createMcpServer } from '../src/mcp.js';
import { PlainOperations, type Operation } from '../src/plain-operations.js';
import type { Project, Workspace } from '../src/project.js';
import { LocalUi } from '../src/ui.js';
import { submit } from './forge.js';
import { openDoor, TestServer } from './server.js';

/** Writing on what was read, repeating what got lost, and showing what is there. */

type Args = Record<string, unknown>;
type Call = (tool: string, args?: Args) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let iris: Workspace;
let project: Project;
let target: { project_id: string; ticket_id: string };
let asHermes: Call;
let asIris: Call;
const clients: Client[] = [];
const FLOW = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', lane: 'user', label: 'Open' }, { id: 'b', type: 'end', lane: 'user', label: 'Done' }], flows: [{ from: 'a', to: 'b' }] };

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
const refusal = async (work: Promise<unknown>): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const message = await work.then((value) => { throw new Error(`Not refused: ${JSON.stringify(value)}`); }, (error: unknown) => (error as Error).message);
  expect(message).toMatch(/^version_conflict: /);
  return JSON.parse(message.split('Present state: ')[1] ?? '');
};
/** The server saves, but from then on none of its answers arrives. */
async function losing(work: () => Promise<unknown>, end = '/entries'): Promise<void> {
  let isLost = false;
  server.tamper = (req, answer): unknown => { isLost ||= req.method === 'POST' && req.originalUrl.endsWith(end); return isLost ? null : answer; };
  await work();
  expect(isLost).toBe(true);
  server.tamper = undefined;
}
const versionOf = async (call: Call, args: Args = {}): Promise<string> => (await call('get_ticket', args)).version_id as string;

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  [hermes, iris] = [await server.agent(owner, 'Hermes', [project.id]), await server.agent(owner, 'Iris', [project.id])];
  target = { project_id: project.id, ticket_id: await project.createTicket({ title: 'One', description: 'Text' }) };
  [asHermes, asIris] = [await connect(hermes), await connect(iris)];
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.close();
  await server.stop();
});

describe('deleting a ticket', () => {
  it('Wiederhergestelltes Ticket: is refused after a deletion and a restore the agent has not seen', async () => {
    const version = await versionOf(asHermes);
    await asIris('delete_ticket', { expected_version: version });
    await project.sync();
    await project.restoreTicket(target.ticket_id);
    const { changes } = await refusal(asHermes('delete_ticket', { expected_version: version }));
    expect(changes).toMatchObject([{ field: 'deletion', value: 'deleted', agentId: iris.identity.agentId }, { field: 'deletion', value: 'restored', agentId: null }]);
  });

  it('Weggefallene Abhängigkeit: is refused after another ticket took a dependency with it', async () => {
    const other = await asIris('create_ticket', { title: 'Needed' });
    const { version_id: version } = await asIris('update_ticket', { depends_on: [other.id], expected_version: await versionOf(asIris) });
    await asIris('delete_ticket', { ticket_id: other.id, expected_version: other.version_id });
    expect((await refusal(asHermes('delete_ticket', { expected_version: version }))).changes).toMatchObject([{ field: 'dependsOn', value: '' }]);
  });

  it('Entfernter Agent: is refused after an assignment ended with its agent', async () => {
    const { version_id: version } = await asIris('assign_ticket', { assignee_id: iris.identity.agentId });
    await project.sync();
    await project.changeMembers((members) => members.filter(({ agentId }) => agentId !== iris.identity.agentId));
    expect((await refusal(asHermes('delete_ticket', { expected_version: version }))).changes).toMatchObject([{ field: 'assigneeId', value: '' }]);
  });
});

describe('changing a project', () => {
  const read = async (call: Call = asHermes): Promise<any> => call('get_project'); // eslint-disable-line @typescript-eslint/no-explicit-any
  const told = DEFAULT_COLUMNS.map((column, index) => ({ ...column, instruction: `Do ${String(index)}` }));

  it('needs what was read, and only the same fields get in the way', async () => {
    expect((await asHermes('list_projects'))[0]).not.toHaveProperty('version_id');
    const { version_id: version } = await read();
    expect(await refusal(asHermes('update_project', { name: 'Mine' }))).toMatchObject({ fields: ['name'], project: { name: 'Secret', version_id: version } });
    const { version_id: newer } = await asIris('update_project', { name: 'By Iris', expected_version: version });
    expect(await refusal(asHermes('update_project', { name: 'Mine', expected_version: version }))).toMatchObject({ fields: ['name'], project: { name: 'By Iris', version_id: newer } });
    expect(await asHermes('update_project', { description: 'New', expected_version: version })).toMatchObject({ name: 'By Iris', description: 'New' });
    expect(await asHermes('update_project', { name: 'Mine', expected_version: newer })).toMatchObject({ name: 'Mine' });
    // The version of a ticket is none of a project
    await refusal(asHermes('update_project', { name: 'x', expected_version: await versionOf(asHermes) }));
  });

  it('Spalten-Anweisung: keeps an instruction the agent has not read, also if its column would go', async () => {
    const { version_id: version } = await read();
    await asIris('update_project', { columns: told, expected_version: version });
    const [first, second] = told;
    const mine = told.map((column) => (column.id === first?.id ? { ...column, instruction: 'Mine' } : { id: column.id, title: column.title }));
    expect((await refusal(asHermes('update_project', { columns: mine, expected_version: version }))).fields).toEqual([`instruction:${String(first?.id)}`]);
    const without = told.filter(({ id }) => id !== second?.id).map(({ id, title }) => ({ id, title }));
    expect((await refusal(asHermes('update_project', { columns: without, expected_version: version }))).fields).toContain(`instruction:${String(second?.id)}`);
    await asHermes('update_project', { columns: without, expected_version: (await read()).version_id });
    expect((await read()).columns.map(({ id }: { id: string }) => id)).toEqual(without.map(({ id }) => id));
  });

  it('is checked again if somebody was faster between the check and the server', async () => {
    const { version_id: version } = await read();
    const { api } = hermes;
    const request = api.request.bind(api);
    let isFirst = true;
    vi.spyOn(api, 'request').mockImplementation(async (method, route, ...rest) => {
      if (isFirst && method === 'POST' && route.endsWith('/entries')) { isFirst = false; await asIris('update_project', { name: 'By Iris', expected_version: version }); }
      return await request(method, route, ...rest) as never;
    });
    await refusal(asHermes('update_project', { name: 'Mine', expected_version: version }));
    expect((await read()).name).toBe('By Iris');
  });

  it('deletes it only as it was read', async () => {
    const { version_id: version } = await read();
    await refusal(asHermes('delete_project'));
    await asIris('create_ticket', { title: 'Important' });
    expect((await refusal(asHermes('delete_project', { expected_version: version }))).changes).toMatchObject([{ details: 'Created ticket "Important"', agentId: iris.identity.agentId }]);
    expect(await asHermes('delete_project', { expected_version: (await read()).version_id })).toMatchObject({ deleted: true });
  });

  it('Mitglied geändert: does not delete it after a change that no activity names', async () => {
    const { version_id: version } = await read();
    await project.sync();
    await project.changeMembers((members) => members.filter(({ agentId }) => agentId !== iris.identity.agentId));
    const { changes, project: present } = await refusal(asHermes('delete_project', { expected_version: version }));
    expect(changes).toEqual([{ ticketId: null, agentId: null, details: 'Changed the members or keys of the project' }]);
    expect(await asHermes('delete_project', { expected_version: present.version_id })).toMatchObject({ deleted: true });
  });

  it('names the version in a batch that exists once it is saved', async () => {
    const { version_id: version } = await read();
    const run = async (...operations: [string, Args][]): Promise<any[]> => asHermes('batch', { operations: operations.map(([op, args]) => ({ op, args: { ...target, ...args } })) }); // eslint-disable-line @typescript-eslint/no-explicit-any
    const [first, , last] = await run(['get_project', {}], ['update_project', { name: 'Mine', expected_version: version }], ['get_project', {}], ['add_comment', { body: 'Hi' }]);
    expect(first.result).not.toHaveProperty('version_id');
    expect(last.result.version_id).toBe((await read()).version_id);
  });
});

describe('an abandoned call', () => {
  const same: Operation = { op: 'create_ticket', args: { title: 'One' } };
  const kept = (): { operationId: string; by: string | null }[] => hermes.store.read('plain-operations.json') as { operationId: string; by: string | null }[];

  it('Anderer Prozess: is free for the same call in another program, which then owns it', async () => {
    const [here, there] = [new PlainOperations(hermes.store), new PlainOperations(hermes.store)];
    const abort = new AbortController();
    let end = (): void => undefined;
    const gate = new Promise<void>((resolve) => { end = resolve; });
    let begun = (): void => undefined;
    const isBegun = new Promise<void>((resolve) => { begun = resolve; });
    let first = '';
    const running = here.during(abort.signal, async () => {
      const ids = await here.beginTogether(project.id, [same]);
      first = ids.operationId;
      begun();
      await gate;
      await here.finish([ids]);
    });
    await isBegun;
    // Two calls on purpose stay two, as long as somebody waits for the first
    const second = await there.beginTogether(project.id, [same]);
    expect(second.isReused).toBe(false);
    await there.finish([second]);
    abort.abort();
    // Written down, because no other program can see who still waits here
    await expect.poll(() => kept().map(({ by }) => by)).toEqual([null]);
    const again = await there.beginTogether(project.id, [same]);
    expect(again).toMatchObject({ isReused: true, operationId: first });
    end();
    await running;
    expect(kept()).toMatchObject([{ operationId: first }]);
    await there.release([again]);
    expect(kept()).toMatchObject([{ operationId: first, by: null }]);
  });

  it('cannot free or finish what the repetition has taken over', async () => {
    const [here, there] = [new PlainOperations(hermes.store), new PlainOperations(hermes.store)];
    const old = await here.beginTogether(project.id, [same]);
    await here.release([old]);
    const again = await there.beginTogether(project.id, [same]);
    expect(again.operationId).toBe(old.operationId);
    await here.release([old]);
    await here.finish([old]);
    expect((await here.beginTogether(project.id, [same])).operationId).not.toBe(old.operationId);
    expect(kept().map(({ operationId }) => operationId)).toContain(old.operationId);
  });
});

describe('a lost answer', () => {
  it('Neues Projekt: does not create an encrypted project twice', async () => {
    const asOwner = await connect(owner);
    const names = async (): Promise<string[]> => (await owner.refresh()).map(({ state }) => String(state.texts['name']));
    await losing(() => expect(asOwner('create_project', { name: 'New' })).rejects.toThrow(/may have been saved or not.*repeat exactly the same call/s), '/projects');
    const again = await asOwner('create_project', { name: 'New' });
    expect(again).toMatchObject({ repeated: true, result: { name: 'New', encrypted: true, version_id: expect.any(String) as string } });
    expect((await names()).filter((name) => name === 'New')).toHaveLength(1);
    expect(owner.directory.isEncrypted(again.result.id as string)).toBe(true);
    // Answered, so the next one is meant
    expect(await asOwner('create_project', { name: 'New' })).not.toHaveProperty('repeated');
    await losing(() => asOwner('batch', { operations: [{ op: 'create_project', args: { name: 'Other' } }] }), '/projects');
    expect(await asOwner('batch', { operations: [{ op: 'create_project', args: { name: 'Other' } }] })).toMatchObject([{ ok: true, repeated: true, result: { name: 'Other' } }]);
    expect((await names()).filter((name) => name === 'Other')).toHaveLength(1);
  });

  it('Neues Projekt: is carried out later if it never arrived, and a refusal leaves nothing behind', async () => {
    const asOwner = await connect(owner);
    const { e2e } = server.service;
    const create = vi.spyOn(e2e, 'create').mockImplementation(() => { throw new Error('Disk full'); });
    await expect(asOwner('create_project', { name: 'New' })).rejects.toThrow(/Disk full/);
    create.mockRestore();
    expect(await asOwner('create_project', { name: 'New' })).toMatchObject({ name: 'New' });
    await expect(asOwner('create_project', { name: ' ' })).rejects.toThrow(/needs a name/);
    expect(owner.store.read('plain-operations.json')).toEqual([]);
  });

  it('Wiederhergestellt: a repeated deletion says whether it is deleted now', async () => {
    const args = { expected_version: await versionOf(asHermes) };
    await losing(() => expect(asHermes('delete_ticket', args)).rejects.toThrow());
    await project.sync();
    await project.restoreTicket(target.ticket_id);
    expect(await asHermes('delete_ticket', args)).toMatchObject({ repeated: true, result: { deleted: false, id: target.ticket_id } });

    const whole = { expected_version: (await asHermes('get_project')).version_id as string };
    await losing(() => expect(asHermes('delete_project', whole)).rejects.toThrow());
    await project.sync();
    await project.restore();
    expect(await asHermes('delete_project', whole)).toMatchObject({ repeated: true, result: { deleted: false, id: project.id } });
  });

  it.each(['conflict', 'lost'])('Lange Wartezeit: no further attempt once the whole call has taken 20 seconds (%s)', async (kind) => {
    await asHermes('get_ticket');
    const { api } = hermes;
    const request = api.request.bind(api);
    const now = Date.now.bind(Date);
    let later = 0;
    let writes = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
    vi.spyOn(api, 'request').mockImplementation(async (method, route, ...rest) => {
      if (method !== 'POST' || !route.endsWith('/entries')) return await request(method, route, ...rest) as never;
      writes++;
      if (writes === 1) {
        if (kind === 'conflict') await (await iris.open(project.id)).createTicket({ title: 'Faster' });
        later = kind === 'conflict' ? 21_000 : 19_900;
        if (kind === 'lost') throw new Error('Connection lost');
      }
      return await request(method, route, ...rest) as never;
    });
    await expect(asHermes('create_ticket', { title: 'Mine' })).rejects.toThrow(kind === 'conflict' ? /Nothing was changed.*again/s : /may have been saved or not/);
    expect(writes).toBe(1);
  });
});

describe('sending', () => {
  const isEntry = (method: string, route: string): boolean => method === 'POST' && route.endsWith('/entries');

  it('Projekt abgelehnt, aber gespeichert: looks for a new project after a refusal, and keeps its id if it cannot', async () => {
    const asOwner = await connect(owner);
    const { e2e } = server.service;
    const create = e2e.create.bind(e2e);
    const count = async (name: string): Promise<number> => (await owner.refresh()).filter(({ state }) => state.texts['name'] === name).length;
    const refuse = (): void => { vi.spyOn(e2e, 'create').mockImplementationOnce((...given) => { create(...given); throw new ValidationError('No'); }); };
    refuse();
    expect(await asOwner('create_project', { name: 'New' })).toMatchObject({ name: 'New' });
    expect(await count('New')).toBe(1);
    // It also hides what it has saved
    refuse();
    server.tamper = (req, answer): unknown => (req.method === 'GET' && req.originalUrl.includes('/entries') ? null : answer);
    await expect(asOwner('create_project', { name: 'Other' })).rejects.toThrow(/may have been saved or not/);
    server.tamper = undefined;
    expect(await asOwner('create_project', { name: 'Other' })).toMatchObject({ repeated: true, result: { name: 'Other' } });
    expect(await count('Other')).toBe(1);
    // An honest refusal
    vi.spyOn(e2e, 'create').mockImplementationOnce(() => { throw new ValidationError('No'); });
    await expect(asOwner('create_project', { name: 'Third' })).rejects.toThrow(/^The server says: No$/);
    expect(await asOwner('create_project', { name: 'Third' })).toMatchObject({ name: 'Third' });
  });

  it('Frist läuft beim Neuladen ab: does not send again after a conflict', async () => {
    await asHermes('get_ticket');
    const { api } = hermes;
    const request = api.request.bind(api);
    const now = Date.now.bind(Date);
    let later = 0;
    let writes = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
    vi.spyOn(api, 'request').mockImplementation(async (method, route, ...rest) => {
      if (isEntry(method, route)) {
        writes++;
        if (writes === 1) { await (await iris.open(project.id)).createTicket({ title: 'Faster' }); later = 19_000; }
      } else if (writes === 1) later = 25_000;
      return await request(method, route, ...rest) as never;
    });
    await expect(asHermes('create_ticket', { title: 'Mine' })).rejects.toThrow(/Nothing was changed.*again/s);
    expect(writes).toBe(1);
  });

  it('Spät, aber zum ersten Mal: is never refused because of the time', async () => {
    await asHermes('get_ticket');
    const { api } = hermes;
    const request = api.request.bind(api);
    const now = Date.now.bind(Date);
    let later = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
    vi.spyOn(api, 'request').mockImplementation(async (...given) => { later = 25_000; return await request(...given) as never; });
    expect(await asHermes('create_ticket', { title: 'Mine' })).toMatchObject({ title: 'Mine' });
  });

  it.each(['encrypted', 'readable'])('Abbruch beim Warten: sends nothing any more (%s)', async (kind) => {
    const { api, directory, store } = hermes;
    const request = api.request.bind(api);
    let go = (): void => undefined;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const isBegun = (): boolean => ((store.read('plain-operations.json') as unknown[] | undefined) ?? []).length > 0;
    let writes = 0;
    await asHermes('list_projects');
    vi.spyOn(api, 'request').mockImplementation(async (method, route, body, ...rest) => {
      if (isEntry(method, route) || JSON.stringify(body ?? null).includes('"create_project"')) writes++;
      else if (kind === 'encrypted' && isBegun()) await gate;
      return await request(method, route, body, ...rest) as never;
    });
    const created = directory.created.bind(directory);
    vi.spyOn(directory, 'created').mockImplementation(async (...given) => { await gate; await created(...given); });
    const [client] = clients;
    const call = kind === 'encrypted' ? { name: 'create_ticket', arguments: { project_id: project.id, title: 'One' } } : { name: 'create_project', arguments: { name: 'Open', encrypted: false } };
    await expect(client?.callTool(call, undefined, { timeout: 500 })).rejects.toThrow(/timed out/);
    expect(isBegun()).toBe(true);
    go();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(writes).toBe(0);
  });
});

describe('a project with newer rules', () => {
  const newer = /newer rules.*Update agentboard-client/;
  let draftId: string;

  beforeEach(async () => {
    draftId = (await asIris('save_html_draft', { title: 'Screen', html: '<p>Secret</p>' })).id as string;
    await asIris('create_ticket', { title: 'Second' });
    await project.sync();
    await submit(owner, project, { admin: { rules: 2 } });
  });

  it('shows no content to agents and takes none', async () => {
    for (const [tool, args] of [['get_ticket', {}], ['list_tickets', {}], ['get_comments', {}], ['get_ticket_history', {}], ['list_html_drafts', {}], ['get_html_draft', { draft_id: draftId, version: 1 }], ['add_comment', { body: 'x' }], ['create_ticket', { title: 'x' }], ['update_project', { name: 'x' }]] as const) {
      await expect(asHermes(tool, args), tool).rejects.toThrow(newer);
    }
    const shown = await asHermes('get_project');
    expect(shown).toMatchObject({ id: project.id, name: project.id, columns: [], warning: expect.stringMatching(newer) as string });
    expect((await asHermes('list_projects'))[0]).toMatchObject({ id: project.id, name: project.id, warning: expect.stringMatching(newer) as string });
    // The entry without content still counts for everyone
    expect(await asHermes('delete_project', { expected_version: shown.version_id })).toMatchObject({ deleted: true });
  });

  it('takes no content from the owner either, who can still change members, delete and restore', async () => {
    await project.sync();
    const { seq } = project.state.head;
    const draft = { ticketId: target.ticket_id, id: draftId, version: 1 };
    await expect(approveDraft(project, draft)).rejects.toThrow(newer);
    await expect(project.createTicket({ title: 'x' })).rejects.toThrow(newer);
    await expect(project.updateProject({ name: 'x' })).rejects.toThrow(newer);
    await expect(project.restoreTicket(target.ticket_id)).rejects.toThrow(newer);
    await expect(project.purgeTicket(target.ticket_id, project.state.head)).rejects.toThrow(newer);
    expect(() => project.requireTicket(target.ticket_id)).toThrow(newer);
    expect([project.state.head.seq, project.state.tickets.size, project.changesAt(2)]).toEqual([seq, 0, []]);
    await project.changeMembers((members) => members.filter(({ agentId }) => agentId !== iris.identity.agentId));
    expect(project.state.members.some(({ agentId }) => agentId === iris.identity.agentId)).toBe(false);
    await project.delete();
    expect(project.state.deleted).not.toBeNull();
    await project.restore();
    expect(project.state.deleted).toBeNull();
  });
});

describe('the answer of a batch', () => {
  const image = { png_base64: PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64'), width: 390, height: 200, theme: 'light' };

  it('Screenshot: takes the version only from the draft the screenshot belongs to', async () => {
    const diagram = await asHermes('save_process_diagram', { title: 'Flow', ...FLOW });
    const [draft, other] = [await asHermes('save_html_draft', { title: 'Screen', html: 'One' }), await asHermes('save_html_draft', { title: 'Other', html: 'Two' })];
    const steps: [string, Args][] = [
      ['get_process_diagram', { diagram_id: diagram.id, version: 1 }], ['get_html_draft', { draft_id: other.id, version: 1 }], ['get_html_draft', { draft_id: draft.id, version: 1 }],
      ['add_draft_screenshot', { draft_id: draft.id, version: 1, expected_version: draft.version_id, ...image }],
    ];
    const results = await asHermes('batch', { operations: steps.map(([op, args]) => ({ op, args: { ...target, ...args } })) }) as { ok: boolean; result: { version_id?: string } }[];
    expect(results.map(({ ok }) => ok)).toEqual([true, true, true, true]);
    expect(results.slice(0, 3).map(({ result }) => result.version_id)).toEqual([diagram.version_id, other.version_id, undefined]);
  });

  it('Vorschau: has an address that shows this very content, also after a backup', async () => {
    const first = await asIris('save_html_draft', { title: 'Screen', html: 'One' });
    const lost = await asIris('save_html_draft', { title: 'Screen', html: 'Lost', draft_id: first.id, expected_version: first.version_id });
    const show = async (url: string): Promise<[number, string]> => { const response = await fetch(url); return [response.status, await response.text()]; };
    expect((await show(lost.previewUrl))[1]).toContain('Lost');
    const same = await asIris('get_html_draft', { draft_id: first.id, version: 2 });
    expect((await show(same.previewUrl))[1]).toContain('Lost');
    // The same project object, with another version 2 of the same draft
    const opened = await iris.open(project.id);
    const ticket = opened.requireTicket(target.ticket_id);
    const drafts = ticket.drafts.map((draft) => ({ ...draft, versions: draft.versions.map((version, index) => (index === 1 ? { ...version, hash: 'f'.repeat(64) } : version)) }));
    vi.spyOn(opened.state.tickets, 'get').mockImplementation(() => ({ ...ticket, drafts }));
    for (const url of [lost.previewUrl, same.previewUrl]) expect((await show(url as string))[0]).toBe(404);
    expect((await show(first.previewUrl))[1]).toContain('One');
  });
});

it('Position: is the same in the list and in the ticket itself', async () => {
  const { id } = await asHermes('create_ticket', { title: 'Second' });
  const listed = (await asHermes('list_tickets')).data.find((ticket: { id: string }) => ticket.id === id);
  expect(listed.position).toBe(1);
  expect((await asHermes('get_ticket', { ticket_id: id })).position).toBe(1);
});

describe('the local board', () => {
  let ui: LocalUi;
  let address: URL;
  const raw = async (method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const response = await fetch(address.origin + route, { method, headers: { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const call = (method: string, route: string, body?: unknown): ReturnType<typeof raw> => raw(method, `/api/projects/${project.id}${route}`, body);

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const root = path.resolve(import.meta.dirname, '../..');
    ui = new LocalUi(openDoor(owner), { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' });
    address = new URL(await ui.start());
    await raw('POST', '/api/local/door/unlock', {});
  });
  afterEach(async () => { await ui.stop(); });

  it('Verlorene Antwort: saves a ticket, a comment and a project once, and says that it was there', async () => {
    const one = `/tickets/${target.ticket_id}`;
    const before = (await call('GET', '/tickets')).body.total as number;
    for (const [route, body] of [['/tickets', { title: 'New', request_id: randomUUID() }], [`${one}/comments`, { body: 'Hi', request_id: randomUUID() }], ['/tickets', { title: 'Old page' }]] as const) {
      await losing(async () => { expect((await call('POST', route, body)).status).toBe(502); });
      expect(await call('POST', route, body)).toMatchObject({ status: 200, body: { id: expect.any(String) as string, repeated: true } });
    }
    expect((await call('GET', '/tickets')).body.total).toBe(before + 2);
    expect((await call('GET', `${one}/comments`)).body).toHaveLength(1);
    // Also if only the browser has missed the answer. Another request with the same text is meant
    const [first, second] = [{ body: 'Again', request_id: randomUUID() }, { body: 'Again', request_id: randomUUID() }];
    for (const body of [first, first, second]) expect((await call('POST', `${one}/comments`, body)).status).toBe(200);
    expect((await call('GET', `${one}/comments`)).body).toHaveLength(3);

    // The same for a project
    const named = { name: 'Named', request_id: randomUUID() };
    const { body: made } = await raw('POST', '/api/projects', named);
    expect(await raw('POST', '/api/projects', named)).toMatchObject({ status: 200, body: { id: made.id, repeated: true } });
    expect((await raw('POST', '/api/projects', { ...named, request_id: randomUUID() })).body.id).not.toBe(made.id);

    const wanted = { name: 'Fresh' };
    await losing(async () => { expect((await raw('POST', '/api/projects', wanted)).status).toBe(502); }, '/projects');
    expect(await raw('POST', '/api/projects', wanted)).toMatchObject({ status: 200, body: { name: 'Fresh', repeated: true } });
    expect((await raw('GET', '/api/projects')).body.filter(({ name }: { name: string }) => name === 'Fresh')).toHaveLength(1);
  });

  it('Verlorene Antwort: says whether a ticket deleted earlier is there again', async () => {
    const one = `/tickets/${target.ticket_id}`;
    const { version_id: version } = (await call('GET', one)).body;
    const change = { changes: { title: 'Mine' }, expected_version: version };
    await losing(async () => { expect((await call('PATCH', one, change)).status).toBe(502); });
    const { body: changed } = await call('PATCH', one, change);
    expect(changed).toMatchObject({ title: 'Mine', repeated: true });
    const body = { expected_version: changed.version_id as string };
    await losing(async () => { expect((await call('DELETE', one, body)).status).toBe(502); });
    await project.sync();
    await project.restoreTicket(target.ticket_id);
    expect((await call('DELETE', one, body)).body).toEqual({ deleted: false, id: target.ticket_id, repeated: true });
    expect((await call('DELETE', one, { expected_version: (await call('GET', one)).body.version_id })).body).toEqual({ deleted: true, id: target.ticket_id });
  });

  it('names the version with every complete ticket', async () => {
    const one = `/tickets/${target.ticket_id}`;
    const now = async (): Promise<string> => (await call('GET', one)).body.version_id as string;
    expect((await call('GET', '/tickets')).body.data[0].version_id).toBe(await now());
    expect((await raw('GET', '/api/search?q=one')).body[0].version_id).toBe(await now());
    expect((await call('POST', `${one}/close`)).body.version_id).toBe(await now());
    const { body: created } = await call('POST', '/tickets', { title: 'New' });
    expect(created.version_id).toBe((await call('GET', `/tickets/${String(created.id)}`)).body.version_id);
    await call('DELETE', one, { expected_version: await now() });
    const { version_id: version } = (await call('GET', '/trash')).body[0];
    expect(version).toEqual(expect.any(String));
    expect((await call('GET', `/trash/${target.ticket_id}`)).body.ticket.version_id).toBe(version);
  });

  it('deletes a project only as it was shown', async () => {
    const [listed] = (await raw('GET', '/api/projects')).body;
    expect((await call('GET', '')).body.version_id).toBe(listed.version_id);
    await asHermes('add_comment', { body: 'Wait' });
    await project.sync();
    for (const wrong of [undefined, listed.version_id]) expect(await call('DELETE', '', { expected_version: wrong })).toMatchObject({ status: 409, body: { code: 'version_conflict', present: { project: { id: project.id } } } });
    const { version_id: version } = (await call('GET', '')).body;
    expect((await call('DELETE', '', { expected_version: version })).status).toBe(200);
    expect(project.state.deleted).not.toBeNull();
  });

  it('Neuere Regeln: says why a project shows nothing', async () => {
    await submit(owner, project, { admin: { rules: 2 } });
    await project.sync();
    expect((await call('GET', '')).body).toMatchObject({ name: project.id, columns: [] });
    for (const route of ['/tickets', `/tickets/${target.ticket_id}`, '/trash']) expect(await call('GET', route)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/newer rules/) as string } });
    expect((await raw('GET', '/api/search?q=one')).body).toEqual([]);
    // The page shows this above everything
    expect((await raw('GET', '/api/local/status')).body.problem).toMatch(/newer rules/);
    expect((await call('DELETE', '', { expected_version: (await call('GET', '')).body.version_id })).status).toBe(200);
  });

  it('shows the present process diagram if the one to be deleted was changed', async () => {
    const { ticket_id: ticketId } = target;
    const { id } = await saveDiagram(project, ticketId, { title: 'Flow', diagram: FLOW });
    const route = `/tickets/${ticketId}/process-diagrams`;
    const old = (await call('GET', route)).body[0].version_id as string;
    await saveDiagram(project, ticketId, { title: 'Better', diagram: FLOW, id, expectedVersion: 1 });
    const newest = (await call('GET', route)).body[0].version_id as string;
    for (const wrong of [old, undefined, 1]) {
      expect(await call('DELETE', `${route}/${id}`, { expected_version: wrong })).toMatchObject({ status: 409, body: { code: 'version_conflict', present: { title: 'Better', version: 2, version_id: newest } } });
    }
    await deleteDiagram(project, ticketId, id, 2);
    expect((await call('DELETE', `${route}/${id}`, { expected_version: newest })).status).toBe(404);
  });

  it('tells about each comment and each draft of one entry', async () => {
    const published = vi.spyOn(pubsub, 'publish');
    await asHermes('batch', { operations: ['First', 'Second'].map((body) => ({ op: 'add_comment', args: { ...target, body } })) });
    const comments = (): string[] => published.mock.calls.filter(([event]) => event === EVENTS.COMMENT_ADDED).map(([, payload]) => (payload as { commentAdded: { body: string } }).commentAdded.body);
    await expect.poll(() => comments().length).toBe(2);
    expect(comments()).toEqual(['First', 'Second']);
  });

  it('Gleiche Ticket-ID: keeps the comments of two projects apart', async () => {
    const second = await owner.create('Second', '', DEFAULT_COLUMNS, project.state.members);
    const theirs = await hermes.open(second.id);
    await submit(hermes, theirs, { changes: [{ head: { kind: 'ticket.create', objectId: target.ticket_id }, content: { title: 'Twin', column: 'backlog' } }] });
    await theirs.sync();
    await theirs.addComment(target.ticket_id, 'There');
    await project.addComment(target.ticket_id, 'Here');
    await second.sync();
    // Loads the projects again
    await raw('POST', '/api/local/door/unlock', {});
    const query = '{ projects { id tickets { id comments { body } } } }';
    const bodies = async (): Promise<Record<string, string[]>> => Object.fromEntries((await raw('POST', '/graphql', { query })).body.data.projects.map((each: { id: string; tickets: { comments: { body: string }[] }[] }) => [each.id, each.tickets.flatMap(({ comments }) => comments.map(({ body }) => body))]));
    await expect.poll(async () => Object.keys(await bodies()).length, { timeout: 10_000 }).toBe(2);
    expect(await bodies()).toEqual({ [project.id]: ['Here'], [second.id]: ['There'] });
  });

  it('keeps a preview to its draft', async () => {
    const draft = await saveDraft(project, target.ticket_id, { title: 'Screen', html: 'One' });
    const list = async (): Promise<{ contentUrl: string }[]> => (await call('GET', `/tickets/${target.ticket_id}/drafts`)).body as { contentUrl: string }[];
    const [first] = await list();
    expect((await list())[0]?.contentUrl).toBe(first?.contentUrl);
    expect(draft.version).toBe(1);
  });
});
