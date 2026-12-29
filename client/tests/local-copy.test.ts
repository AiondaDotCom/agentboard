import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entryHash, type Entry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import type { Chain } from '../src/chain.js';
import { Past, serverEntries } from '../src/past.js';
import { Project, TamperError, Workspace } from '../src/project.js';
import { Restore, type ReviewedHead } from '../src/restore.js';
import type { Store } from '../src/store.js';
import { forged, submit } from './forge.js';
import { blocksLeft, contentOf, storedIn } from './losing.js';
import { TestServer, titles } from './server.js';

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

/** Only from the disk, as after a start without the server. */
const read = (store: Store): Project => new Project(id, owner.identity, owner.api, store);
const at = (store: Store): Workspace => new Workspace(owner.identity, store);
const copyOf = (store: Store, name: string): Store => { fs.cpSync(store.directory, server.store(name).directory, { recursive: true }); return server.store(name); };
const headAt = (entries: readonly Entry[], seq: number): { seq: number; hash: string } => ({ seq, hash: entryHash(entries[seq - 1] as Entry) });
interface Answer { entries: StoredEntry[]; head: { seq: number; hash: string } }
/** Changes what the server says about the entries, once for each page. */
const answers = (change: (answer: Answer, after: number) => Answer): void => {
  server.tamper = (req: Request, answer: Answer): unknown => (req.method === 'GET' && req.path.endsWith(`/projects/${id}/entries`) ? change(answer, Number(req.query['after'])) : answer);
};
/** The server only has the first entries. */
const upTo = (seq: number): void => {
  const all = server.db.e2e.entries(id, 0).map(({ entry }) => entry);
  answers((answer) => ({ ...answer, entries: answer.entries.filter(({ entry }) => entry.seq <= seq), head: headAt(all, seq) }));
};

/** The owner has finished a restore without 'Dropped', which only `store` still has. */
const decided = async (): Promise<{ store: Store }> => {
  const backup = server.backup();
  await (await owner.open(id)).createTicket({ title: 'Dropped' });
  const store = copyOf(owner.store, 'second');
  owner.store.shorten(id, 1, () => undefined);
  owner = await server.restore(backup, owner);
  const { head } = (await new Restore(owner).view()).projects[0] as { head: ReviewedHead };
  await new Restore(owner).close(id, { head });
  return { store };
};

describe('two programs with the same copy', () => {
  it('never mix two histories, and the copy can still be read', async () => {
    const project = await owner.open(id);
    const backup = server.backup();
    const { store } = owner;
    await (await at(store).open(id)).createTicket({ title: 'Of the other program' });
    server.replace(backup);
    const elsewhere = await at(server.store('elsewhere')).open(id);
    await elsewhere.createTicket({ title: 'One' });
    await elsewhere.createTicket({ title: 'Two' });
    await expect(project.sync()).rejects.toThrow(TamperError);
    expect(titles(read(store))).toEqual(['Of the other program']);
    // Also what this program shows comes from there now
    expect(titles(project)).toEqual(['Of the other program']);
  });

  it('go on without an alarm if one of them has followed the owner already', async () => {
    const { store } = await decided();
    const slow = read(store);
    expect(titles(slow)).toEqual(['Dropped']);
    expect(titles(await at(store).open(id))).toEqual([]);
    // It has to look at the board again before it writes
    await expect(slow.createTicket({ title: 'Meant for another state' })).rejects.toThrow(/restored from a backup/);
    expect(titles(slow)).toEqual([]);
    await slow.createTicket({ title: 'Goes on' });
    expect(titles(read(store))).toEqual(['Goes on']);
  });

  it('write one after the other, whatever the other one has saved since', async () => {
    const [one, two] = [await owner.open(id), await at(owner.store).open(id)];
    await two.createTicket({ title: 'One' });
    await one.createTicket({ title: 'Two' });
    await two.createTicket({ title: 'Three' });
    expect(titles(read(owner.store))).toEqual(['One', 'Two', 'Three']);
  });
});

