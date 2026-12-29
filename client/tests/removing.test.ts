import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileRef } from '../../src/e2e/board.js';
import { entryHash, signEntry, type Admin, type Entry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { blockHash } from '../../src/e2e/block.js';
import { newKey } from '../../src/e2e/cipher.js';
import { generateKeyPair, type KeyPair } from '../../src/e2e/keys.js';
import { pack } from '../../src/e2e/payload.js';
import { wrapProjectKey } from '../../src/e2e/wrapped-key.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { saveDraft } from '../src/attachments.js';
import { Chain } from '../src/chain.js';
import { OwnCopy } from '../src/own-copy.js';
import { isDecided, Past } from '../src/past.js';
import { LOST, TamperError, Workspace, type Project } from '../src/project.js';
import { forgottenAgents, Restore, type ProjectRestore } from '../src/restore.js';
import { forged, keyOf, submit } from './forge.js';
import { blocksLeft, contentOf, loseBlocks, storedIn } from './losing.js';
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

const again = (): Workspace => new Workspace(owner.store.requireIdentity(), owner.store);
const restore = (): Restore => new Restore(owner);
const projectOf = async (): Promise<ProjectRestore> => (await restore().view()).projects.find((project) => project.id === id) as ProjectRestore;
const close = async (): Promise<Project> => {
  const { head, orders } = await projectOf();
  return restore().close(id, { head: head as never, orders: orders.map(({ hash }) => hash), acceptLost: true, acceptGaps: true });
};
const titlesIn = (project: Project): unknown[] => [...project.state.tickets.values()].map(({ texts }) => texts['title']);
/** What the server has of these blocks, in all histories. */
const onServer = (ids: readonly string[]): string[] => {
  const empty = new Set(server.db.e2e.emptyBlockIds(id, '', 10_000, ''));
  return ids.filter((block) => !empty.has(block));
};
/** The same project with two histories: `extra` is only in the one that does not go on. */
async function twoHistories(ticket: string): Promise<{ aside: string[] }> {
  const backup = server.backup();
  const project = await owner.open(id);
  await project.addComment(ticket, 'Only in the other history');
  const aside = contentOf(project, ({ kind }) => kind === 'comment.create');
  owner = await server.restore(backup, owner);
  const view = await projectOf();
  await restore().choose(id, view.histories.find(({ current }) => current)?.common.hash ?? '').catch(() => undefined);
  return { aside };
}

describe('removing for good', () => {
  it('clears the own copy also right after the board was written down', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'Secret' });
    await project.deleteTicket(ticket);
    owner = await server.restore(server.backup(), owner);
    const after = await close();
    const content = contentOf(after, ({ objectId }) => objectId === ticket);
    const { deleted } = after.state.tickets.get(ticket) ?? {};
    await after.purgeTicket(ticket, deleted as never);
    expect(blocksLeft(owner.store, id, content)).toEqual([]);
    // Also the state that was written down
    expect(storedIn(owner.store, id).at(-2)?.blocks.filter((data) => data === null).length).toBeGreaterThan(0);
    expect((await again().open(id)).state.tickets.size).toBe(0);
  });

  it('covers what only another history has', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'Secret' });
    const { head } = project.state;
    const backup = server.backup();
    await project.addComment(ticket, 'Only in the other history');
    const aside = contentOf(project, ({ kind }) => kind === 'comment.create');
    const other = storedIn(owner.store, id);
    // Another computer went on from the backup and has finished the restore
    owner.store.shorten(id, head.seq, () => undefined);
    owner = await server.restore(backup, owner);
    await close();
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: other });
    expect(onServer(aside)).toEqual(aside);
    const after = await owner.open(id);
    await after.deleteTicket(ticket);
    await after.purgeTicket(ticket, after.state.head);
    expect(onServer(aside)).toEqual([]);
    // Whoever never saw that history accepts the order as well
    expect((await new Workspace(owner.identity, server.store('new')).open(id)).state.tickets.size).toBe(0);
  });

  it('leaves blocks that an entry of another history needs, whatever a member says about them', async () => {
    const hermes = await server.agent(owner, 'Hermes', [id]);
    const project = await owner.open(id);
    const theirs = await hermes.open(id);
    const spam = await theirs.createTicket({ title: 'Spam' });
    const fork = project.state.head;
    await project.sync();
    // Only there, and the owner could still bring it over
    const precious = forged(owner, project, { head: fork, changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: 'Precious', column: 'backlog' } }] });
    const own = pack([{ head: { kind: 'comment.create', objectId: randomUUID(), parentId: spam }, content: { body: 'x' } }], { projectId: id, epoch: 1 }, keyOf(project));
    const other = forged(hermes, theirs, { head: fork, changes: [{ head: { kind: 'comment.create', objectId: randomUUID(), parentId: spam }, content: { body: 'Its own' } }] });
    // Its first block says what is in the entry. Without that nobody could read the rest
    const claims = precious.entry.blocks.map((block): StoredEntry => ({
      entry: signEntry(fork, { projectId: id, epoch: 1, time: 1, operationId: randomUUID(), blocks: own.map(({ id: each, data }, index) => ({ id: index === 0 ? each : block.id, hash: blockHash(data) })) }, hermes.identity.keys),
      blocks: [own[0]?.data as Buffer, null],
    }));
    server.tamper = (req, answer): unknown => (req.path.endsWith('/aside') ? { ...answer as object, next: null, entries: [...claims, precious, other], keys: [] } : answer);
    await project.deleteTicket(spam);
    const sent = vi.spyOn(owner.api, 'call');
    // The server does not really have that history, so it refuses. What counts is what the owner has signed
    await expect(project.purgeTicket(spam, project.state.tickets.get(spam)?.deleted as never)).rejects.toThrow();
    const removed = sent.mock.calls.flatMap(([, , body]) => (body as { entry?: Entry } | undefined)?.entry?.admin?.remove?.blocks ?? []);
    for (const { id: block } of precious.entry.blocks) expect(removed).not.toContain(block);
    expect(removed).toContain(other.entry.blocks[1]?.id);
  });

  it('never believes the server which blocks belong to the ticket', async () => {
    const hermes = await server.agent(owner, 'Hermes', [id]);
    const project = await owner.open(id);
    const kept = await project.createTicket({ title: 'Precious', description: 'The only copy' });
    const spam = await (await hermes.open(id)).createTicket({ title: 'Spam' });
    await project.sync();
    const victims = contentOf(project, ({ objectId }) => objectId === kept);
    expect(victims).toHaveLength(1);
    // Entries that say these blocks belong to the other ticket: from a stranger, and from a member
    const key = newKey();
    const forge = (author: KeyPair, block: string): StoredEntry => {
      const packed = pack([{ head: { kind: 'comment.create', objectId: randomUUID(), parentId: spam }, content: { body: 'x' } }], { projectId: id, epoch: 1 }, key);
      const blocks = packed.map(({ id: own, data }, index) => ({ id: index === 0 ? own : block, hash: blockHash(data) }));
      return { entry: signEntry({ seq: 1, hash: 'ab'.repeat(32) }, { projectId: id, epoch: 1, time: 1, operationId: randomUUID(), blocks }, author), blocks: [packed[0]?.data as Buffer, null] };
    };
    const unknown = 'e'.repeat(64);
    const entries = [forge(generateKeyPair(), victims[0] as string), forge(hermes.identity.keys, victims[0] as string), forge(generateKeyPair(), unknown)];
    server.tamper = (req, answer): unknown => (req.path.endsWith('/aside') ? { ...answer as object, next: null, entries, keys: [wrapProjectKey(key, id, 1, owner.identity.owner)] } : answer);
    await project.deleteTicket(spam);
    await project.purgeTicket(spam, project.state.tickets.get(spam)?.deleted as never);
    server.tamper = undefined;
    const removed = project.entries.at(-1)?.admin?.remove?.blocks ?? [];
    expect(removed).toHaveLength(1);
    expect(removed).not.toContain(unknown);
    expect(blocksLeft(owner.store, id, victims)).toEqual(victims);
    expect((await again().open(id)).state.tickets.get(kept)?.texts['description']).toBe('The only copy');
  });

  it('never takes the head of an entry that counts, and the alarm stays', async () => {
    const hermes = await server.agent(owner, 'Hermes', [id]);
    const project = await owner.open(id);
    const kept = await project.createTicket({ title: 'Kept', description: 'x'.repeat(10_000) });
    const ticket = await project.createTicket({ title: 'Secret' });
    await project.deleteTicket(ticket);
    const theirs = await hermes.open(id);
    const entry = project.entries.find((each) => project.changesAt(each.seq).some(({ objectId, kind }) => objectId === kept && kind === 'ticket.create')) as Entry;
    const named = contentOf(project, ({ objectId }) => objectId === kept);
    // The server only knows that the first block is part of the head
    const blocks = entry.blocks.map((block) => block.id).filter((block, index) => index > 0 && !named.includes(block));
    expect(blocks).toHaveLength(1);
    const { deleted } = project.state.tickets.get(ticket) ?? {};
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.purge', objectId: ticket, refers: { seq: deleted?.seq, hash: deleted?.hash } } }], admin: { remove: { blocks, rejected: [] } } });
    for (let attempt = 0; attempt < 2; attempt++) await expect(theirs.sync()).rejects.toThrow(TamperError);
    expect(blocksLeft(hermes.store, id, blocks)).toEqual(blocks);
  });
});

