import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { saveDraft } from '../src/attachments.js';
import { onlyThere } from '../src/only-there.js';
import { Workspace } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { Restore, type ProjectRestore } from '../src/restore.js';
import { submit } from './forge.js';
import { contentOf, damageEntry, loseBlocks, storedIn } from './losing.js';
import { randomUUID } from 'node:crypto';
import { entryHash, signEntry, type Admin, type Entry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { TestServer } from './server.js';

// Several computers with real keys, next to all other tests
vi.setConfig({ testTimeout: 60_000 });

let server: TestServer;
let owner: Workspace;
let id: string;

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  ({ id } = await owner.create('Secret', '', DEFAULT_COLUMNS));
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

const add = async (title: string): Promise<string> => (await owner.open(id)).createTicket({ title });
const restore = (): Restore => new Restore(owner);
const projectOf = async (): Promise<ProjectRestore> => (await restore().view()).projects.find((project) => project.id === id) as ProjectRestore;
/** Everything the page could send. */
const closeAnyway = async ({ head, orders }: ProjectRestore): Promise<unknown> => restore().close(id, { head: head as never, orders: orders.map(({ hash }) => hash), acceptLost: true, acceptGaps: true });
/** The server confirms what it gets, and forgets it. */
const swallow = (): void => {
  const service = server.service.restore;
  const deliver = service.deliver.bind(service);
  vi.spyOn(service, 'deliver').mockImplementation((projectId, _input, actor) => ({ ...deliver(projectId, {}, actor), wanted: [], more: false }));
};
const answers = (method: string, end: string, change: (answer: any) => unknown): void => { // eslint-disable-line @typescript-eslint/no-explicit-any
  server.tamper = (req: Request, answer: unknown): unknown => (req.method === method && req.path.endsWith(end) ? change(answer) : answer);
};
/** The server answers as if it had lost every block of this entry. */
const withoutContent = (seq: number): void => {
  answers('GET', '/entries', (answer) => ({ ...answer, entries: answer.entries.map((stored: StoredEntry) => (stored.entry.seq === seq ? { ...stored, blocks: stored.blocks.map(() => null) } : stored)) }));
};
const WITHHELD = /does not show everything this computer has/;

describe('a server that keeps back what this computer has', () => {
  it('Gekürzter Verlauf ohne Rücksicherung: the page names it, shows the own history, and nothing can be finished', async () => {
    await add('T1');
    await add('T2');
    const backup = server.backup();
    await add('T3');
    await add('T4');
    server.replace(backup);
    server.db.restores.open(id);
    server.service.e2e.checkAgain();
    owner = new Workspace({ ...owner.identity, credential: server.service.signIn('a'.repeat(40)) as string }, owner.store);
    swallow();
    const view = await projectOf();
    expect(view.problem).toMatch(WITHHELD);
    expect(view.withheld).toBe(true);
    expect(view.histories).toHaveLength(2);
    expect(view.histories.find(({ current }) => !current)?.changes.map(({ texts }) => texts['title'])).toEqual(['T3', 'T4']);
    await expect(closeAnyway(view)).rejects.toThrow(WITHHELD);
    await expect(restore().choose(id, view.histories[0]?.hash as string)).rejects.toThrow(WITHHELD);

    // As soon as it takes the copy, everything goes on
    vi.restoreAllMocks();
    const whole = await projectOf();
    expect(whole).toMatchObject({ problem: null, withheld: false, gaps: [], missing: [] });
    await closeAnyway(whole);
    expect((await owner.open(id)).state.tickets.size).toBe(4);
  });

  it('Endgültige Löschung ungeschehen machen: the deletion is shown, and the shorter history cannot be finished', async () => {
    const ticket = await add('Secret');
    const backup = server.backup();
    const project = await owner.open(id);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    owner = await server.restore(backup, owner);
    swallow();
    const view = await projectOf();
    expect(view.problem).toMatch(WITHHELD);
    expect(view.orders).toMatchObject([{ certain: true, tickets: [{ id: ticket }] }]);
    await expect(closeAnyway(view)).rejects.toThrow(WITHHELD);
  });

  it('Beiseitegelegtes verschwiegen: what this computer has put aside counts as well', async () => {
    const backup = server.backup();
    await add('Aside');
    const project = await owner.open(id);
    project.past.putAside(project.state.head.seq - 1);
    owner = await server.restore(backup, owner);
    swallow();
    expect(await projectOf()).toMatchObject({ withheld: true, histories: [{}, { changes: [{ texts: { title: 'Aside' } }] }] });
  });

  it('Inhalt, Datei oder Schlüssel angeblich verloren: nothing this computer has is offered as lost', async () => {
    const ticket = await add('With a file');
    const open = await owner.open(id);
    await saveDraft(open, ticket, { title: 'Page', html: '<p>Hello</p>' });
    owner = await server.restore(server.backup(), owner);
    const project = await owner.open(id);
    const seq = project.entries.find((entry) => project.changesAt(entry.seq).some(({ kind }) => kind === 'ticket.create'))?.seq as number;
    const missing = (kind: string): object[] => contentOf(project, (change) => change.kind === kind).map((block, index) => ({ id: block, seq, index: index + 1 }));
    const lies = { contents: { blocks: missing('ticket.create') }, files: { blocks: missing('draft.save') }, epochs: { epochs: [1] } };
    for (const lie of Object.values(lies)) {
      answers('GET', '/restore', (answer) => ({ ...answer, projects: answer.projects.map((project: { missing: object }) => ({ ...project, missing: { ...project.missing, ...lie } })) }));
      const view = await projectOf();
      expect(view).toMatchObject({ withheld: true, missing: [], missingEpochs: [] });
      await expect(closeAnyway(view)).rejects.toThrow(WITHHELD);
    }
    // Left out of the history itself, without a word
    withoutContent(seq);
    expect(await projectOf()).toMatchObject({ withheld: true, missing: [] });
    server.tamper = undefined;
    expect(await projectOf()).toMatchObject({ withheld: false, problem: null, missing: [], missingEpochs: [] });
  });

  it('Angeblich ohne prüfbaren Anfang: a project this computer can check is not offered to be given up', async () => {
    await add('T1');
    owner = await server.restore(server.backup(), owner);
    answers('GET', '/restore', (answer) => ({ ...answer, projects: answer.projects.map((project: object) => ({ ...project, head: null })) }));
    expect(await projectOf()).toMatchObject({ withheld: true, stuck: null, problem: expect.stringMatching(WITHHELD) as unknown });
    await expect(restore().giveUp(id, null)).rejects.toThrow(WITHHELD);
  });

  it('Endgültig gelöschter Inhalt: is not missed, although an old copy still has it', async () => {
    const ticket = await add('Secret');
    const before = storedIn(owner.store, id);
    const project = await owner.open(id);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    owner = await server.restore(server.backup(), owner);
    owner.store.write(`projects/${id}.aside.json`, before.map(({ entry }) => entry));
    owner.store.fillBlocks(id, before);
    const view = await projectOf();
    expect(view).toMatchObject({ withheld: false, problem: null });
    await closeAnyway(view);
  });

  it('Beschädigte eigene Kopie: proves nothing against the server, so it does not lock the project', async () => {
    await add('Lost');
    const entries = owner.store.entries(id);
    owner = await server.restore(server.backup(), owner);
    const { seq } = entries.at(-1) as Entry;
    withoutContent(seq);
    vi.spyOn(owner.store, 'entries').mockReturnValue(entries.map((entry) => (entry.seq === seq ? { ...entry, time: entry.time + 1 } : entry)));
    vi.spyOn(server.service.restore, 'deliver').mockReturnValue({ head: { seq, hash: '' }, wanted: [], more: false, refused: 0 });
    expect(await projectOf()).toMatchObject({ withheld: false, problem: null });
  });

  it('Zurückgehaltenes beim Retten und Vergleichen: what only this computer has is offered as well', async () => {
    await add('T1');
    const backup = server.backup();
    await add('T2');
    server.replace(backup);
    server.db.restores.open(id);
    server.service.e2e.checkAgain();
    owner = new Workspace({ ...owner.identity, credential: server.service.signIn('a'.repeat(40)) as string }, owner.store);
    swallow();
    expect((await projectOf()).withheld).toBe(true);
    // T1 is in the history that counts
    expect((await new Rescue(owner).view(id)).tickets.map(({ title }) => title)).toEqual(['T2']);
    expect((await onlyThere(owner, id, 'gone')).tickets.slice(1).map(({ title }) => title)).toEqual(['T1', 'T2']);
  });

  it('Inhalt in der eigenen Kopie: is read from there if the server says it is gone', async () => {
    const ticket = await add('T1');
    loseBlocks(server, id, contentOf(await owner.open(id), ({ objectId }) => objectId === ticket));
    server.db.restores.open(id);
    swallow();
    expect((await new Rescue(owner).changes(id)).find(({ ticketId }) => ticketId === ticket)).toMatchObject({ texts: { title: 'T1' }, unreadable: false });
  });
});

describe('no false alarm', () => {
  it('Nicht anerkannter Eintrag: what an agent has sent against the rules of the board is still the same after the server has stored it', async () => {
    const hermes = await server.agent(owner, 'Hermes', [id]);
    const ticket = await add('T1');
    const backup = server.backup();
    const { entry } = await submit(hermes, await hermes.open(id), { changes: [{ head: { kind: 'ticket.update', objectId: ticket }, content: { column: 'no-such-column' } }] });
    const project = await owner.open(id);
    expect(project.state.refused.has(entry.seq)).toBe(true);
    owner = await server.restore(backup, owner);
    const view = await projectOf();
    expect(view).toMatchObject({ withheld: false, problem: null });
    await closeAnyway(view);
    expect((await owner.open(id)).state.tickets.get(ticket)?.column).toBe(DEFAULT_COLUMNS[0]?.id);
  });

  it('Beschädigte Sicherung, kürzere eigene Kopie: the project can still be given up, and only what is really missing locks it', async () => {
    await server.agent(owner, 'Hermes', [id]);
    await add('T1');
    const whole = owner.store.entries(id);
    owner = await server.restore(server.backup(), owner);
    // The list with Hermes is damaged on the server, and this computer has only what came before
    const place = whole.findIndex(({ admin }, index) => index > 0 && admin?.access !== undefined);
    owner.store.shorten(id, place, () => undefined);
    damageEntry(server, id, place + 1);
    const view = await projectOf();
    expect(view).toMatchObject({ head: null, withheld: false, stuck: { givenUp: false }, problem: expect.stringMatching(/damaged or incomplete/) as unknown });
    answers('GET', '/aside', (answer) => ({ ...answer, entries: answer.entries.filter(({ entry }: StoredEntry) => entry.seq > 1) }));
    expect(await projectOf()).toMatchObject({ withheld: true, stuck: null });
    await expect(restore().giveUp(id, null)).rejects.toThrow(WITHHELD);
    server.tamper = undefined;
    await restore().giveUp(id, null);
    expect(await projectOf()).toMatchObject({ withheld: false, stuck: { givenUp: true } });
  });
});

it('Projektschlüssel verschwiegen: what this computer has can be read, but nothing is signed without the key', async () => {
  await add('T1');
  owner = await server.restore(server.backup(), owner);
  answers('GET', '/entries', (answer) => ({ ...answer, keys: [] }));
  const view = await projectOf();
  expect(view).toMatchObject({ name: 'Secret', missingEpochs: [], withheld: false });
  await expect(closeAnyway(view)).rejects.toThrow(/holds back a project key/);
  expect(server.db.e2e.entries(id, 0).some(({ entry }) => entry.admin?.close !== undefined)).toBe(false);
  server.tamper = undefined;
  await closeAnyway(await projectOf());
});

it('Neuer Rechner: says that it has no copy of its own from before the restore', async () => {
  await add('T1');
  owner = await server.restore(server.backup(), owner);
  await owner.refresh();
  expect((await restore().view()).withoutCopy).toBe(false);
  const fresh = new Workspace(owner.identity, server.store('fresh'));
  expect((await new Restore(fresh).view()).withoutCopy).toBe(true);
  await fresh.refresh();
  expect(fresh.store.projectIds()).toContain(id);
  expect((await new Restore(fresh).view()).withoutCopy).toBe(true);
});

describe('what changes between looking and signing', () => {
  it('Inhalt erst beim letzten Lesen verschwiegen: nothing is signed, and the content is still there', async () => {
    const ticket = await add('A');
    owner = await server.restore(server.backup(), owner);
    const project = await owner.open(id);
    const blocks = new Set(contentOf(project, ({ objectId }) => objectId === ticket));
    const view = await projectOf();
    expect(view.missing).toEqual([]);
    let reads = 0;
    server.tamper = (req, answer): unknown => {
      if (req.method !== 'GET' || !req.path.endsWith('/entries') || req.query['after'] !== '0' || ++reads === 1) return answer;
      return { ...answer, entries: answer.entries.map((stored: StoredEntry) => ({ ...stored, blocks: stored.blocks.map((data, index) => (blocks.has(stored.entry.blocks[index]?.id as string) ? null : data)) })) };
    };
    await expect(closeAnyway(view)).rejects.toThrow(/holds back content/);
    expect(reads).toBe(2);
    server.tamper = undefined;
    expect(server.db.e2e.entries(id, 0).some(({ entry }) => entry.admin?.close !== undefined)).toBe(false);
    await closeAnyway(await projectOf());
    expect((await owner.open(id)).state.tickets.get(ticket)?.texts['title']).toBe('A');
  });

  it('Anderer Verlauf gewählt, während sich etwas geändert hat: the choice is only for what was shown', async () => {
    const backup = server.backup();
    await add('Only here');
    const other = storedIn(owner.store, id);
    owner.store.shorten(id, 1, () => undefined);
    owner = await server.restore(backup, owner);
    owner = new Workspace(owner.identity, server.store('other'));
    await submit(owner, await owner.open(id), { admin: { project: { step: 'delete' } } }).catch(() => undefined);
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: other });
    const { set, projects } = await restore().view();
    const [{ head, histories }] = projects as [ProjectRestore];
    const hash = histories[0]?.hash as string;
    const chosen = { set, head: head?.hash ?? '' };
    await expect(restore().choose(id, hash, [], { ...chosen, set: 'another backup' })).rejects.toThrow(/was changed since/);
    await expect(restore().choose(id, hash, [], { ...chosen, head: 'a'.repeat(64) })).rejects.toThrow(/was changed since/);
    // The project goes on right after the first answer
    const all = server.db.e2e.entries(id, 0).map(({ entry }) => entry);
    const before = { seq: all.length - 1, hash: entryHash(all.at(-2) as Entry) };
    server.tamper = (req, answer): unknown => (req.path.endsWith('/restore') && req.method === 'GET' ? { ...answer, projects: answer.projects.map((each: object) => ({ ...each, head: before })) } : answer);
    await expect(restore().choose(id, hash, [], { set, head: before.hash })).rejects.toThrow(/was changed since/);
    server.tamper = undefined;
    await restore().choose(id, hash, [], chosen);
  });
});