describe('an interruption', () => {
  it('between two files leaves a copy that can be read without the server', () => {
    const [keys, entries] = [`projects/${id}.keys.json`, storedIn(owner.store, id)];
    const store = server.store('new');
    const append = store.append.bind(store);
    vi.spyOn(store, 'append').mockImplementation((...given) => { append(...given); throw new Error('Crash'); });
    answers((answer) => answer);
    return at(store).open(id).then(() => { throw new Error('Not interrupted'); }, () => {
      expect(store.entries(id)).toHaveLength(entries.length);
      expect(store.read(keys)).toEqual(owner.store.read(keys));
      expect(read(server.store('new')).state.texts['name']).toBe('Secret');
    });
  });

  it('between giving up the own history and getting the one of the owner is not forgotten', async () => {
    const { store } = await decided();
    const shorten = store.shorten.bind(store);
    vi.spyOn(store, 'shorten').mockImplementation((...given) => { shorten(...given); throw new Error('Crash'); });
    await expect(at(store).open(id)).rejects.toThrow('Crash');
    expect(store.entries(id)).toHaveLength(1);
    // The server goes back to where nothing of the decision is known
    upTo(1);
    const again = server.store('second');
    await expect(at(again).open(id)).rejects.toThrow(TamperError);
    server.tamper = undefined;
    expect((await at(again).open(id)).state.closing?.number).toBe(1);
    // From here on it is in the copy itself
    expect(again.read(`projects/${id}.known.json`)).not.toHaveProperty('awaited');
  });

  it('does not make a second decision of the owner an alarm', async () => {
    const project = await owner.open(id);
    const past = new Past(id, owner.api, server.store('new'), owner.identity);
    const [first] = project.entries as [Entry];
    const closing = (number: number, dropped: readonly Entry[] = []): Entry => ({ ...first, seq: 2, admin: { close: { number, set: 's', lost: [], dropped: dropped.map((entry) => ({ number: entry.admin?.close?.number, hash: entryHash(entry), common: headAt([first], 1) })) } } } as never);
    const chainOf = (...entries: Entry[]): Chain => ({ entries, states: entries.map((entry) => ({ head: { seq: entry.seq, hash: entryHash(entry) } })) } as never);
    const one = closing(1);
    past.awaitDecision(chainOf(first, one));
    expect(() => { past.checkNamed(chainOf(first, one)); }).not.toThrow();
    expect(() => { past.checkNamed(chainOf(first, closing(2, [one]))); }).not.toThrow();
    // With another beginning nothing in common can be named, see `dropped`
    const start = { ...first, time: 5 };
    expect(() => { past.checkNamed(chainOf(start, closing(2))); }).not.toThrow();
    for (const other of [chainOf(start), chainOf(start, closing(1, [one])), chainOf(first), chainOf(first, closing(2)), chainOf(first, closing(1, [one]))]) expect(() => { past.checkNamed(other); }).toThrow(/named entry 2/);
    // A person has compared it with the owner
    past.confirm(headAt([first], 1));
    expect(() => { past.checkNamed(chainOf(first, { ...closing(2), prev: entryHash(first) })); }).not.toThrow();
    past.settleNamed();
    expect(() => { past.checkNamed(chainOf(first)); }).not.toThrow();
  });
});

describe('an entry the server has only named', () => {
  it('stays known until everything up to there is really here', async () => {
    const project = await owner.open(id);
    await project.createTicket({ title: 'One' });
    await project.createTicket({ title: 'Two' });
    const store = server.store('new');
    // One page after the other, and the last one without its content
    answers((answer, after) => ({ ...answer, entries: answer.entries.slice(0, 1).map((each) => (after < 2 ? each : { ...each, blocks: each.blocks.map(() => null) })) }));
    await expect(at(store).open(id)).rejects.toThrow(/content is missing/);
    upTo(2);
    await expect(at(store).open(id)).rejects.toThrow(/named entry 3/);
    server.tamper = undefined;
    expect(titles(await at(store).open(id))).toEqual(['One', 'Two']);
    expect(new Past(id, owner.api, store, owner.identity).isNamed).toBe(false);
  });

  it('is not replaced by a later one of another history', async () => {
    const project = await owner.open(id);
    await project.createTicket({ title: 'One' });
    await project.createTicket({ title: 'Two' });
    const store = server.store('new');
    const past = new Past(id, owner.api, store, owner.identity);
    past.named({ seq: 2, hash: 'a'.repeat(64) });
    past.named({ seq: 3, hash: project.state.head.hash });
    await expect(at(store).open(id)).rejects.toThrow(/named entry 2/);
  });
});

it('a server that ends in the middle of what it has named is not believed', async () => {
  await (await owner.open(id)).createTicket({ title: 'One' });
  answers((answer, after) => ({ ...answer, entries: after === 0 ? answer.entries.slice(0, 1) : [] }));
  await expect(serverEntries(owner.api, id)).rejects.toThrow(/holds back entries/);
  answers((answer) => ({ ...answer, head: { ...answer.head, hash: 'a'.repeat(64) } }));
  await expect(serverEntries(owner.api, id)).rejects.toThrow(/holds back entries/);
  server.tamper = (req, answer): unknown => (req.path.endsWith('/chain') ? { ...answer, entries: Number(req.query['after']) === 0 ? answer.entries.slice(0, 1) : [] } : answer);
  await expect((await owner.open(id)).past.serverChain()).rejects.toThrow(/holds back entries/);
});