describe('finishing a restore', () => {
  it('removes everything of an entry whose head is gone, and does not call it lost as well', async () => {
    const project = await owner.open(id);
    await project.createTicket({ title: 'Kept' });
    await project.createTicket({ title: 'Gone' });
    const entry = project.entries.at(-1) as Entry;
    owner = await server.restore(server.backup(), owner);
    loseBlocks(server, id, entry.blocks.slice(0, 1).map((block) => block.id), owner.store);
    const after = await close();
    const { admin } = after.entries.at(-1) as Entry;
    expect(admin?.close?.lost).toEqual([]);
    expect(admin?.remove?.blocks).toEqual(expect.arrayContaining(entry.blocks.map((block) => block.id)));
    expect(after.state.tickets.size).toBe(1);
  });

  it('says the same about entries that never counted afterwards, in old and new copies', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'Kept' });
    // One against the rules, one that is not even a change
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.create', objectId: ticket }, content: { title: 'Twice', column: 'backlog' } }] });
    await project.sync();
    await submit(owner, project, { changes: [{ head: { kind: 7, objectId: ticket } }] });
    await project.sync();
    const refused = [...project.state.refused.keys()];
    expect(refused).toHaveLength(2);
    owner = await server.restore(server.backup(), owner);
    const after = await close();
    expect(after.entries.at(-1)?.admin?.remove).toEqual({ blocks: [], rejected: refused });
    const fresh = await new Workspace(owner.identity, server.store('new')).open(id);
    for (const copy of [after, fresh, await again().open(id)]) {
      expect([...copy.state.refused.keys()]).toEqual(refused);
      expect(refused.flatMap((seq) => copy.changesAt(seq))).toEqual([]);
      expect(titlesIn(copy)).toEqual(['Kept']);
    }
    // Even if nothing says that it does not count
    expect(after.withState({ ...after.state, refused: new Map() }).changesAt(refused[1] as number)).toEqual([]);
  });

  it('lets the owner choose how a project begins that the backup does not have', async () => {
    const backup = server.backup();
    const made = await owner.create('After the backup', '', DEFAULT_COLUMNS);
    const [entry] = made.entries as [Entry];
    const [stored] = storedIn(owner.store, made.id) as [StoredEntry];
    // The same project from another computer, with another first entry
    const { projectId, epoch, time, blocks, admin } = entry;
    const twin = { entry: signEntry({ seq: 0, hash: '' }, { projectId, epoch, time, blocks, operationId: randomUUID(), admin: admin as Admin }, owner.identity.keys), blocks: stored.blocks };
    const keys = new Past(made.id, owner.api, owner.store, owner.identity).keys();
    owner = await server.restore(backup, owner);
    // This computer has nothing of it
    owner = new Workspace(owner.identity, server.store('other'));
    await owner.api.call('POST', `/restore/projects/${made.id}/entries`, { entries: [stored, twin], keys });
    const find = async (): Promise<ProjectRestore> => (await restore().view()).projects.find((each) => each.id === made.id) as ProjectRestore;
    const before = await find();
    expect(before).toMatchObject({ head: null, open: true, problem: null, stuck: null });
    expect(before.histories.map(({ hash }) => hash).sort()).toEqual([entry, twin.entry].map(entryHash).sort());
    await expect(restore().choose(made.id, 'f'.repeat(64))).rejects.toThrow(/not there any more/);
    await restore().choose(made.id, entryHash(twin.entry));
    expect((await find()).head).toMatchObject({ seq: 1, hash: entryHash(twin.entry) });
  });

  it('removes what another history has removed, and does not ask whether it is lost', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'Secret' });
    await project.createTicket({ title: 'Kept' });
    const content = contentOf(project, ({ objectId }) => objectId === ticket);
    const backup = server.backup();
    const other = forged(owner, project, { changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: 'Other', column: 'backlog' } }] });
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    const removing = storedIn(owner.store, id);
    owner = await server.restore(backup, owner);
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: removing });
    // The removal counted for a moment. On a computer without a copy, the owner goes on without it
    owner = new Workspace(owner.identity, server.store('other'));
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: [other] });
    await restore().choose(id, entryHash(other.entry));
    const view = await projectOf();
    expect(view.missing).toEqual([]);
    const { head, orders } = view;
    const after = await restore().close(id, { head: head as never, orders: orders.map(({ hash }) => hash) });
    const { admin } = after.entries.at(-1) as Entry;
    expect(admin?.close?.lost).toEqual([]);
    expect(admin?.remove?.blocks).toEqual(expect.arrayContaining(content));
    expect(titlesIn(after)).toEqual(['Kept', 'Other']);
  });

  it('tells the server which state was looked at when another history is chosen', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'T' });
    await twoHistories(ticket);
    const spy = vi.spyOn(server.service.restore, 'choose');
    const { histories } = await projectOf();
    const [{ hash }] = histories as [ProjectRestore['histories'][number]];
    await restore().choose(id, hash);
    expect(spy).toHaveBeenCalledWith(id, { hash, head: hash, set: server.db.restores.dataSet() });
  });

  it('shows a file again that another computer brings back later', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'T' });
    await saveDraft(project, ticket, { title: 'Draft', html: '<p>Back again</p>' });
    const { seq, blocks } = project.state.tickets.get(ticket)?.drafts[0]?.versions[0]?.file as FileRef;
    const whole = storedIn(owner.store, id).slice(seq - 1, seq);
    owner = await server.restore(server.backup(), owner);
    loseBlocks(server, id, blocks, owner.store);
    await close();
    const after = await owner.open(id);
    const file = after.state.tickets.get(ticket)?.drafts[0]?.versions[0]?.file as FileRef;
    expect(() => after.content(file)).toThrow(LOST);
    await after.sync();
    expect(() => after.content(file)).toThrow(LOST);
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: whole });
    const later = await again().open(id);
    expect(() => later.content(file)).toThrow(LOST);
    await later.sync();
    expect(later.content(file).toString()).toBe('<p>Back again</p>');
  });
});

