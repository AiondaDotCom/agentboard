import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardState, BoardTicket } from '../../src/e2e/board.js';
import { entryHash, type Entry } from '../../src/e2e/entry.js';
import { generateKeyPair } from '../../src/e2e/keys.js';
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

it('a copy another program has made longer is read again, also if the server has nothing new', async () => {
  const project = await owner.open(id);
  await (await at(owner.store).open(id)).createTicket({ title: 'Of the other program' });
  upTo(1);
  await expect(project.sync()).rejects.toThrow(TamperError);
  expect(titles(project)).toEqual(['Of the other program']);
  server.tamper = undefined;
  await project.sync();
});

it('a project key that was wrapped again is saved before the entry that names it', async () => {
  const project = await owner.open(id);
  await project.createTicket({ title: 'One' });
  const store = copyOf(owner.store, 'second');
  const second = await at(store).open(id);
  let arrives: (stored: StoredEntry) => void = () => undefined;
  vi.spyOn((second as unknown as { api: { follow: (...given: never[]) => unknown } }).api, 'follow').mockImplementation((_: string, given: typeof arrives) => { arrives = given; return (): void => undefined; });
  second.follow((error) => { throw error; });
  const members = project.state.members;
  await project.setMembers([...members, { agentId: 'agent-new', name: 'New', keys: generateKeyPair().publicKeys }]);
  expect(project.state.epoch).toBe(1);
  arrives(storedIn(owner.store, id).at(-1) as StoredEntry);
  await (second as unknown as { queue: Promise<void> }).queue;
  expect(second.state.members).toHaveLength(members.length + 1);
  const offline = read(store);
  expect(titles(offline)).toEqual(['One']);
  expect(offline.unopened()).toEqual([]);
  // The server keeps it back: nothing is installed
  const third = copyOf(store, 'third');
  await project.setMembers(members);
  answers((answer) => ({ ...answer, keys: [] }) as never);
  await expect(at(third).open(id)).rejects.toThrow(/holds back a project key/);
  expect(titles(read(third))).toEqual(['One']);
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
    const checked = past.checkNamed(chainOf(first, { ...closing(2), prev: entryHash(first) }));
    // Another program hears of something at the same time
    past.named({ seq: 7, hash: 'a'.repeat(64) });
    past.settleNamed(checked);
    expect(() => { past.checkNamed(chainOf(first)); }).toThrow(/named entry 7/);
  });
});