it('Projekt ohne gewählten Anfang, Schlüssel verschwiegen: nothing can be chosen', async () => {
  const backup = server.backup();
  const made = await owner.create('After the backup', '', DEFAULT_COLUMNS);
  const [stored] = storedIn(owner.store, made.id) as [StoredEntry];
  const { projectId, epoch, time, blocks, admin } = stored.entry;
  const twin = { entry: signEntry({ seq: 0, hash: '' }, { projectId, epoch, time, blocks, operationId: randomUUID(), admin: admin as Admin }, owner.identity.keys), blocks: stored.blocks };
  owner = await server.restore(backup, owner);
  await owner.api.call('POST', `/restore/projects/${made.id}/entries`, { entries: [stored, twin] });
  const find = async (): Promise<ProjectRestore> => (await restore().view()).projects.find((each) => each.id === made.id) as ProjectRestore;
  expect(await find()).toMatchObject({ head: null, withheld: false, histories: [{}, {}] });
  answers('GET', '/aside', (answer) => ({ ...answer, keys: [] }));
  expect(await find()).toMatchObject({ withheld: true, histories: [], stuck: null, problem: expect.stringMatching(WITHHELD) as unknown });
  await expect(restore().choose(made.id, entryHash(twin.entry))).rejects.toThrow(WITHHELD);
  server.tamper = undefined;
  await restore().choose(made.id, entryHash(twin.entry));
});