describe('handing over a copy', () => {
  it('goes through all pages of what is wanted, also those it has nothing of', async () => {
    const project = await owner.open(id);
    await project.createTicket({ title: 'T' });
    const own = storedIn(owner.store, id).at(-1);
    const last = own?.entry.blocks.at(-1)?.id as string;
    const sent: { wantedAfter?: string; entries: { blocks: (Buffer | null)[] }[] }[] = [];
    const api = { call: (_method: string, _path: string, body: never): Promise<unknown> => {
      sent.push(body);
      const { wantedAfter } = body as { wantedAfter?: string };
      return Promise.resolve(wantedAfter === undefined ? { wanted: ['0'.repeat(64)], more: true } : { wanted: [last], more: false });
    } };
    await new Past(id, api as never, owner.store, owner.identity).deliver();
    expect(sent.flatMap(({ wantedAfter }) => wantedAfter ?? [])).toEqual(['0'.repeat(64)]);
    expect(sent.at(-1)?.entries.flatMap(({ blocks }) => blocks.filter((data) => data !== null))).toEqual([own?.blocks.at(-1)]);
  });

  it('notices a project key of another history that is not shown', async () => {
    const project = await owner.open(id);
    await server.agent(owner, 'Hermes', [id]);
    await project.sync();
    await project.setMembers([]);
    const keys = new Past(id, owner.api, owner.store, owner.identity).keys();
    expect(new Set(keys.map(({ epoch }) => epoch))).toEqual(new Set([1, 2]));
    const history = Chain.start(id, owner.identity).with(project.entries);
    const own = new OwnCopy(owner, id);
    expect(own.isKeyLacking([history], keys)).toBe(false);
    expect(own.isKeyLacking([history], keys.filter(({ epoch }) => epoch === 1))).toBe(true);
    expect(own.isKeyLacking([], [])).toBe(false);
  });
});