describe('removing for good', () => {
  /** An order that also names a block without content of another entry. */
  const overreach = async (project: Project, ticket: string, kept: string): Promise<string[]> => {
    const entry = project.entries.find((each) => project.changesAt(each.seq).some(({ objectId, kind }) => objectId === kept && kind === 'ticket.create')) as Entry;
    const named = contentOf(project, ({ objectId, kind }) => objectId === kept && kind === 'ticket.create');
    const blocks = entry.blocks.map((block) => block.id).filter((block, index) => index > 0 && !named.includes(block));
    expect(blocks).toHaveLength(1);
    const { deleted } = project.state.tickets.get(ticket) ?? {};
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.purge', objectId: ticket, refers: { seq: deleted?.seq, hash: deleted?.hash } } }], admin: { remove: { blocks, rejected: [] } } });
    return blocks;
  };

  it('never takes more than content, also if the entry and the order arrive together', async () => {
    const project = await owner.open(id);
    const store = copyOf(owner.store, 'offline');
    const kept = await project.createTicket({ title: 'Kept', description: 'x'.repeat(10_000) });
    const ticket = await project.createTicket({ title: 'Secret' });
    await project.deleteTicket(ticket);
    const whole = new Map(storedIn(owner.store, id).map((stored) => [entryHash(stored.entry), stored]));
    await overreach(project, ticket, kept);
    answers((answer) => ({ ...answer, entries: answer.entries.map((stored) => whole.get(entryHash(stored.entry)) ?? stored) }));
    await expect(at(store).open(id)).rejects.toThrow(/removes more of entry 2/);
    expect(store.entries(id)).toHaveLength(1);
  });

  it('never takes more than content of a history that is given up for another one', async () => {
    const project = await owner.open(id);
    const [kept, ticket] = [await project.createTicket({ title: 'Kept', description: 'x'.repeat(10_000) }), await project.createTicket({ title: 'Secret' })];
    const backup = server.backup();
    const store = copyOf(owner.store, 'second');
    await (await at(store).open(id)).createTicket({ title: 'Only here' });
    owner = await server.restore(backup, owner);
    const { head } = (await new Restore(owner).view()).projects[0] as { head: ReviewedHead };
    const closed = await new Restore(owner).close(id, { head });
    await closed.deleteTicket(ticket);
    const blocks = await overreach(closed, ticket, kept);
    await expect(at(store).open(id)).rejects.toThrow(/removes more of entry 2/);
    expect(blocksLeft(store, id, blocks)).toEqual(blocks);
    expect(titles(read(store))).toEqual(['Kept', 'Secret', 'Only here']);
  });

  it('leaves alone what another history says about the project or about other tickets', async () => {
    const project = await owner.open(id);
    const [kept, ticket] = [await project.createTicket({ title: 'Kept' }), await project.createTicket({ title: 'Secret' })];
    const start = project.state.head.seq;
    await project.updateProject({ name: 'Another name' });
    // The first change is malformed, so the others must not move up into its place
    await submit(owner, project, { changes: [
      { head: { kind: 7, objectId: randomUUID() }, content: { body: 'x' } },
      { head: { kind: 'comment.create', objectId: randomUUID(), parentId: kept }, content: { body: 'Stays' } },
      { head: { kind: 'comment.create', objectId: randomUUID(), parentId: ticket }, content: { body: 'Goes' } },
    ] });
    await project.sync();
    const aside = project.entries.slice(start);
    const name = contentOf(project, ({ kind }) => kind === 'project.update');
    const [, malformed] = aside as [Entry, Entry];
    // Its head is one block, then one for each change
    const [, , stays, goes] = malformed.blocks.map((block) => block.id) as [string, string, string, string];
    const { past } = project;
    past.putAside(start);
    const other = read(owner.store);
    const removal = [
      forged(owner, other, { changes: [{ head: { kind: 'ticket.delete', objectId: ticket } }] }),
    ];
    owner.store.append(id, removal);
    const deleted = read(owner.store);
    const { head } = deleted.state;
    const content = contentOf(deleted, ({ objectId }) => objectId === ticket);
    owner.store.append(id, [forged(owner, deleted, { changes: [{ head: { kind: 'ticket.purge', objectId: ticket, refers: head } }], admin: { remove: { blocks: content, rejected: [] } } })]);
    expect(read(owner.store).state.tickets.has(ticket)).toBe(false);
    expect(blocksLeft(owner.store, id, [...name, stays, goes], past.aside())).toEqual([...name, stays]);
  });
});
