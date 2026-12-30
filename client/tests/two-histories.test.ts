import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { onlyThere, OnlyThereError, purgeProject, type OnlyThere } from '../src/only-there.js';
import { Workspace, type Project } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { Restore, type ReviewedHead, type ProjectRestore } from '../src/restore.js';
import { TakeOver } from '../src/take-over.js';
import { LocalUi } from '../src/ui.js';
import { ticketViews } from '../src/view.js';
import { ADMIN_KEY, answering, openDoor, TestServer } from './server.js';

vi.setConfig({ testTimeout: 60_000 });

/** One takeover, and two histories of its new project that the owner has confirmed. */
let server: TestServer;
let owner: Workspace;
let source: string;
let ticket: string;
let shown: string[];

beforeEach(async () => {
  shown = [];
  server = await new TestServer().start();
  owner = await server.owner();
  source = server.service.createProject('Old').id;
  ticket = server.service.createTicket(source, 'Readable').id;
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

const again = (): Workspace => new Workspace(owner.store.requireIdentity(), owner.store);
const takeOver = (no?: RegExp): TakeOver => new TakeOver(again(), source, answering(shown, no));
const targetOf = async (): Promise<Project> => (await again().refresh()).find(({ state }) => state.takeover?.source === source) as Project;
const titles = (project: Project): string[] => ticketViews(project).map(({ title }) => title).sort();
const isWritable = (): boolean => { try { server.service.createTicket(source, 'More'); return true; } catch { return false; } };
const viewOf = async (id: string): Promise<ProjectRestore> => (await new Restore(owner).view()).projects.find((project) => project.id === id) as ProjectRestore;
const close = async (id: string, acceptOnlyHere?: string, orders: readonly string[] = []): Promise<Project> => new Restore(owner).close(id, { head: (await viewOf(id)).head as ReviewedHead, acceptOnlyHere, orders });
const accountOf = (found: OnlyThere | null): string[] | undefined => found?.tickets.map(({ title, parts }) => `${title}: ${parts.join(', ')}`).sort();

type Ending = 'released' | 'rejected';
/** The server goes on with the second history, the first one comes from another computer. */
const twice = async (first: Ending, change: { released?: (project: Project) => Promise<void>; rejected?: () => Promise<void> | void } = {}): Promise<string> => {
  await takeOver(/^Release/).run();
  const { id, state } = await targetOf();
  const running = server.backup();
  const shared = state.head.seq;
  await takeOver().run();
  const target = await targetOf();
  const created = await target.createTicket({ title: 'New work' });
  await target.addComment(created, 'Comment');
  await change.released?.(target);
  const released = server.backup();
  const copy = server.store('copy');
  const history = async (ending: Ending): Promise<void> => {
    if (ending === 'rejected') owner.store.shorten(id, shared, () => undefined);
    owner = await server.restore(ending === 'released' ? released : running, owner);
    await close(id);
    if (ending === 'released') return;
    await takeOver().reject();
    await change.rejected?.();
  };
  // Of the released history, this computer has everything only as long as it did not go back
  const own = server.store('released');
  fs.cpSync(owner.store.directory, own.directory, { recursive: true });
  const back = (): void => { fs.rmSync(owner.store.directory, { recursive: true }); fs.cpSync(own.directory, owner.store.directory, { recursive: true }); };
  await history(first);
  fs.cpSync(owner.store.directory, copy.directory, { recursive: true });
  back();
  await history(first === 'released' ? 'rejected' : 'released');
  copy.saveIdentity(owner.identity);
  await expect(new Workspace(owner.identity, copy).open(id)).rejects.toThrow(/Do not trust/);
  expect((await viewOf(id)).histories).toHaveLength(2);
  return id;
};
const choose = async (id: string, ending: Ending): Promise<ProjectRestore> => {
  const { hash } = (await viewOf(id)).histories.find(({ takeover }) => takeover === ending) as ProjectRestore['histories'][number];
  await new Restore(owner).choose(id, hash);
  return viewOf(id);
};
const deleteSource = async (): Promise<void> => takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY));