it('follows only a closing entry that is newer than all it ever knew, and that names the own one completely', async () => {
  const project = await owner.open(id);
  await project.createTicket({ title: 'T' });
  const [first] = project.entries as [Entry];
  const at = (seq: number, admin?: Entry['admin']): Entry => ({ ...first, seq, ...(admin === undefined ? {} : { admin }) });
  const closing = (seq: number, number: number, dropped: object[] = []): Entry => at(seq, { close: { number, set: 's', dropped, lost: [] } } as never);
  expect(isDecided([first, at(2)], [first, closing(2, 2)])).toBe(true);
  expect(isDecided([first, at(2)], [first, closing(2, 2)], [closing(5, 2)])).toBe(false);
  const own = closing(2, 1);
  const common = { seq: 1, hash: entryHash(first) };
  expect(isDecided([first, own], [first, closing(2, 2, [{ number: 1, hash: entryHash(own), common }])])).toBe(true);
  expect(isDecided([first, own], [first, closing(2, 2, [{ number: 7, hash: entryHash(own), common }])])).toBe(false);
});

describe('what a loss does not explain', () => {
  it('stays refused when the owner writes the board down', async () => {
    const project = await owner.open(id);
    const [ticket, lost] = [await project.createTicket({ title: 'Secret' }), await project.createTicket({ title: 'Lost' })];
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    const never = randomUUID();
    const { entry } = await submit(owner, project, { changes: [{ head: { kind: 'ticket.update', objectId: never }, content: { priority: 'high' } }] });
    await project.sync();
    expect([...project.state.refused.keys()]).toEqual([entry.seq]);
    const title = contentOf(project, ({ objectId }) => objectId === lost);
    owner = await server.restore(server.backup(), owner);
    let after = await close();
    // Only values are gone, and the head of that entry still says that it is about another ticket
    loseBlocks(server, id, title, owner.store);
    for (const isLost of [false, true]) {
      if (isLost) { server.db.restores.open(id); after = await close(); }
      expect([...after.state.tickets.keys()]).toEqual([lost]);
      expect(after.state.refused.has(entry.seq)).toBe(true);
    }
  });

  it('is no ticket if only the content of another one is gone', async () => {
    const project = await owner.open(id);
    const lost = await project.createTicket({ title: 'Lost' });
    const never = randomUUID();
    const { entry } = await submit(owner, project, { changes: [{ head: { kind: 'ticket.update', objectId: never }, content: { priority: 'high' } }] });
    await project.sync();
    loseBlocks(server, id, contentOf(project, ({ objectId }) => objectId === lost), owner.store);
    server.db.restores.open(id);
    const after = await close();
    expect([...after.state.tickets.keys()]).toEqual([lost]);
    expect(after.state.refused.has(entry.seq)).toBe(true);
  });
});

