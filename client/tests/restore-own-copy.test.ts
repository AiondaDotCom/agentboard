import type { Database } from 'better-sqlite3';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { saveDraft } from '../src/attachments.js';
import { onlyThere } from '../src/only-there.js';
import { Workspace } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { Restore, type ProjectRestore } from '../src/restore.js';
import { appendEntry } from '../../src/e2e/chain.js';
import { closingOf } from '../../src/e2e/restore.js';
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
  vi.spyOn(service, 'deliver').mockImplementation((projectId, _input, actor) => ({ ...deliver(projectId, {}, actor), wanted: [] }));
};
const answers = (method: string, end: string, change: (answer: any) => unknown): void => { // eslint-disable-line @typescript-eslint/no-explicit-any
  server.tamper = (req: Request, answer: unknown): unknown => (req.method === method && req.path.endsWith(end) ? change(answer) : answer);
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
    const { entry } = owner.store.entries(id).find((local) => local.entry.changes.some(({ kind }) => kind === 'ticket.create')) as { entry: { seq: number } };
    const hash = owner.store.entries(id).flatMap((local) => local.entry.changes).find(({ kind }) => kind === 'draft.save')?.sealed?.['html'] as string;
    const lies = {
      contents: { contents: [{ seq: entry.seq, index: 0, kind: 'ticket.create', objectId: ticket, ticketId: ticket, fields: ['title'], needed: [] }] },
      files: { files: [{ hash, ticketId: ticket }] },
      epochs: { epochs: [1] },
    };
    for (const lie of Object.values(lies)) {
      answers('GET', '/restore', (answer) => ({ ...answer, projects: answer.projects.map((project: { missing: object }) => ({ ...project, missing: { ...project.missing, ...lie } })) }));
      const view = await projectOf();
      expect(view).toMatchObject({ withheld: true, missing: [], missingEpochs: [] });
      await expect(closeAnyway(view)).rejects.toThrow(WITHHELD);
    }
    // Left out of the history itself, without a word
    answers('GET', '/entries', (answer) => ({ ...answer, entries: answer.entries.map((local: { entry: { seq: number }; contents: unknown[] }) => (local.entry.seq === entry.seq ? { ...local, contents: local.contents.map(() => null) } : local)) }));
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
    const before = owner.store.entries(id);
    const project = await owner.open(id);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    owner = await server.restore(server.backup(), owner);
    owner.store.write(`projects/${id}.aside.json`, before);
    const view = await projectOf();
    expect(view).toMatchObject({ withheld: false, problem: null });
    await closeAnyway(view);
  });

  it('Beschädigte eigene Kopie: proves nothing against the server, so it does not lock the project', async () => {
    await add('Lost');
    const entries = owner.store.entries(id);
    owner = await server.restore(server.backup(), owner);
    const { seq } = (entries.at(-1) as (typeof entries)[number]).entry;
    answers('GET', '/entries', (answer) => ({ ...answer, entries: answer.entries.map((local: { entry: { seq: number }; contents: unknown[] }) => (local.entry.seq === seq ? { ...local, contents: local.contents.map(() => null) } : local)) }));
    vi.spyOn(owner.store, 'entries').mockReturnValue(entries.map((local) => (local.entry.seq === seq ? { ...local, contents: [{ sealed: {} }] } : local)));
    vi.spyOn(server.service.restore, 'deliver').mockReturnValue({ head: { seq, hash: '' }, wanted: [], refused: 0 });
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
    expect((await onlyThere(owner, id, 'gone')).tickets.map(({ title }) => title)).toEqual(['T1', 'T2']);
  });

  it('Inhalt in der eigenen Kopie: is read from there if the server says it is gone', async () => {
    const ticket = await add('T1');
    (server.db as unknown as { db: Database }).db.prepare('UPDATE e2e_contents SET content = NULL WHERE project_id = ? AND ticket_id = ?').run(id, ticket);
    server.db.restores.open(id);
    swallow();
    expect((await new Rescue(owner).changes(id)).find(({ ticketId }) => ticketId === ticket)).toMatchObject({ texts: { title: 'T1' }, unreadable: [] });
  });
});

describe('no false alarm', () => {
  it('Inhalt in anderer Form: what an agent has sent with empty fields is still the same after the server has stored it', async () => {
    const hermes = await server.agent(owner, 'Hermes', [id]);
    const ticket = await add('T1');
    const { state } = await hermes.open(id);
    const entry = appendEntry(state.head, { projectId: id, epoch: state.epoch, time: Date.now(), operationId: 'odd', changes: [{ kind: 'ticket.delete', objectId: ticket }] }, hermes.identity.keys);
    const backup = server.backup();
    await hermes.api.call('POST', `/projects/${id}/entries`, { entry, contents: [{ sealed: {}, plain: {} }], keys: [], files: [] });
    await owner.open(id);
    expect(owner.store.entries(id).at(-1)?.contents).not.toEqual([{}]);
    owner = await server.restore(backup, owner);
    const view = await projectOf();
    expect(view).toMatchObject({ withheld: false, problem: null });
    await closeAnyway(view);
  });

  it('Beschädigte Sicherung, kürzere eigene Kopie: the project can still be given up, and only what is really missing locks it', async () => {
    await server.agent(owner, 'Hermes', [id]);
    await add('T1');
    const whole = owner.store.entries(id);
    owner = await server.restore(server.backup(), owner);
    // The list with Hermes is damaged on the server, and this computer has only what came before
    const place = whole.findIndex(({ entry }, index) => index > 0 && entry.changes.some(({ kind }) => kind === 'members.update'));
    owner.store.shorten(id, place, () => undefined);
    const { seq } = (whole[place] as (typeof whole)[number]).entry;
    (server.db as unknown as { db: { prepare: (sql: string) => { run: (...values: unknown[]) => void } } }).db.prepare("UPDATE e2e_contents SET content = '{}' WHERE project_id = ? AND seq = ?").run(id, seq);
    server.service.e2e.checkAgain();
    const view = await projectOf();
    expect(view).toMatchObject({ head: null, withheld: false, stuck: { givenUp: false }, problem: expect.stringMatching(/first member list/) as unknown });
    answers('GET', '/aside', (answer) => ({ ...answer, entries: answer.entries.slice(1) }));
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
  expect(server.db.e2e.entries(id, 0, 200).some(({ entry }) => closingOf(entry) !== undefined)).toBe(false);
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