describe('Zwei Verläufe', () => {
  it.each(['released', 'rejected'] as const)('eine Übernahme, einer mit Freigabe, einer mit Verwerfen, gewählt: %s', async (wanted) => {
    const id = await twice('released');
    const { onlyHere } = await choose(id, wanted);
    if (wanted === 'released') {
      expect(onlyHere).toBeNull();
      expect(titles(await close(id))).toEqual(['New work', 'Readable']);
      expect(isWritable()).toBe(false);
      expect(server.service.e2e.takeoverOf(source)).toMatchObject({ projectId: id });
      return;
    }
    // What the old one has as well is no loss
    expect(onlyHere).toMatchObject({ isOldThere: true });
    expect(accountOf(onlyHere)).toEqual(['New work: the whole ticket']);
    await expect(close(id)).rejects.toThrow(/no release of the takeover/);
    await expect(close(id, 'another list')).rejects.toThrow(/no release of the takeover/);
    await close(id, onlyHere?.digest);
    expect(isWritable()).toBe(true);
    expect((await targetOf()).state.takeover?.status).toBe('rejected');
  });

  it('altes Projekt nach der Freigabe endgültig gelöscht, Verlauf mit dem Verwerfen: only counts after the rescue or a waiver', async () => {
    const id = await twice('rejected', { released: deleteSource });
    expect(server.db.getProject(source)).toBeUndefined();
    const { onlyHere } = await choose(id, 'rejected');
    expect(onlyHere).toMatchObject({ isOldThere: false });
    expect(accountOf(onlyHere)).toEqual(['New work: the whole ticket', 'Old: name, description or columns of the project', 'Readable: the whole ticket']);
    await expect(close(id)).rejects.toThrow(/no release of the takeover/);
    const rescue = new Rescue(owner);
    const { tickets } = await rescue.view(id);
    const saved = await rescue.bring(await rescue.view(id), 'Saved', tickets.map((each) => each.id));
    await close(id, onlyHere?.digest);
    expect(titles(saved)).toEqual(['New work', 'Readable']);
    await saved.createTicket({ title: 'Writable' });
  });

  it('altes Projekt mit dem Backup zurück und dort ein Ticket angelegt: stays writable with it, or is deleted only after a decision about it', async () => {
    const id = await twice('released', { released: deleteSource, rejected: () => { server.service.createTicket(source, 'After the rejection'); } });
    const { onlyHere } = await choose(id, 'rejected');
    expect(accountOf(onlyHere)).toEqual(['New work: the whole ticket']);
    await close(id, onlyHere?.digest);
    expect(isWritable()).toBe(true);
    expect(server.service.getTicketsByProject(source, null, {}).data.map(({ title }) => title)).toContain('After the rejection');
  });

  it('altes Projekt zurück, Verlauf mit Freigabe und Löschen gewählt: the new ticket there is saved before it is deleted', async () => {
    const id = await twice('released', { released: deleteSource, rejected: () => { server.service.createTicket(source, 'After the rejection'); } });
    await choose(id, 'released');
    await close(id);
    expect(isWritable()).toBe(false);
    expect(server.db.getProject(source)).toBeDefined();
    const remove = (choice: string): Promise<void> => new TakeOver(again(), source, { ...answering(shown), choose: (): Promise<string> => Promise.resolve(choice) }).deleteSource(() => Promise.resolve(ADMIN_KEY));
    await remove('stop');
    expect(shown.join('\n')).toMatch(/New: ticket \S+ "After the rejection"/);
    expect(server.db.getProject(source)).toBeDefined();
    await remove('save');
    expect(server.db.getProject(source)).toBeUndefined();
    const saved = (await again().refresh()).filter(({ state }) => state.takeover === null);
    expect(saved.map(titles)).toEqual([['After the rejection']]);
  });
});

it('Übernahme nach B verworfen, danach nach C freigegeben, dann taucht ein zweiter Verlauf von B auf: with the rejection chosen, the old project stays locked and points to C', async () => {
  const second = async (): Promise<void> => { await takeOver().run(); };
  const first = await twice('released', { rejected: second });
  const next = (await again().refresh()).find(({ id, state }) => id !== first && state.takeover?.source === source) as Project;
  expect(next.state.takeover?.status).toBe('released');
  const isAtNext = (): void => {
    expect(server.service.getProject(source).takenOver).toMatchObject({ projectId: next.id, status: 'released' });
    expect(isWritable()).toBe(false);
  };
  isAtNext();
  const { onlyHere } = await choose(first, 'rejected');
  isAtNext();
  await close(first, onlyHere?.digest);
  isAtNext();
  expect((await new Restore(owner).view()).targets).toEqual([]);
  expect((await again().open(first)).state.takeover?.status).toBe('rejected');
  await (await again().open(next.id)).createTicket({ title: 'Goes on in C' });
});