describe('two ways a project begins', () => {
  it('can be finished although the other one was finished before, and nothing in common is named', async () => {
    const backup = server.backup();
    const made = await owner.create('After the backup', '', DEFAULT_COLUMNS);
    const [stored] = storedIn(owner.store, made.id) as [StoredEntry];
    const { projectId, epoch, time, blocks, admin } = stored.entry;
    const twin = { entry: signEntry({ seq: 0, hash: '' }, { projectId, epoch, time, blocks, operationId: randomUUID(), admin: admin as Admin }, owner.identity.keys), blocks: stored.blocks };
    server.db.restores.open(made.id);
    const find = async (): Promise<ProjectRestore> => (await restore().view()).projects.find((each) => each.id === made.id) as ProjectRestore;
    await restore().close(made.id, { head: (await find()).head as never });
    const finished = storedIn(owner.store, made.id);
    expect(finished).toHaveLength(2);
    const keys = new Past(made.id, owner.api, owner.store, owner.identity).keys();
    owner = await server.restore(backup, owner);
    owner = new Workspace(owner.identity, server.store('other'));
    await owner.api.call('POST', `/restore/projects/${made.id}/entries`, { entries: [...finished, twin], keys });
    await restore().choose(made.id, entryHash(twin.entry));
    const { head, orders } = await find();
    const after = await restore().close(made.id, { head: head as never, orders: orders.map(({ hash }) => hash), acceptGaps: true });
    expect(after.entries.at(-1)?.admin?.close).toMatchObject({ number: 2, dropped: [] });
    expect(after.state.texts['name']).toBe('After the backup');
  });
});