describe('an error while something new is saved', () => {
  /** Another computer has deleted a ticket for good, and `project` does not know it yet. */
  const purged = async (): Promise<{ project: Project; store: Store; other: Project }> => {
    const other = await owner.open(id);
    const [ticket] = [await other.createTicket({ title: 'Goes' }), await other.createTicket({ title: 'Stays' })];
    const store = copyOf(owner.store, 'second');
    const project = await at(store).open(id);
    await other.deleteTicket(ticket);
    await other.purgeTicket(ticket, other.state.tickets.get(ticket)?.deleted as { seq: number; hash: string });
    return { project, store, other };
  };
  const isOne = (project: Project): void => {
    const { steps } = project as unknown as { steps: readonly { entry: Entry }[] };
    expect(steps.map(({ entry }) => entry.seq)).toEqual(project.entries.map(({ seq }) => seq));
    expect(project.state.head).toEqual(headAt(project.entries, project.entries.length));
  };

  it.each(['append', 'removeBlocks', 'fillBlocks', 'update'] as const)('in "%s" leaves chain and board together, and the copy is read again before anything else', async (step) => {
    const { project, store, other } = await purged();
    // Every place of this kind, before and after it has done its work
    for (const isDone of [false, true]) {
      if (step === 'fillBlocks') store.removeBlocks(id, store.entries(id).slice(0, 1), () => true);
      const own = step === 'fillBlocks' ? new Project(id, owner.identity, owner.api, store) : project;
      const work = store[step].bind(store) as (...given: unknown[]) => unknown;
      const spy = vi.spyOn(store, step as 'append').mockImplementationOnce((...given: unknown[]) => { if (isDone) work(...given); throw new Error('Busy'); });
      await own.sync().catch(() => undefined);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      isOne(own);
      // The server has nothing new, but this copy may
      await own.sync();
      isOne(own);
      expect(own.state).toEqual(other.state);
      expect(titles(own)).toEqual(['Stays']);
      expect(own.state).toEqual(read(store).state);
      await other.createTicket({ title: 'Next' });
      await other.deleteTicket([...other.state.tickets.keys()].at(-1) as string);
      const { deleted, id: next } = [...other.state.tickets.values()].at(-1) as { deleted: { seq: number; hash: string }; id: string };
      await other.purgeTicket(next, deleted);
    }
  });

  it('refuses a change that was meant for the state before', async () => {
    const { project, store } = await purged();
    const [gone] = [...project.state.tickets.keys()] as [string];
    vi.spyOn(store, 'removeBlocks').mockImplementationOnce(() => { throw new Error('Busy'); });
    await expect(project.sync()).rejects.toThrow('Busy');
    expect(titles(project)).toEqual(['Goes', 'Stays']);
    await expect(project.updateTicket(gone, { title: 'Again' })).rejects.toThrow(/not found/i);
  });

  it('while following the owner does not leave the history that was given up', async () => {
    const { store } = await decided();
    const slow = read(store);
    vi.spyOn(store, 'removeBlocks').mockImplementationOnce(() => { throw new Error('Busy'); });
    const shorten = store.shorten.bind(store);
    vi.spyOn(store, 'shorten').mockImplementationOnce((...given) => { shorten(...given); throw new Error('Busy'); });
    await expect(slow.sync()).rejects.toThrow('Busy');
    isOne(slow);
    await slow.sync();
    isOne(slow);
    expect(titles(slow)).toEqual([]);
    expect(slow.state).toEqual(read(store).state);
  });

  it('of whoever listens changes nothing about what was saved', async () => {
    const project = await owner.open(id);
    const heard: number[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    project.onEntry(() => { throw new Error('Closed'); });
    project.onEntry(({ seq }) => { heard.push(seq); });
    await project.createTicket({ title: 'One' });
    expect(titles(project)).toEqual(['One']);
    expect(heard).toEqual([2]);
  });
});

describe('whoever listens', () => {
  const heardBy = (project: Project): number[] => { const heard: number[] = []; project.onEntry(({ seq }) => { heard.push(seq); }); return heard; };

  it('hears of every entry once and in order, also of those another program has saved first', async () => {
    const elsewhere = await at(server.store('elsewhere')).open(id);
    // Two programs of one agent, each with its own view of the same directory
    const [one, two] = [read(server.store('owner')), read(server.store('owner'))];
    const [first, second] = [heardBy(one), heardBy(two)];
    await elsewhere.createTicket({ title: 'One' });
    await one.sync();
    await elsewhere.createTicket({ title: 'Two' });
    // The first request of this one. Before its answer is saved, the other program has saved more
    const { api } = two as unknown as { api: { call: (...given: unknown[]) => Promise<unknown> } };
    const own = Object.assign(Object.create(api) as typeof api, { call: api.call.bind(api) });
    Object.assign(two, { api: own });
    vi.spyOn(own, 'call').mockImplementationOnce(async (...given) => {
      const answer = await api.call(...given);
      await elsewhere.createTicket({ title: 'Three' });
      await one.sync();
      return answer;
    });
    await two.sync();
    expect(second).toEqual([2, 3, 4]);
    await one.sync();
    await two.sync();
    await two.createTicket({ title: 'Four' });
    await one.createTicket({ title: 'Five' });
    await two.sync();
    expect(first).toEqual([2, 3, 4, 5, 6]);
    expect(second).toEqual([2, 3, 4, 5, 6]);
  });

  it('hears of them once after an error as well, and also if the server cannot be reached then', async () => {
    const elsewhere = await at(server.store('elsewhere')).open(id);
    const { store } = owner;
    const project = read(store);
    const heard = heardBy(project);
    await elsewhere.createTicket({ title: 'One' });
    const append = store.append.bind(store);
    vi.spyOn(store, 'append').mockImplementationOnce((...given) => { append(...given); throw new Error('Busy'); });
    await expect(project.sync()).rejects.toThrow('Busy');
    expect(heard).toEqual([]);
    answers(() => { throw new Error('Down'); });
    await expect(project.sync()).rejects.toThrow();
    expect(heard).toEqual([2]);
    server.tamper = undefined;
    await project.sync();
    expect(heard).toEqual([2]);
  });

  it('hears of what is new in another history, whichever program has followed it', async () => {
    const { store } = await decided();
    const [one, two] = [read(store), read(store)];
    const [first, second] = [heardBy(one), heardBy(two)];
    await one.sync();
    await two.sync();
    expect(first).toEqual([2]);
    expect(second).toEqual([2]);
    expect(two.state.closing?.number).toBe(1);
  });
});

describe('an entry the server has only named', () => {
  it.each(['new', 'known'])('stays known also if its content is damaged: %s', async (kind) => {
    const project = await owner.open(id);
    const store = kind === 'new' ? server.store('new') : copyOf(owner.store, 'second');
    // Then the known first entry comes again as well
    if (kind === 'known') store.removeBlocks(id, store.entries(id), () => true);
    await project.createTicket({ title: 'One' });
    const damaged = kind === 'new' ? 2 : 1;
    answers((answer) => ({ ...answer, entries: answer.entries.map((each) => (each.entry.seq !== damaged ? each : { ...each, blocks: each.blocks.map((data) => Buffer.alloc(data?.length ?? 0)) })) }));
    await expect(at(store).open(id)).rejects.toThrow(/not the ones that were signed/);
    upTo(1);
    await expect(at(store).open(id)).rejects.toThrow(/named entry 2/);
    server.tamper = undefined;
    expect(titles(await at(store).open(id))).toEqual(['One']);
  });

  it('stays known as far as it is signed if the next one is not', async () => {
    const project = await owner.open(id);
    await project.createTicket({ title: 'One' });
    await project.createTicket({ title: 'Two' });
    const store = server.store('new');
    for (const wrong of [{ time: 1 }, { format: 'x' }]) {
      answers((answer) => ({ ...answer, entries: answer.entries.map((each) => (each.entry.seq < 3 ? each : { ...each, entry: { ...each.entry, ...wrong } as never })) }));
      await expect(at(store).open(id)).rejects.toThrow(/entry 3 is not valid/);
      upTo(1);
      await expect(at(store).open(id)).rejects.toThrow(/named entry 2/);
    }
  });

  it('stays known if it came by itself with damaged content', async () => {
    const project = await owner.open(id);
    const store = copyOf(owner.store, 'second');
    const second = await at(store).open(id);
    let arrives: (stored: StoredEntry) => void = () => undefined;
    vi.spyOn((second as unknown as { api: { follow: (...given: never[]) => unknown } }).api, 'follow').mockImplementation((_: string, given: typeof arrives) => { arrives = given; return (): void => undefined; });
    const problems: unknown[] = [];
    second.follow((error) => { problems.push(error); });
    await project.createTicket({ title: 'One' });
    const stored = storedIn(owner.store, id).at(-1) as StoredEntry;
    arrives({ ...stored, blocks: stored.blocks.map((data) => Buffer.alloc(data?.length ?? 0)) });
    await (second as unknown as { queue: Promise<void> }).queue;
    expect(problems).toHaveLength(1);
    upTo(1);
    await expect(second.sync()).rejects.toThrow(/named entry 2/);
  });

  it('by another program during an own request is asked for before there is an alarm', async () => {
    const project = await owner.open(id);
    const other = await at(owner.store).open(id);
    const elsewhere = await at(server.store('elsewhere')).open(id);
    let requests = 0;
    // The answer to the first program is still on its way
    const { api } = project as unknown as { api: { call: (...given: unknown[]) => Promise<unknown> } };
    const call = api.call.bind(api);
    vi.spyOn(api, 'call').mockImplementation(async (...given) => {
      const answer = await call(...given);
      if (++requests === 1) {
        await elsewhere.createTicket({ title: 'One' });
        other.past.named(elsewhere.state.head);
      }
      return answer;
    });
    await project.sync();
    expect(titles(project)).toEqual(['One']);
    // Somebody names one that does not exist: asked once more, then it is an alarm
    requests = 0;
    vi.mocked(api.call).mockImplementation(async (...given) => {
      const answer = await call(...given);
      if (++requests === 1) other.past.named({ seq: 9, hash: 'a'.repeat(64) });
      return answer;
    });
    await expect(project.sync()).rejects.toThrow(/named entry 9/);
    expect(requests).toBeGreaterThan(1);
  });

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

  it('stays known also if all of it was one answer that could not be saved', async () => {
    const project = await owner.open(id);
    await project.createTicket({ title: 'One' });
    await project.createTicket({ title: 'Two' });
    const store = server.store('new');
    answers((answer) => ({ ...answer, entries: answer.entries.map((each) => (each.entry.seq < 3 ? each : { ...each, blocks: each.blocks.map(() => null) })) }));
    await expect(at(store).open(id)).rejects.toThrow(/content is missing/);
    upTo(2);
    await expect(at(store).open(id)).rejects.toThrow(/named entry 3/);
    server.tamper = undefined;
    expect(titles(await at(store).open(id))).toEqual(['One', 'Two']);
  });

  it('is no alarm if it belongs to another history the owner has not decided for', async () => {
    const backup = server.backup();
    await (await owner.open(id)).createTicket({ title: 'Mine' });
    const mine = copyOf(owner.store, 'second');
    server.replace(backup);
    const other = at(server.store('elsewhere'));
    await (await other.open(id)).createTicket({ title: 'Other' });
    await expect(at(mine).open(id)).rejects.toThrow(TamperError);
    expect(new Past(id, owner.api, mine, owner.identity).isNamed).toBe(false);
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
  // The next page names less than the one before
  const [start] = (await owner.open(id)).entries as [Entry];
  answers((answer, after) => (after === 0 ? { ...answer, entries: answer.entries.slice(0, 1) } : { ...answer, entries: [], head: headAt([start], 1) }));
  await expect(serverEntries(owner.api, id)).rejects.toThrow(/holds back entries/);
  server.tamper = (req, answer): unknown => (!req.path.endsWith('/chain') ? answer : Number(req.query['after']) === 0 ? { ...answer, entries: answer.entries.slice(0, 1) } : { ...answer, entries: [], head: headAt([start], 1) });
  await expect((await owner.open(id)).past.serverChain()).rejects.toThrow(/holds back entries/);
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

  it('is no alarm any more once the owner has written the board down', async () => {
    const project = await owner.open(id);
    // So many that their head needs more than the first block
    await project.together(async (staged) => { for (let n = 0; n < 150; n++) await staged.createTicket({ title: `Ticket ${String(n)}` }); });
    const ticket = await project.createTicket({ title: 'Secret' });
    await project.deleteTicket(ticket);
    const [early, late] = [copyOf(owner.store, 'early'), copyOf(owner.store, 'late')];
    const content = new Set(contentOf(project, () => true));
    const blocks = project.entries[1]?.blocks.slice(1, 2).map((block) => block.id) as string[];
    expect(blocks.filter((block) => content.has(block))).toEqual([]);
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.purge', objectId: ticket, refers: project.state.head } }], admin: { remove: { blocks, rejected: [] } } });
    await expect(at(early).open(id)).rejects.toThrow(/removes more of entry 2/);
    owner = at(server.store('new computer'));
    server.db.restores.open(id);
    const { head } = (await new Restore(owner).view()).projects[0] as { head: ReviewedHead };
    await new Restore(owner).close(id, { head, acceptLost: true });
    for (const store of [early, late]) {
      expect((await at(store).open(id)).state.closing?.number).toBe(1);
      expect(read(store).state).toEqual((await owner.open(id)).state);
    }
  });

  it('never takes more than content of an entry that comes back in the same answer', async () => {
    const project = await owner.open(id);
    const [kept, ticket] = [await project.createTicket({ title: 'Kept', description: 'x'.repeat(10_000) }), await project.createTicket({ title: 'Secret' })];
    await project.deleteTicket(ticket);
    const store = copyOf(owner.store, 'damaged');
    const whole = new Map(storedIn(owner.store, id).map((stored) => [entryHash(stored.entry), stored]));
    const damaged = store.entries(id)[1] as Entry;
    store.removeBlocks(id, [damaged], () => true);
    await overreach(project, ticket, kept);
    answers((answer) => ({ ...answer, entries: answer.entries.map((stored) => whole.get(entryHash(stored.entry)) ?? stored) }));
    await expect(at(store).open(id)).rejects.toThrow(/removes more of entry 2/);
  });

  it('never takes more than content of what was put aside', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'Secret' });
    const backup = server.backup();
    const store = copyOf(owner.store, 'second');
    const mine = await at(store).open(id);
    const kept = await mine.createTicket({ title: 'Only here', description: 'x'.repeat(10_000) });
    const entry = mine.entries.at(-1) as Entry;
    const content = contentOf(mine, ({ objectId }) => objectId === kept);
    const [head] = entry.blocks.map((block) => block.id).filter((block, index) => index > 0 && !content.includes(block)) as [string];
    owner = await server.restore(backup, owner);
    const { head: reviewed } = (await new Restore(owner).view()).projects[0] as { head: ReviewedHead };
    const closed = await new Restore(owner).close(id, { head: reviewed });
    await (await at(store).open(id)).past.deliver();
    expect(new Past(id, owner.api, store, owner.identity).aside().map(entryHash)).toEqual([entryHash(entry)]);
    await closed.deleteTicket(ticket);
    await submit(owner, closed, { changes: [{ head: { kind: 'ticket.purge', objectId: ticket, refers: closed.state.head } }], admin: { remove: { blocks: [head], rejected: [] } } });
    await expect(at(store).open(id)).rejects.toThrow(/removes more of entry 3/);
    expect(blocksLeft(store, id, [head], [entry])).toEqual([head]);
    // Together with a later decision of the owner it is no alarm, and takes nothing either
    server.db.restores.open(id);
    const { head: last } = (await new Restore(owner).view()).projects[0] as { head: ReviewedHead };
    await new Restore(owner).close(id, { head: last });
    for (const each of [await at(store).open(id), read(store)]) {
      expect(each.state.closing?.number).toBe(2);
      expect(blocksLeft(store, id, [head], [entry])).toEqual([head]);
    }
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

it('nothing is signed if something the owner has just read would be missing', async () => {
  const project = await owner.open(id);
  const ticket = await project.createTicket({ title: 'Read', description: 'Whole' });
  await project.addComment(ticket, 'Read as well');
  await project.sync();
  const { head, members } = project.state;
  const shown = project.state.tickets.get(ticket) as BoardTicket;
  const close = (board: BoardState, purged: readonly string[] = []): Promise<void> => project.close({ number: 1, set: 's', dropped: [], missing: [], lostEpochs: [], members, purge: { project: false, tickets: new Set(purged), blocks: [] } }, head, { entries: new Map(), keys: new Map(), held: new Set(), board });
  const withTicket = (each: BoardTicket): BoardState => ({ ...project.state, tickets: new Map([...project.state.tickets, [each.id, each]]) });
  const other = randomUUID();
  for (const board of [
    withTicket({ ...shown, id: other }), withTicket({ ...shown, texts: { ...shown.texts, blockedReason: 'Gone' } }),
    withTicket({ ...shown, comments: [...shown.comments, ...shown.comments] }), { ...project.state, texts: { ...project.state.texts, description: 'x', more: 'Gone' } },
  ]) await expect(close(board)).rejects.toThrow(/could still be read would be missing/);
  expect(server.db.e2e.entries(id, 0)).toHaveLength(head.seq);
  // What was deleted for good, or could not be read before either, is no reason. Only the server has something against it now
  for (const [board, purged] of [[withTicket({ ...shown, id: other }), [other]], [withTicket({ ...shown, texts: { ...shown.texts, blockedReason: null } }), []]] as const) await expect(close(board, purged)).rejects.not.toThrow(/could still be read/);
});