describe('Zwei Verläufe, das neue Projekt endgültig gelöscht', () => {
  const purge = async (): Promise<void> => {
    const project = await targetOf();
    if (project.state.deleted === null) await project.delete();
    await project.purge(project.state.deleted as { seq: number; hash: string });
  };
  it.each([
    { where: 'released', wanted: 'released' }, { where: 'released', wanted: 'rejected' },
    { where: 'rejected', wanted: 'released' }, { where: 'rejected', wanted: 'rejected' },
    { where: 'both', wanted: 'released' }, { where: 'both', wanted: 'rejected' },
  ] as const)('gelöscht in: $where, gewählt: $wanted', async ({ where, wanted }) => {
    const id = await twice('released', { ...(where === 'rejected' ? {} : { released: purge }), ...(where === 'released' ? {} : { rejected: purge }) });
    const view = await choose(id, wanted);
    // Said before the choice counts
    const isElsewhere = where !== 'both' && where !== wanted;
    expect(view.purged || view.orders.some(({ project, certain }) => project && certain)).toBe(true);
    if (isElsewhere) await expect(close(id, view.onlyHere?.digest)).rejects.toThrow(/stays deleted/);
    await close(id, view.onlyHere?.digest, view.orders.map(({ hash }) => hash));
    expect(server.service.e2e.takeoverOf(source)?.projectId ?? null).toBe(wanted === 'released' ? id : null);
    expect(isWritable()).toBe(wanted === 'rejected');
    expect((server.db as unknown as { db: Database }).db.prepare('SELECT count(*) AS count FROM sealed_blocks WHERE project_id = ? AND data IS NOT NULL').get(id)).toEqual({ count: 0 });
    expect((await new Rescue(owner).view(id)).tickets).toEqual([]);
  });
});

describe('Zwei Verläufe, nur ein übernommenes Ticket endgültig gelöscht', () => {
  it('its content is gone from both histories, and the original stays', async () => {
    let copy = '';
    const id = await twice('released', { released: async (project) => {
      copy = ticketViews(project).find(({ title }) => title === 'Readable')?.id as string;
      await project.deleteTicket(copy);
      await project.purgeTicket(copy, project.state.tickets.get(copy)?.deleted as { seq: number; hash: string });
    } });
    const view = await choose(id, 'rejected');
    expect(accountOf(view.onlyHere)).toEqual(['New work: the whole ticket']);
    await close(id, view.onlyHere?.digest, view.orders.map(({ hash }) => hash));
    expect((await targetOf()).state.takeover?.status).toBe('rejected');
    expect((await new Rescue(owner).view(id)).tickets.map((each) => each.id)).not.toContain(copy);
    expect(server.service.getTicketsByProject(source, null, {}).data).toMatchObject([{ id: ticket, title: 'Readable' }]);
    expect(isWritable()).toBe(true);
  });
});

describe('a takeover that ended after the backup', () => {
  it('Neues Projekt endgültig gelöscht, das Archiv behalten: the archive is deleted only after a decision about its tickets', async () => {
    await takeOver().run();
    const project = await targetOf();
    await project.delete();
    await project.purge(project.state.deleted as { seq: number; hash: string });
    const remove = (choice: string): Promise<void> => new TakeOver(again(), source, { ...answering(shown), choose: (): Promise<string> => Promise.resolve(choice) }).deleteSource(() => Promise.resolve(ADMIN_KEY));
    await remove('stop');
    expect(server.db.getProject(source)).toBeDefined();
    expect(shown.join('\n')).toContain('Readable');
    await remove('save');
    expect(server.db.getProject(source)).toBeUndefined();
    const saved = (await again().refresh()).filter(({ state }) => state.takeover === null);
    expect(saved.map(titles)).toEqual([['Readable']]);
    expect(server.db.e2e.entries(project.id, 0).at(-1)?.entry.admin).toEqual({ takeover: { step: 'delete-source', source } });
  });

  it('Neues Projekt nach der Freigabe als gelöscht markiert: stays hidden after the closing entry, and can be written after it was restored', async () => {
    await takeOver(/^Release/).run();
    const { id } = await targetOf();
    const backup = server.backup();
    await takeOver().run();
    await (await targetOf()).delete();
    owner = await server.restore(backup, owner);
    await close(id);
    const hidden = await targetOf();
    expect(hidden.state).toMatchObject({ takeover: { status: 'released' }, deleted: expect.anything() as unknown });
    await expect(hidden.createTicket({ title: 'No' })).rejects.toThrow();
    expect(isWritable()).toBe(false);
    await hidden.restore();
    await (await targetOf()).createTicket({ title: 'Goes on' });
    expect(titles(await targetOf())).toEqual(['Goes on', 'Readable']);
  });

  it('Verwerfen nach dem Backup, Einträge kommen zurück: stays rejected, cannot be restored, and can be deleted for good', async () => {
    await takeOver(/^Release/).run();
    const { id } = await targetOf();
    const backup = server.backup();
    await takeOver().reject();
    owner = await server.restore(backup, owner);
    await close(id);
    const rejected = await targetOf();
    expect(rejected.state.takeover?.status).toBe('rejected');
    expect(isWritable()).toBe(true);
    await expect(rejected.restore()).rejects.toThrow();
    const { digest, tickets } = await onlyThere(owner, id, source);
    expect(tickets).toEqual([]);
    const deletion = rejected.state.deleted as { seq: number; hash: string };
    // Nothing is only here, but switched-off computers can still have unknown work
    await expect(purgeProject(owner, rejected, deletion, undefined)).rejects.toThrow(/Unknown work/);
    await purgeProject(owner, rejected, deletion, digest);
    expect(await targetOf()).toBeUndefined();
  });
});