describe('a file of which', () => {
  it('only a part is gone is lost, and not damaged in this copy', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'T' });
    await saveDraft(project, ticket, { title: 'Draft', html: 'x'.repeat(20_000) });
    const fileOf = (from: Project): FileRef => from.state.tickets.get(ticket)?.drafts[0]?.versions[0]?.file as FileRef;
    const { seq, blocks } = fileOf(project);
    expect(blocks).toHaveLength(3);
    const whole = storedIn(owner.store, id).slice(seq - 1, seq);
    loseBlocks(server, id, blocks.slice(1, 2), owner.store);
    server.db.restores.open(id);
    const after = await close();
    expect(() => after.content(fileOf(after))).toThrow(LOST);
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: whole });
    await after.sync();
    expect(after.content(fileOf(after)).toString()).toBe('x'.repeat(20_000));
  });

  it('another one is in the same entry is asked for by itself', async () => {
    const project = await owner.open(id);
    const ticket = await project.createTicket({ title: 'T' });
    await project.together(async (staged) => { for (const html of ['<p>One</p>', '<p>Two</p>']) await saveDraft(staged, ticket, { title: html, html }); });
    const filesOf = (from: Project): FileRef[] => from.state.tickets.get(ticket)?.drafts.map(({ versions }) => versions[0]?.file as FileRef) ?? [];
    const { seq } = filesOf(project)[0] as FileRef;
    const whole = storedIn(owner.store, id).slice(seq - 1, seq);
    loseBlocks(server, id, filesOf(project).flatMap(({ blocks }) => blocks), owner.store);
    server.db.restores.open(id);
    const after = await close();
    const [one, two] = filesOf(after) as [FileRef, FileRef];
    expect(one.seq).toBe(two.seq);
    expect(() => after.content(one)).toThrow(LOST);
    await after.sync();
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: whole });
    expect(() => after.content(two)).toThrow(LOST);
    await after.sync();
    expect(after.content(two).toString()).toBe('<p>Two</p>');
  });
});

it('an agent that was removed from one project is still known from another one, whichever comes first', () => {
  const list = (...ids: string[]): Entry => ({ admin: { access: { members: ids.map((agentId) => ({ agentId, name: agentId.toUpperCase() })) } } }) as never;
  const chains: Record<string, Entry[]> = { a: [list('hermes')], b: [list('hermes'), list()] };
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const store = { projectIds: (): string[] => order, entries: (project: string): Entry[] => chains[project] ?? [] };
    expect(forgottenAgents({ store } as never, [])).toEqual([{ id: 'hermes', name: 'HERMES' }]);
    expect(forgottenAgents({ store } as never, [{ id: 'hermes' }])).toEqual([]);
  }
  expect(forgottenAgents({ store: { projectIds: () => ['b'], entries: () => chains['b'] } } as never, [])).toEqual([]);
});