describe('a rejected takeover deleted for good', () => {
  const purge = async (accepted?: string): Promise<void> => {
    const project = await targetOf();
    await purgeProject(again(), project, project.state.deleted as { seq: number; hash: string }, accepted);
  };
  const refusal = async (accepted?: string): Promise<OnlyThereError> => {
    const error: unknown = await purge(accepted).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(OnlyThereError);
    return error as OnlyThereError;
  };

  it('asks nothing without a restore, whatever happened in the old project since', async () => {
    await takeOver(/^Release/).run();
    await takeOver().reject();
    // The server counts whole seconds
    await new Promise((resolve) => { setTimeout(resolve, 1100); });
    server.service.updateTicket(source, ticket, { title: 'Newer' });
    await purge();
    expect((await again().refresh()).some(({ state }) => state.takeover !== null)).toBe(false);
    const other = await owner.create('Other', '', DEFAULT_COLUMNS);
    await other.delete();
    await purgeProject(owner, other, other.state.deleted as { seq: number; hash: string }, undefined);
    expect(other.state.purged).toBe(true);
  });

  it('Kommentar nur im neuen Projekt, Verwerfen kommt zurück: is named before the deletion, which waits for the rescue or a waiver', async () => {
    const agent = server.service.createAgent('Hermes').id;
    const { service } = server;
    const flow = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', label: 'Go', lane: 'user' }, { id: 'b', type: 'end', label: 'End', lane: 'user' }], flows: [{ from: 'a', to: 'b' }] };
    const draft = service.htmlDrafts.save(source, ticket, 'Screen', '<p>one</p>', agent).id;
    const backup = server.backup();
    service.createComment(source, ticket, agent, 'Written after the backup');
    service.updateTicket(source, ticket, { priority: 'high' });
    service.htmlDrafts.save(source, ticket, 'Screen', '<p>two</p>', agent, draft, 1);
    service.processDiagrams.save(source, ticket, 'Flow', flow, agent);
    await takeOver(/^Release/).run();
    const { id } = await targetOf();
    await takeOver().reject();
    owner = await server.restore(backup, owner);
    await close(id);
    expect((await targetOf()).state.takeover?.status).toBe('rejected');
    const { found, message } = await refusal();
    expect(message).toMatch(/Unknown work/);
    expect(found.tickets).toHaveLength(1);
    expect([...found.tickets[0]?.parts ?? []].sort()).toEqual(['comments', 'drafts', 'fields', 'history', 'process diagrams']);
    const saved = await new Rescue(owner).bring(await new Rescue(owner).view(id), 'Saved', found.tickets.map((each) => each.id));
    expect(ticketViews(saved)).toMatchObject([{ title: 'Readable' }]);
    await refusal('something else');
    await purge(found.digest);
    expect(await targetOf()).toBeUndefined();
    // Nothing is left to compare
    expect((await onlyThere(owner, id, source)).tickets).toEqual([]);
  });

  it('altes Projekt gibt es nicht mehr: everything is only in the new one', async () => {
    await takeOver(/^Release/).run();
    await takeOver().reject();
    server.service.deleteProject(source);
    const { message, found } = await refusal();
    expect(message).toMatch(/does not exist any more/);
    expect(accountOf(found)).toEqual(['Old: name, description or columns of the project', 'Readable: the whole ticket']);
    await purge(found.digest);
  });

  it('the page gets the list, and deletes only with its confirmation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await takeOver(/^Release/).run();
    const { id } = await targetOf();
    await takeOver().reject();
    server.service.deleteProject(source);
    const root = path.resolve(import.meta.dirname, '../..');
    const ui = new LocalUi(openDoor(again()), { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' });
    try {
      const address = new URL(await ui.start());
      const headers = { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' };
      const call = (method: string, route: string, body: unknown): Promise<Response> => fetch(`${address.origin}${route}`, { method, headers, body: JSON.stringify(body) });
      await call('POST', '/api/local/door/unlock', {});
      const { seq, hash } = (await targetOf()).state.deleted as { seq: number; hash: string };
      const deletion = { deletion_id: `${String(seq)}:${hash}` };
      const refused = await call('DELETE', `/api/trash/${id}`, deletion);
      const answer = await refused.json() as { messages: { text: string }[]; only_here: string };
      expect(refused.ok).toBe(false);
      expect(answer.messages[0]?.text).toMatch(/does not exist any more/);
      expect((await call('DELETE', `/api/trash/${id}`, { ...deletion, accept_only_here: answer.only_here })).ok).toBe(true);
      expect(await targetOf()).toBeUndefined();
    } finally { await ui.stop(); }
  });
});
