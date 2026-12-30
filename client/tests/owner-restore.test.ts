import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fingerprint, generateKeyPair, keyId, type KeyPair, type PublicKeys } from '../../src/e2e/keys.js';
import { unwrapProjectKey, wrapProjectKey, wrappedKeyHash, type WrappedKey } from '../../src/e2e/wrapped-key.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { OwnerDoor, type NewPasskey } from '../src/owner.js';
import { ownerStatus } from '../src/owner-projects.js';
import { LOST, Project, textOf, Workspace } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { ticketViews } from '../src/view.js';
import { Restore, type ReviewedHead, type ProjectRestore } from '../src/restore.js';
import { lostChanges } from '../src/after-restore.js';
import { Invitation, pairAgent } from '../src/pairing.js';
import { replaceOwner } from '../src/replace-owner.js';
import { entryHash, type Entry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { DraftVersion } from '../../src/e2e/attachments.js';
import { signOwnerLine } from '../../src/e2e/owner-change.js';
import { saveDraft } from '../src/attachments.js';
import { htmlOf } from '../src/attachment-view.js';
import type { Identity } from '../src/store.js';
import { forged, keyOf, submit } from './forge.js';
import { blocksLeft, contentOf, loseBlocks, snapshot, storedIn } from './losing.js';
import { ADMIN_KEY, codeOf, TestServer, titles } from './server.js';

// Several computers with real keys, next to all other tests
vi.setConfig({ testTimeout: 60_000 });

const OLD = 'correct-Horse7battery staple';
const NEW = 'another-Horse8battery staple';
let announced: string[] = [];
let server: TestServer;
beforeEach(async () => { announced = []; server = await new TestServer().start(); });
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

interface Factors { password: string; phrase: string; passkeys: NewPasskey[] }
interface Computer { door: OwnerDoor; identity: Identity; workspace: Workspace }
const newPasskey = (): NewPasskey => ({ credentialId: randomBytes(32).toString('base64'), name: 'Key', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });
const at = (door: OwnerDoor, identity: Identity): Computer => ({ door, identity, workspace: door.workspaceOf(identity) });
/** Also what a person runs again after a restore. */
const init = (name: string): Promise<OwnerDoor> => OwnerDoor.connect(server.store(name), server.address, server.fingerprint, ADMIN_KEY, (text) => { announced.push(text); });
const enter = async (name: string, { password, phrase }: Factors, file?: unknown): Promise<Computer> => {
  const door = await init(name);
  const result = await door.unlock({ password, phrase }, file);
  return at(door, 'compare' in result ? await door.confirm() : result);
};
const setUp = async (): Promise<Computer & { factors: Factors }> => {
  const door = await init('laptop');
  const factors = { password: OLD, phrase: (await door.state()).offer?.phrase as string, passkeys: [newPasskey()] };
  return { ...at(door, await door.protect(factors)), factors };
};
const newFactors = (door: OwnerDoor, password: string): Factors => {
  door.requestChange('keys');
  return { password, phrase: door.prepareChange(codeOf(announced)).phrase, passkeys: [newPasskey()] };
};
const newSplit = async ({ door }: Computer, password = OLD): Promise<Factors> => {
  door.requestChange('factors');
  const factors = { password, phrase: door.beginChange(codeOf(announced)).phrase, passkeys: [newPasskey()] };
  await door.protect(factors);
  return factors;
};
const newKeys = async ({ door }: Computer, password = NEW): Promise<Computer & { factors: Factors }> => {
  const factors = newFactors(door, password);
  return { ...at(door, await door.change({ ...factors, adminKey: ADMIN_KEY })), factors };
};
/** Which of these blocks the server still has. */
const onServer = (id: string, blocks: readonly string[]): string[] => server.db.e2e.entries(id, 0).flatMap((stored) => stored.blocks.flatMap((data, index) => { const block = stored.entry.blocks[index]?.id as string; return data !== null && blocks.includes(block) ? [block] : []; }));
const numberOnServer = (): number => (JSON.parse(server.db.getSetting('e2e_owner_vault') as string) as { vault: { number: number } }).vault.number;

describe('the split of the master key after a restore', () => {
  it('Nur die Phrase gewechselt: the computer that is set up stores the current split again, then the old phrase opens nothing', async () => {
    const laptop = await setUp();
    const backup = server.backup();
    const factors = await newSplit(laptop);
    server.replaceAndRun(backup);
    // The old session has ended: without "init" only the local copy opens
    const offline = OwnerDoor.open(server.store('laptop'), () => undefined);
    const identity = await offline.unlock({ password: OLD, phrase: factors.phrase }) as Identity;
    await expect(new Restore(offline.workspaceOf(identity)).view()).rejects.toThrow();
    await enter('laptop', factors);
    await enter('empty', factors);
    await expect(enter('other', laptop.factors)).rejects.toThrow();
  });

  it('Alle Faktoren und die Eigentümerschlüssel gewechselt: the new factors open, and the server has the current split again', async () => {
    const laptop = await setUp();
    const backup = server.backup();
    const changed = await newKeys(laptop);
    changed.door.lock();
    server.replaceAndRun(backup);
    const back = await enter('laptop', changed.factors);
    expect(fingerprint(back.identity.owner)).toBe(fingerprint(changed.identity.owner));
    expect((await enter('empty', changed.factors)).identity.owner).toEqual(back.identity.owner);
    await expect(enter('other', laptop.factors)).rejects.toThrow();
  });

  it('Ohne eingerichteten Rechner: the recovery file and two new factors are enough, without the file it fails', async () => {
    const laptop = await setUp();
    const backup = server.backup();
    const changed = await newKeys(laptop);
    const file = changed.door.recoveryFile();
    server.replaceAndRun(backup);
    await expect(enter('empty', changed.factors)).rejects.toThrow();
    const back = await enter('empty', changed.factors, file);
    expect(back.identity.owner).toEqual(changed.identity.owner);
    await enter('second', changed.factors);
  });

  it.each([1, 2])('Backup mit Aufteilung 1: two splits from the same one are a conflict, whatever their numbers (%i changes)', async (changes) => {
    const laptop = await setUp();
    await enter('office', laptop.factors);
    const backup = server.backup();
    let atLaptop = laptop.factors;
    for (let count = 0; count < changes; count++) atLaptop = await newSplit(laptop);
    server.replaceAndRun(backup);
    const atOffice = await newSplit(await enter('office', laptop.factors));

    const door = await init('laptop');
    const before = server.db.getSetting('e2e_owner_vault');
    expect((await door.state()).warning).toMatch(/two places/);
    const back = await enter('laptop', atLaptop);
    // Kept, nothing replaced
    expect(server.db.getSetting('e2e_owner_vault')).toBe(before);
    await expect(back.door.change({ ...newFactors(back.door, NEW), adminKey: ADMIN_KEY })).rejects.toThrow(/two places/);
    const number = numberOnServer();
    const both = await newSplit(back, NEW);
    expect(numberOnServer()).toBeGreaterThan(Math.max(number, changes + 1));
    expect((await back.door.state()).warning).toBeNull();
    await enter('empty', both);
    for (const former of [laptop.factors, atLaptop, atOffice]) await expect(enter('other', former)).rejects.toThrow();
  });

  it('Aufteilung im Konflikt: the factors of the other one open as well', async () => {
    const laptop = await setUp();
    await enter('office', laptop.factors);
    const backup = server.backup();
    await newSplit(laptop);
    server.replaceAndRun(backup);
    const atOffice = await newSplit(await enter('office', laptop.factors), NEW);
    const back = await enter('laptop', atOffice);
    const both = await newSplit(back, NEW);
    await enter('empty', both);
  });
});

describe('earlier owner keys after a restore', () => {
  it('Dieb mit altem Eigentümerschlüssel: cannot confirm the earlier key against a computer that knows the current one', async () => {
    const laptop = await setUp();
    const { id } = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const backup = server.backup();
    const changed = await newKeys(laptop);
    const project = await changed.workspace.open(id);
    await project.changeOwner(new Set(project.state.members.map(({ keys }) => keyId(keys))), project.state.head);
    server.replaceAndRun(backup);
    // The thief has the old factors and even the admin key
    await enter('thief', laptop.factors);
    await expect(enter('laptop', changed.factors)).rejects.toThrow(/earlier keys of the owner/);
    // A new run of the command ends the access of the thief, and the current keys count again
    server.replaceAndRun(backup);
    const back = await enter('laptop', changed.factors);
    const view = await new Restore(back.workspace).view();
    expect(view.projects).toMatchObject([{ id, problem: null, open: true }]);
  });
});

describe('an agent that returns after the owner has new keys', () => {
  it('Agent offline bei Abschluss und Schlüsselwechsel: the alarm ends after confirming, his entries are kept aside, and an old key cannot close', async () => {
    const laptop = await setUp();
    const { id } = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const hermes = await server.agent(laptop.workspace, 'Hermes', [id]);
    await (await hermes.open(id)).createTicket({ title: 'Before' });
    const backup = server.backup();
    await (await hermes.open(id)).createTicket({ title: 'Lost' });
    server.replaceAndRun(backup);
    let back = await enter('laptop', laptop.factors);
    const [found] = (await new Restore(back.workspace).view()).projects;
    await new Restore(back.workspace).close(id, { head: found?.head as ReviewedHead });
    const oldKeys = back.identity.keys;
    back = await newKeys(back);
    const project = await back.workspace.open(id);
    await project.changeOwner(new Set(project.state.members.map(({ keys }) => keyId(keys))), project.state.head);
    await project.createTicket({ title: 'Goes on' });

    // Pairing again confirms the new owner, and gives him check access first
    const { store } = hermes;
    await expect(new Workspace(store.requireIdentity(), store).open(id)).rejects.toThrow();
    // His access has ended, so he cannot ask for the new keys
    await expect(replaceOwner(store, () => Promise.resolve(fingerprint(back.identity.owner)))).rejects.toThrow();
    const invitation = new Invitation(back.workspace, { id: hermes.identity.agentId as string, name: 'Hermes' }, []);
    await invitation.start();
    await expect(pairAgent(store, invitation.code, () => undefined, 10)).rejects.toThrow(/terminal/);
    const paired = pairAgent(store, invitation.code, () => undefined, 10, () => Promise.resolve(fingerprint(back.identity.owner)));
    paired.catch(() => undefined);
    await expect.poll(() => invitation.check()).not.toBeNull();
    await invitation.approve();
    const returned = new Workspace(await paired, store);
    await new Restore(back.workspace).grant(hermes.identity.agentId as string, [id]);
    expect(keyId(returned.identity.owner)).toBe(keyId(back.identity.owner));
    await returned.refresh().catch(() => undefined);
    expect(lostChanges(store).flatMap(({ changes }) => changes.map(({ kind }) => kind))).toEqual(['ticket.create']);

    // Whoever has the former key cannot sign a closing entry any more
    const { head, closing, epoch } = project.state;
    const { set } = await back.workspace.api.call<{ set: string }>('GET', '/restore');
    const { access } = project.entries.filter(({ admin }) => admin?.access !== undefined).at(-1)?.admin ?? {};
    if (access === undefined) throw new Error('No members');
    const stored = forged(back.workspace, project, { author: oldKeys, epoch: epoch + 1, key: randomBytes(32), changes: [{ head: { kind: 'state.project', objectId: id }, content: {} }], admin: { close: { number: (closing?.number ?? 0) + 1, set, dropped: [], lost: [] }, access } });
    await expect(back.workspace.api.call('POST', `/projects/${id}/entries`, { ...stored, keys: [] })).rejects.toThrow(/unknown member/);
    expect((await back.workspace.open(id)).state.head).toEqual(head);
  });
});

describe('two confirmed histories with deletions of a former owner key', () => {
  /** The server has the second history. The first one comes from a computer that was switched off. */
  const twice = async (): Promise<{ back: Computer; early: Workspace; id: string; x: string; y: string; content: readonly string[] }> => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('Unknown at the change', '', DEFAULT_COLUMNS);
    const { id } = project;
    const [x, y] = [await project.createTicket({ title: 'X', description: 'Text' }), await project.createTicket({ title: 'Y' })];
    const content = contentOf(project, ({ objectId }) => objectId === x);
    const start = project.state.head.seq;
    const backup = server.backup();
    const history = async (title: string, ticket: string): Promise<Computer> => {
      server.replaceAndRun(backup);
      const at = await enter('laptop', laptop.factors);
      const found = (await new Restore(at.workspace).view()).projects.find((each) => each.id === id);
      const open = await new Restore(at.workspace).close(id, { head: found?.head as ReviewedHead });
      await open.createTicket({ title });
      await open.deleteTicket(ticket);
      await open.purgeTicket(ticket, open.state.head);
      return at;
    };
    await history('Only in the first', x);
    const copy = server.store('early');
    fs.cpSync(laptop.workspace.store.directory, copy.directory, { recursive: true });
    // Nobody remembers the first one
    laptop.workspace.store.shorten(id, start, () => undefined);
    const back = await newKeys(await history('Only in the second', y));
    copy.saveIdentity(back.identity);
    const early = new Workspace(back.identity, copy);
    await early.open(id).catch(() => undefined);
    return { back, early, id, x, y, content };
  };
  const titlesOf = (project: Project): string[] => ticketViews(project).map(({ title }) => title).sort();
  const viewOf = async ({ workspace }: Computer, id: string): Promise<ProjectRestore> => (await new Restore(workspace).view()).projects.find((project) => project.id === id) as ProjectRestore;

  it('Beide Löschaufträge ablehnen: neither history can be chosen, it goes on from the last common entry, and both computers follow', async () => {
    const { back, early, id, x, y } = await twice();
    const restore = new Restore(back.workspace);
    const view = await viewOf(back, id);
    expect(view).toMatchObject({ formerOwner: true, back: { takeover: null }, orders: [{ certain: false }, { certain: false }] });
    // The closing entry before the deletion is signed with the former key as well
    expect(view.histories.map(({ disputed }) => disputed.map(({ closing }) => closing !== null))).toEqual([[true, false], [true, false]]);
    const { head } = view;
    for (const { hash } of view.histories) await expect(restore.choose(id, hash)).rejects.toThrow(/may be forged/);
    await expect(restore.choose(id, 'a'.repeat(64))).rejects.toThrow(/not there any more/);
    await expect(restore.close(id, { head: head as never })).rejects.toThrow(/earlier owner keys/);
    await expect(restore.close(id, { head: head as never, confirmOwner: true })).rejects.toThrow(/may be forged/);

    await restore.choose(id, view.back?.hash as string);
    const chosen = await viewOf(back, id);
    expect(chosen).toMatchObject({ head: { hash: view.back?.hash }, back: null });
    // Somebody else writes between the change to the new keys and the closing entry
    const { changeOwner } = Project.prototype;
    const changed = vi.spyOn(Project.prototype, 'changeOwner').mockImplementation(async function (this: Project, ...given) {
      await changeOwner.apply(this, given);
      (this.entries as Entry[]).push({ ...this.entries.at(-1) as Entry, prev: 'a'.repeat(64) });
    });
    await expect(restore.close(id, { head: chosen.head as never, confirmOwner: true })).rejects.toThrow(/changed since you looked at it/);
    changed.mockRestore();
    // The project belongs to the new keys now, and the owner looks again
    const project = await restore.close(id, { head: (await viewOf(back, id)).head as never });
    expect(project.state.closing?.number).toBe(2);
    const { close, remove } = project.entries.at(-1)?.admin ?? {};
    expect(close?.dropped).toHaveLength(2);
    expect(remove).toBeUndefined();
    for (const { identity, store } of [back.workspace, early]) {
      const copy = await new Workspace(identity, store).open(id);
      expect(titlesOf(copy)).toEqual(['X', 'Y']);
      expect(copy.state.tickets.get(x)?.texts['description']).toBe('Text');
      expect(copy.warning).toBeNull();
    }
    expect((await new Rescue(back.workspace).view(id)).tickets.map(({ title }) => title)).toEqual(expect.arrayContaining(['Only in the first', 'Only in the second']));
    await project.createTicket({ title: 'Goes on' });
    expect(project.state.tickets.has(y)).toBe(true);
  });

  it.each(['one history', 'two histories'])('Abgelehnter Auftrag vor der Abzweigung, %s: it goes on from the entry before the first one, and another computer brings the content back', async (kind) => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('Stolen key', '', DEFAULT_COLUMNS);
    const { id } = project;
    const all: string[] = [];
    for (const title of ['X', 'Y', 'Z']) all.push(await project.createTicket({ title, description: `Text of ${title}` }));
    const [x, y, z] = all as [string, string, string];
    // This computer has seen nothing of the deletions
    const older = server.store('older');
    fs.cpSync(laptop.workspace.store.directory, older.directory, { recursive: true });
    const purge = async (open: Project, ticket: string): Promise<void> => { await open.deleteTicket(ticket); await open.purgeTicket(ticket, open.state.head); };
    await purge(project, z);
    let at: Computer = laptop;
    let first: StoredEntry[] = [];
    if (kind === 'two histories') {
      const backup = server.backup();
      const start = project.state.head.seq;
      for (const ticket of [x, y]) {
        first = storedIn(laptop.workspace.store, id);
        laptop.workspace.store.shorten(id, start, () => undefined);
        server.replaceAndRun(backup);
        at = await enter('laptop', laptop.factors);
        const { head } = await viewOf(at, id);
        await purge(await new Restore(at.workspace).close(id, { head: head as never }), ticket);
      }
    }
    const back = await newKeys(at);
    const restore = new Restore(back.workspace);
    if (first.length > 0) await back.workspace.api.call('POST', `/restore/projects/${id}/entries`, { entries: first });
    older.saveIdentity(back.identity);
    const other = new Workspace(back.identity, older);

    const view = await viewOf(back, id);
    expect(view.histories).toHaveLength(kind === 'two histories' ? 2 : 1);
    const order = view.orders.reduce((a, b) => (a.seq < b.seq ? a : b));
    expect(view.back?.seq).toBe(order.seq - 1);
    // The one before the split, and the last common entry if each history has another one
    expect(view.steps.map((step) => step.order)).toEqual(kind === 'two histories' ? [order.hash, null] : [order.hash]);
    await restore.choose(id, view.back?.hash as string);
    // Nothing of it comes back by itself, and the content is named until a computer brings it
    expect(await viewOf(back, id)).toMatchObject({ head: { hash: view.back?.hash }, back: null, missing: [{ ticketId: z }] });
    await new Restore(other).view();
    const chosen = await viewOf(back, id);
    expect(chosen).toMatchObject({ head: { hash: view.back?.hash }, missing: [] });
    const closed = await restore.close(id, { head: chosen.head as never, confirmOwner: true });
    // The mark of the deletion came before the order
    await closed.restoreTicket(z);
    for (const { identity, store } of [back.workspace, other]) {
      const copy = await new Workspace(identity, store).open(id);
      expect(titlesOf(copy)).toEqual(['X', 'Y', 'Z']);
      expect(all.map((ticket) => copy.state.tickets.get(ticket)?.texts['description'])).toEqual(['Text of X', 'Text of Y', 'Text of Z']);
    }
  });

  it('Abgelehnter Auftrag nach einem bestätigten: it goes on from the entry before the first refused one', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('Two orders', '', DEFAULT_COLUMNS);
    const { id } = project;
    const [x, y] = [await project.createTicket({ title: 'X' }), await project.createTicket({ title: 'Y' })];
    for (const ticket of [x, y]) {
      await project.createTicket({ title: `Before ${ticket === x ? 'X' : 'Y'}` });
      await project.deleteTicket(ticket);
      await project.purgeTicket(ticket, project.state.head);
    }
    const back = await newKeys(laptop);
    const restore = new Restore(back.workspace);
    const view = await viewOf(back, id);
    const [first, second, ...more] = view.steps;
    expect(more).toEqual([]);
    expect(view.back?.hash).toBe(first?.hash);
    const orders = [first?.order as string];
    // Not the state before the confirmed one, and not without a decision about it
    await expect(restore.choose(id, first?.hash as string, orders)).rejects.toThrow(/not there any more/);
    await expect(restore.choose(id, second?.hash as string)).rejects.toThrow(/not there any more/);
    await restore.choose(id, second?.hash as string, orders);
    const { head, histories } = await viewOf(back, id);
    expect(head?.hash).toBe(second?.hash);
    expect(histories.find(({ current }) => current)?.orders).toEqual(orders);
    await expect(restore.close(id, { head: head as never, confirmOwner: true, acceptLost: true })).rejects.toThrow(/may be forged/);
    const closed = await restore.close(id, { head: head as never, confirmOwner: true, orders, acceptLost: true });
    expect([closed.state.tickets.has(x), closed.state.tickets.has(y)]).toEqual([false, true]);
    expect(titlesOf(closed)).toEqual(['Before X', 'Before Y']);
  });

  it('Löschaufträge ohne Rücksicherung: the change of the owner keys waits until each of them was decided', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('Never restored', '', DEFAULT_COLUMNS);
    const { id } = project;
    const ticket = await project.createTicket({ title: 'X' });
    const back = await newKeys(laptop);
    const restore = new Restore(back.workspace);
    await expect(restore.requireUndisputed(id)).resolves.toBeUndefined();
    // Whoever has the former key deletes
    const thief = new Workspace(laptop.identity, server.store('thief'));
    server.service.e2e.storeOwner(laptop.identity.owner, null);
    const stolen = await thief.open(id);
    await stolen.deleteTicket(ticket);
    await stolen.purgeTicket(ticket, stolen.state.head);
    server.service.e2e.storeOwner(back.identity.owner, signOwnerLine(back.identity.keys, back.identity.former ?? []));
    server.service.e2e.checkAgain();

    await expect(restore.requireUndisputed(id)).rejects.toThrow(/may be forged/);
    const view = await viewOf(back, id);
    expect(view).toMatchObject({ open: false, formerOwner: true, orders: [{ certain: false }] });
    const decision = { head: view.head as never, confirmOwner: true };
    await expect(restore.close(id, decision)).rejects.toThrow(/may be forged/);
    const closed = await restore.close(id, { ...decision, orders: view.histories[0]?.orders });
    expect(closed.warning).toBeNull();
    expect(titlesOf(closed)).toEqual([]);
    await expect(restore.requireUndisputed(id)).resolves.toBeUndefined();
  });

  it('Aufträge des gewünschten Verlaufs bestätigen: only then it can be chosen, and the other order has no effect', async () => {
    const { back, id, x, y, content } = await twice();
    const restore = new Restore(back.workspace);
    const view = await viewOf(back, id);
    // Not even the history the server has now
    await expect(restore.requireUndisputed(id)).rejects.toThrow(/may be forged/);
    const { hash, orders } = view.histories.find(({ current }) => !current) as ProjectRestore['histories'][number];
    await restore.choose(id, hash, orders);
    await expect(restore.requireUndisputed(id)).rejects.toThrow(/may be forged/);
    const { head } = await viewOf(back, id);
    const project = await restore.close(id, { head: head as never, confirmOwner: true, orders });
    expect([project.state.tickets.has(x), project.state.tickets.has(y)]).toEqual([false, true]);
    expect(titlesOf(project)).toEqual(['Only in the first', 'Y']);
    // On the server the content is gone only now
    expect(content.length).toBeGreaterThan(0);
    expect(onServer(id, content)).toEqual([]);
  });
});

it.each([false, true])('Anderer Rechner des Eigentümers: is a member after the restore only if it was compared (%s)', async (isCompared) => {
  const laptop = await setUp();
  const { id } = await laptop.workspace.create('Shared', '', DEFAULT_COLUMNS);
  const office = await enter('office', laptop.factors);
  await office.workspace.join(await office.workspace.refresh());
  const start = server.backup();
  server.replaceAndRun(start);
  const back = await enter('laptop', laptop.factors);
  const restore = new Restore(back.workspace);
  const [at] = (await restore.view()).projects;
  const key = keyId(office.identity.computer?.keys.publicKeys as PublicKeys);
  expect(at?.computers.map((computer) => computer.key)).toContain(key);
  const closed = await restore.close(id, { head: at?.head as never, computers: isCompared ? [key] : [] });
  expect(closed.state.members.some(({ keys }) => keyId(keys) === key)).toBe(isCompared);
  expect(closed.state.wrappedKeys.has(`${String(closed.state.epoch)}/${key}`)).toBe(isCompared);
});

it('Gefälschter Verlauf mit dem alten Schlüssel, Löschaufträge für alle Tickets: none of them counts, everything stays, and it cannot be chosen', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('Attacked', '', DEFAULT_COLUMNS);
  const { id } = project;
  const hermes = await server.agent(laptop.workspace, 'Hermes', [id]);
  const tickets = [await project.createTicket({ title: 'X', description: 'Text of X' }), await project.createTicket({ title: 'Y', description: 'Text of Y' })];
  await project.addComment(tickets[0] as string, 'Comment on X');
  await hermes.open(id);
  const content = contentOf(project, ({ kind }) => kind === 'ticket.create' || kind === 'comment.create');
  expect(content.length).toBeGreaterThanOrEqual(3);
  const start = server.backup();
  const back = await newKeys(laptop);
  const real = await back.workspace.open(id);
  await real.changeOwner(new Set(), real.state.head);
  await real.createTicket({ title: 'Real work' });
  const backup = server.backup();

  // With the old key: a closing entry, a mark and an order for every ticket, and something useful in between
  server.replace(start);
  server.db.restores.open(id);
  server.service.e2e.checkAgain();
  const thief = new Workspace({ ...laptop.identity, credential: server.service.signIn(ADMIN_KEY) as string }, server.store('thief'));
  const [at] = (await new Restore(thief).view()).projects;
  const wrongOne = await new Restore(thief).close(id, { head: at?.head as never });
  const useful = await wrongOne.createTicket({ title: 'Useful' });
  for (const ticket of tickets) {
    await wrongOne.deleteTicket(ticket);
    await wrongOne.purgeTicket(ticket, wrongOne.state.head);
  }
  const delivered = { entries: storedIn(thief.store, id), keys: wrongOne.past.keys() };

  server.replaceAndRun(backup);
  const owner = await enter('laptop', back.factors);
  await owner.workspace.api.call('POST', `/restore/projects/${id}/entries`, delivered);
  const restore = new Restore(owner.workspace);
  const viewOf = async (): Promise<ProjectRestore> => (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
  const view = await viewOf();
  expect(view.histories).toHaveLength(2);
  const wrong = view.histories.find(({ current }) => !current) as ProjectRestore['histories'][number];
  expect(view.histories.find(({ current }) => current)).toMatchObject({ orders: [], disputed: [] });
  // Each is named with its title, as one that may be forged
  expect(view.orders.map(({ certain, tickets: named }) => [certain, ...named.map(({ title }) => title)]).sort()).toEqual([[false, 'X'], [false, 'Y']]);
  expect(wrong.disputed.map(({ closing, tickets: named }) => [closing !== null, named.length])).toEqual([[true, 0], [false, 1], [false, 1]]);
  await expect(restore.choose(id, wrong.hash)).rejects.toThrow(/may be forged/);
  for (const left of wrong.orders) await expect(restore.choose(id, wrong.hash, wrong.orders.filter((hash) => hash !== left))).rejects.toThrow(/may be forged/);

  const closed = await restore.close(id, { head: view.head as never });
  expect(ticketViews(closed).map(({ title, description }) => [title, description]).sort()).toEqual([['Real work', ''], ['X', 'Text of X'], ['Y', 'Text of Y']]);
  expect(closed.entries.at(-1)?.admin?.close).toBeDefined();
  expect(closed.entries.at(-1)?.admin?.remove).toBeUndefined();
  // On the server, in the copy of the owner and in the one of the agent, who has followed
  const invitation = new Invitation(owner.workspace, { id: hermes.identity.agentId as string, name: 'Hermes' }, [id]);
  await invitation.start();
  const paired = pairAgent(hermes.store, invitation.code, () => undefined, 10, () => Promise.resolve(fingerprint(owner.identity.owner)));
  paired.catch(() => undefined);
  await expect.poll(() => invitation.check()).not.toBeNull();
  await invitation.approve();
  const agent = await new Workspace(await paired, hermes.store).open(id);
  expect(ticketViews(agent).map(({ title }) => title).sort()).toEqual(['Real work', 'X', 'Y']);
  expect(onServer(id, content)).toEqual(content);
  for (const store of [owner.workspace.store, hermes.store]) expect(blocksLeft(store, id, content)).toEqual(content);
  // The other changes of the forged history can still be read and saved
  const rescue = new Rescue(owner.workspace);
  expect((await rescue.view(id)).tickets.map(({ title }) => title)).toContain('Useful');
  expect(ticketViews(await rescue.bring(await rescue.view(id), 'Saved', [useful])).map(({ title }) => title)).toEqual(['Useful']);
});

it('Löschauftrag bestätigt, späteren Abschluss abgelehnt: both are decided one by one in the same way', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('Mixed', '', DEFAULT_COLUMNS);
  const { id } = project;
  const x = await project.createTicket({ title: 'X' });
  await project.deleteTicket(x);
  await project.purgeTicket(x, project.state.head);
  await project.createTicket({ title: 'Kept' });
  server.replaceAndRun(server.backup());
  const at = await enter('laptop', laptop.factors);
  const head = async (of: Computer): Promise<ProjectRestore> => (await new Restore(of.workspace).view()).projects.find((each) => each.id === id) as ProjectRestore;
  await new Restore(at.workspace).close(id, { head: (await head(at)).head as never });
  const back = await newKeys(at);
  const restore = new Restore(back.workspace);
  const { steps, histories } = await head(back);
  expect(steps.map(({ order }) => order)).toEqual(histories[0]?.disputed.map(({ hash }) => hash));
  expect(histories[0]?.disputed.map(({ closing }) => closing !== null)).toEqual([false, true]);
  const [purge, closing] = steps;
  const orders = [purge?.order as string];
  await expect(restore.choose(id, closing?.hash as string)).rejects.toThrow(/not there any more/);
  await restore.choose(id, closing?.hash as string, orders);
  const closed = await restore.close(id, { head: (await head(back)).head as never, confirmOwner: true, orders });
  expect(ticketViews(closed).map(({ title }) => title)).toEqual(['Kept']);
  expect(closed.state.tickets.has(x)).toBe(false);
});

describe('a project key that is gone', () => {
  it('Der Projektschlüssel von Epoche 3 fehlt: after giving it up, a new agent and new owner keys get all others', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const { id } = project;
    await project.createTicket({ title: 'First epoch' });
    const own = project.state.members;
    const created: string[] = [];
    // Each removal starts a new epoch
    for (const title of ['Second epoch', 'Third epoch', 'Fourth epoch']) {
      await project.setMembers([...own, { agentId: `agent-${title}`, name: title, keys: generateKeyPair().publicKeys }]);
      await project.setMembers(own);
      created.push(await project.createTicket({ title }));
    }
    expect(project.state.epoch).toBe(4);
    // Known from now on, although its beginning will be gone
    await project.addComment(created[1] as string, 'Still readable');
    const backup = server.backup();
    server.replaceAndRun(backup);
    (server.db as unknown as { db: Database.Database }).db.prepare('DELETE FROM sealed_keys WHERE epoch = 3').run();
    const { store } = laptop.workspace;
    store.write(`projects/${id}.keys.json`, (store.read(`projects/${id}.keys.json`) as { epoch: number }[]).filter(({ epoch }) => epoch !== 3));

    let back = await enter('laptop', laptop.factors);
    const restore = new Restore(back.workspace);
    const [found] = (await restore.view()).projects;
    expect(found).toMatchObject({ missing: [], missingEpochs: [3], problem: null });
    const head = found?.head as ReviewedHead;
    await expect(restore.close(id, { head })).rejects.toThrow(/Content is missing/);
    await restore.close(id, { head, acceptLost: true });
    const shown = async (workspace: Workspace): Promise<string[]> => titles(await workspace.open(id));
    const wanted = ['First epoch', 'Second epoch', 'Fourth epoch', LOST];
    expect(await shown(back.workspace)).toEqual(wanted);
    expect((await back.workspace.open(id)).state.tickets.get(created[1] as string)?.comments).toMatchObject([{ body: 'Still readable' }]);

    const hermes = await server.agent(back.workspace, 'Hermes', [id]);
    expect(await shown(hermes)).toEqual(wanted);
    back = await newKeys(back);
    const open = await back.workspace.open(id);
    await open.changeOwner(new Set(open.state.members.map(({ keys }) => keyId(keys))), open.state.head);
    await open.createTicket({ title: 'Goes on' });
    expect(await shown(back.workspace)).toEqual([...wanted, 'Goes on']);
    expect(open.warning).toBeNull();
  });
});

it('Projektschlüssel fehlt in einem Projekt der früheren Eigentümerschlüssel: the owner accepts the loss there, and the change of the keys does not stay stuck', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const { id } = project;
  await project.createTicket({ title: 'First epoch' });
  const own = project.state.members;
  await project.setMembers([...own, { agentId: 'agent-gone', name: 'Gone', keys: generateKeyPair().publicKeys }]);
  await project.setMembers(own);
  await project.createTicket({ title: 'Second epoch' });
  const back = await newKeys(laptop);
  (server.db as unknown as { db: Database.Database }).db.prepare('DELETE FROM sealed_keys WHERE epoch = 1').run();
  const { store } = back.workspace;
  store.write(`projects/${id}.keys.json`, (store.read(`projects/${id}.keys.json`) as { epoch: number }[]).filter(({ epoch }) => epoch !== 1));

  const restore = new Restore(back.workspace);
  await expect(restore.requireUndisputed(id)).rejects.toThrow(/A project key is missing/);
  const found = (await restore.view()).projects.find((each) => each.id === id);
  expect(found).toMatchObject({ formerOwner: true, missingEpochs: [1] });
  const decision = { head: found?.head as ReviewedHead, confirmOwner: true };
  await expect(restore.close(id, decision)).rejects.toThrow(/Content is missing/);
  const closed = await restore.close(id, { ...decision, acceptLost: true });
  expect(closed.warning).toBeNull();
  expect(closed.entries.at(-2)?.admin).toMatchObject({ owner: true, lostEpochs: [1] });
  await closed.createTicket({ title: 'Goes on' });
  const copy = await new Workspace(back.identity, store).open(id);
  expect(titles(copy)).toEqual(['Second epoch', 'Goes on']);
  await expect(restore.requireUndisputed(id)).resolves.toBeUndefined();
});

it('Projektschlüssel und Inhalte fehlen zugleich: what the change of the keys has already removed is not called lost as well', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const { id } = project;
  const early = await project.createTicket({ title: 'First epoch' });
  const own = project.state.members;
  await project.setMembers([...own, { agentId: 'agent-gone', name: 'Gone', keys: generateKeyPair().publicKeys }]);
  await project.setMembers(own);
  const ticket = await project.createTicket({ title: 'Second epoch' });
  await project.addComment(ticket, 'Gone as well');
  const [first, second] = [contentOf(project, ({ kind, objectId }) => kind === 'ticket.create' && objectId === early), contentOf(project, ({ kind }) => kind === 'comment.create')];
  const back = await newKeys(laptop);
  const { store } = back.workspace;
  loseBlocks(server, id, [...first, ...second], store);
  (server.db as unknown as { db: Database.Database }).db.prepare('DELETE FROM sealed_keys WHERE epoch = 1').run();
  store.write(`projects/${id}.keys.json`, (store.read(`projects/${id}.keys.json`) as { epoch: number }[]).filter(({ epoch }) => epoch !== 1));

  const restore = new Restore(back.workspace);
  const found = (await restore.view()).projects.find((each) => each.id === id);
  const closed = await restore.close(id, { head: found?.head as ReviewedHead, confirmOwner: true, acceptLost: true });
  expect(closed.entries.at(-2)?.admin?.remove?.blocks).toEqual(expect.arrayContaining(first));
  expect(closed.entries.at(-1)?.admin?.close?.lost).toEqual(second);
  for (const workspace of [back.workspace, new Workspace(back.identity, server.store('new'))]) {
    const copy = await workspace.open(id);
    expect(titles(copy)).toEqual(['Second epoch']);
    expect(copy.state.tickets.get(ticket)?.comments).toMatchObject([{ body: null }]);
  }
});

describe('two owner keys after the same backup', () => {
  /** Each computer has new keys and a project the other one cannot read. The server has the ones of the office. */
  const twice = async (): Promise<{ laptop: Computer & { factors: Factors }; office: Computer & { factors: Factors }; ids: Record<'before' | 'laptop' | 'office', string> }> => {
    const first = await setUp();
    const before = (await first.workspace.create('Before', '', DEFAULT_COLUMNS)).id;
    await enter('office', first.factors);
    const backup = server.backup();
    const laptop = await newKeys(first);
    const atLaptop = (await laptop.workspace.create('Laptop', '', DEFAULT_COLUMNS)).id;
    server.replaceAndRun(backup);
    const office = await newKeys(await enter('office', first.factors));
    const atOffice = (await office.workspace.create('Office', '', DEFAULT_COLUMNS)).id;
    return { laptop, office, ids: { before, laptop: atLaptop, office: atOffice } };
  };
  const nameOf = async (workspace: Workspace, id: string): Promise<string> => {
    const project = await workspace.open(id);
    return textOf(project.state.texts['name']);
  };
  const joinBoth = async (at: Computer, other: Factors, keep: 'own' | 'other'): Promise<Computer & { factors: Factors }> => {
    at.door.requestChange('join');
    const { phrase } = await at.door.beginJoin(codeOf(announced), other, keep);
    const factors = { password: 'joined-Horse9battery staple', phrase, passkeys: [newPasskey()] };
    const identity = await at.door.join({ ...factors, adminKey: ADMIN_KEY });
    return { door: at.door, identity, workspace: at.door.workspaceOf(identity), factors };
  };

  it.each(['own', 'other'] as const)('Zwei Aufteilungen mit verschiedenen Eigentümerschlüsseln: joined, both projects can be read and changed to the chosen key (%s)', async (keep) => {
    const { laptop, office, ids } = await twice();
    const vault = server.db.getSetting('e2e_owner_vault');
    const door = await init('laptop');
    expect((await door.state()).warning).toMatch(/new owner keys were made in two places/);
    const back = await enter('laptop', laptop.factors);
    const { warning, passkeys } = await back.door.state();
    expect(warning).toMatch(/new owner keys were made in two places/);
    // Joining needs two factors of each
    expect(passkeys.map(({ credentialId }) => credentialId)).toEqual([...laptop.factors.passkeys, ...office.factors.passkeys].map(({ credentialId }) => credentialId));
    // With one of them alone: the own project opens, the other one is named
    expect((await ownerStatus(back.workspace)).projects.filter(({ problem }) => problem !== null).map(({ id }) => id)).toContain(ids.office);
    await expect(back.door.change({ ...newFactors(back.door, NEW), adminKey: ADMIN_KEY })).rejects.toThrow(/two places/);
    await expect(newSplit(back)).rejects.toThrow(/two places/);
    expect(server.db.getSetting('e2e_owner_vault')).toBe(vault);

    back.door.requestChange('join');
    await expect(back.door.beginJoin(codeOf(announced), laptop.factors, keep)).rejects.toThrow();
    const both = await joinBoth(back, office.factors, keep);
    expect(fingerprint(both.identity.owner)).toBe(fingerprint((keep === 'own' ? laptop : office).identity.owner));
    await new Restore(both.workspace).view();
    expect([await nameOf(both.workspace, ids.laptop), await nameOf(both.workspace, ids.office)]).toEqual(['Laptop', 'Office']);
    const open = (await ownerStatus(both.workspace)).projects.filter((project) => project.open);
    expect(open.map(({ id }) => id).sort()).toEqual([ids.before, ids[keep === 'own' ? 'office' : 'laptop']].sort());
    const other = await both.workspace.open(ids[keep === 'own' ? 'office' : 'laptop']);
    await other.changeOwner(new Set(other.state.members.map(({ keys }) => keyId(keys))), other.state.head);
    expect(other.warning).toBeNull();
    // A new computer gets everything with the new factors, and the ones of either split open nothing
    const fresh = await enter('empty', both.factors);
    expect([await nameOf(fresh.workspace, ids.laptop), await nameOf(fresh.workspace, ids.office)]).toEqual(['Laptop', 'Office']);
    for (const factors of [laptop.factors, office.factors]) await expect(enter('late', factors)).rejects.toThrow();
  });

  it('Nur eine Aufteilung lässt sich entsperren: her keys go on after forget-owner, and the other copy can still be joined later', async () => {
    const { laptop, office, ids } = await twice();
    await enter('laptop', laptop.factors);
    server.service.ownerKeys.forget();
    const door = await init('laptop');
    const computer = server.store('laptop').read('computer.json');
    const { password, phrase } = laptop.factors;
    expect(await door.unlock({ password, phrase })).toEqual({ compare: fingerprint(laptop.identity.owner), without: [expect.objectContaining({ id: ids.office })] });
    // Nothing is replaced without an explicit yes
    await expect(door.confirm()).rejects.toThrow(ids.office);
    expect(server.service.e2e.getOwner()).toBeNull();
    let back = at(door, await door.confirm(true));
    expect(server.store('laptop').read('computer.json')).toEqual(computer);
    // Later nothing is asked any more: the server names these keys again
    expect(await (await init('laptop')).unlock({ password, phrase })).toHaveProperty('keys');
    await new Restore(back.workspace).view();
    expect(await nameOf(back.workspace, ids.laptop)).toBe('Laptop');
    await expect(back.workspace.open(ids.office)).rejects.toThrow();
    back = await joinBoth(back, office.factors, 'own');
    expect(await nameOf(back.workspace, ids.office)).toBe('Office');
    await expect(back.door.beginJoin('000000', office.factors, 'own')).rejects.toThrow(/no other owner keys/);
    await expect(back.door.join({ ...laptop.factors, adminKey: ADMIN_KEY })).rejects.toThrow(/from the beginning/);
  });
});

describe('a restore that was finished with a former owner key', () => {
  /** The server cuts the project, a thief with the former key ends a restore there, and nobody has restored anything. */
  const stolen = async (): Promise<{ back: Computer; hermes: Workspace; id: string; hash: string }> => {
    const laptop = await setUp();
    const { id } = await laptop.workspace.create('Cut', '', DEFAULT_COLUMNS);
    const hermes = await server.agent(laptop.workspace, 'Hermes', [id]);
    await (await hermes.open(id)).createTicket({ title: 'T1' });
    const cut = server.backup();
    await (await hermes.open(id)).createTicket({ title: 'T2' });
    // The computer is lost: the next one has nothing of this
    server.replace(cut);
    server.db.restores.open(id);
    server.service.e2e.checkAgain();
    const thief = new Workspace({ ...laptop.identity, credential: server.service.signIn(ADMIN_KEY) as string }, server.store('thief'));
    const { head } = (await new Restore(thief).view()).projects[0] as ProjectRestore;
    const closed = await new Restore(thief).close(id, { head: head as never });
    const { hash } = closed.state.head;
    fs.rmSync(server.store('laptop').directory, { recursive: true, force: true });
    const back = await newKeys(await enter('fresh', laptop.factors));
    return { back, hermes, id, hash };
  };

  it('Abschluss mit gestohlenem Schlüssel: is shown without an open restore, and has to be confirmed by itself before the keys change', async () => {
    const { back, id, hash } = await stolen();
    const restore = new Restore(back.workspace);
    const status = await ownerStatus(back.workspace);
    expect(status.projects.find((project) => project.id === id)?.disputed).toMatchObject([{ hash, tickets: [], project: false, closing: {} }]);
    const { head } = await back.workspace.open(id).then(({ state }) => state);
    await expect(restore.requireUndisputed(id)).rejects.toThrow(/may be forged/);
    await expect(restore.requireUndisputed(id, ['a'.repeat(64)], head)).rejects.toThrow(/may be forged/);
    await expect(restore.requireUndisputed(id, [hash], { ...head, hash: 'a'.repeat(64) })).rejects.toThrow(/was changed/);
    await expect(restore.requireUndisputed(id, [hash], head)).resolves.toBeUndefined();
    // The server cannot hide it by saying nothing about the project
    server.tamper = (req, answer): unknown => (req.path.endsWith('/restore') ? { ...answer, projects: [] } : answer);
    await expect(restore.requireUndisputed(id, [], head)).rejects.toThrow(/may be forged/);
    server.tamper = undefined;
    const view = (await restore.view()).projects.find((project) => project.id === id) as ProjectRestore;
    expect(view).toMatchObject({ open: false, orders: [], back: { seq: head.seq - 1 }, histories: [{ orders: [hash], disputed: [{ hash, closing: {} }] }] });
    await expect(restore.close(id, { head: head as never, confirmOwner: true })).rejects.toThrow(/may be forged/);
  });

  it('Abschluss mit gestohlenem Schlüssel abgelehnt: it goes on from the entry before, and nothing the agent has is put aside', async () => {
    const { back, hermes, id } = await stolen();
    const restore = new Restore(back.workspace);
    const found = (await restore.view()).projects.find((project) => project.id === id) as ProjectRestore;
    await restore.choose(id, found.back?.hash as string);
    await back.workspace.api.call('POST', `/restore/projects/${id}/entries`, { entries: storedIn(hermes.store, id) });
    const both = (await restore.view()).projects.find((project) => project.id === id) as ProjectRestore;
    const longer = both.histories.find(({ changes }) => changes.some(({ texts }) => texts['title'] === 'T2'));
    expect(longer).toMatchObject({ orders: [] });
    if (longer?.current !== true) await restore.choose(id, longer?.hash as string);
    const { head } = (await restore.view()).projects.find((project) => project.id === id) as ProjectRestore;
    const closed = await restore.close(id, { head: head as never, confirmOwner: true });
    expect(ticketViews(closed).map(({ title }) => title).sort()).toEqual(['T1', 'T2']);
  });
});

it('Prüfzugang mit einer nur kürzeren Kopie: what was deleted for good later leaves it as well', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('Shorter', '', DEFAULT_COLUMNS);
  const { id } = project;
  const hermes = await server.agent(laptop.workspace, 'Hermes', [id]);
  const ticket = await (await hermes.open(id)).createTicket({ title: 'Must go' });
  const kept = await (await hermes.open(id)).createTicket({ title: 'Stays' });
  await project.sync();
  await project.setMembers(project.state.members.filter(({ agentId }) => agentId !== hermes.identity.agentId));
  await project.deleteTicket(ticket);
  await project.purgeTicket(ticket, project.state.head);
  const [gone, left] = [ticket, kept].map((of) => contentOf(project, ({ objectId, kind }) => objectId === of && kind === 'ticket.create')) as [string[], string[]];
  const copy = new Project(id, hermes.identity, hermes.api, hermes.store);
  await new Restore(laptop.workspace).grant(hermes.identity.agentId as string, [id]);
  expect(gone.length).toBeGreaterThan(0);
  expect(blocksLeft(hermes.store, id, gone)).toEqual(gone);
  await copy.adopt();
  await copy.adopt();
  expect(blocksLeft(hermes.store, id, gone)).toEqual([]);
  expect(blocksLeft(hermes.store, id, left)).toEqual(left);
  expect(lostChanges(hermes.store)).toEqual([]);
});

it('Beiseitegelegt und danach neue Eigentümerschlüssel: a computer that has followed hands over what it put aside before it looks, without an alarm', async () => {
  const laptop = await setUp();
  const { id } = await laptop.workspace.create('Followed', '', DEFAULT_COLUMNS);
  const backup = server.backup();
  await (await laptop.workspace.open(id)).createTicket({ title: 'Aside' });
  const office = server.store('office');
  fs.cpSync(laptop.workspace.store.directory, office.directory, { recursive: true });
  // Another computer finishes the restore without knowing the ticket
  laptop.workspace.store.shorten(id, 1, () => undefined);
  server.replaceAndRun(backup);
  let back = await enter('laptop', laptop.factors);
  const [found] = (await new Restore(back.workspace).view()).projects;
  await new Restore(back.workspace).close(id, { head: found?.head as ReviewedHead });
  // The other one follows, then the owner makes new keys
  await new Workspace({ ...back.identity, credential: server.service.signIn(ADMIN_KEY) as string }, office).open(id);
  back = await newKeys(back);
  office.saveIdentity(back.identity);
  const other = new Workspace(back.identity, office);
  const view = (await new Restore(other).view()).projects.find((project) => project.id === id);
  expect(view).toMatchObject({ withheld: false, histories: [{ disputed: [{ closing: {} }] }, { changes: [{ texts: { title: 'Aside' } }] }] });
});

it('Endgültig Gelöschtes bei reinem Prüfzugang: leaves the computer of the agent as soon as it follows the confirmed history', async () => {
  const laptop = await setUp();
  const { id } = await laptop.workspace.create('Purged', '', DEFAULT_COLUMNS);
  const hermes = await server.agent(laptop.workspace, 'Hermes', [id]);
  const ticket = await (await hermes.open(id)).createTicket({ title: 'Must go' });
  const content = contentOf(await hermes.open(id), ({ objectId }) => objectId === ticket);
  expect(blocksLeft(hermes.store, id, content)).toEqual(content);
  const backup = server.backup();
  await (await hermes.open(id)).createTicket({ title: 'Lost' });
  server.replaceAndRun(backup);
  let back = await enter('laptop', laptop.factors);
  const [found] = (await new Restore(back.workspace).view()).projects;
  let project = await new Restore(back.workspace).close(id, { head: found?.head as ReviewedHead });
  await project.deleteTicket(ticket);
  await project.purgeTicket(ticket, project.state.head);
  back = await newKeys(back);
  project = await back.workspace.open(id);
  await project.changeOwner(new Set(), project.state.head);

  // Paired again, but without the project: only its signed entries can be compared
  const invitation = new Invitation(back.workspace, { id: hermes.identity.agentId as string, name: 'Hermes' }, []);
  await invitation.start();
  const paired = pairAgent(hermes.store, invitation.code, () => undefined, 10, () => Promise.resolve(fingerprint(back.identity.owner)));
  paired.catch(() => undefined);
  await expect.poll(() => invitation.check()).not.toBeNull();
  await invitation.approve();
  const returned = new Workspace(await paired, hermes.store);
  await new Restore(back.workspace).grant(hermes.identity.agentId as string, [id]);
  await returned.refresh().catch(() => undefined);
  expect(lostChanges(hermes.store).length).toBeGreaterThan(0);
  expect(blocksLeft(hermes.store, id, content)).toEqual([]);
});

it('Bestätigter Löschauftrag eines früheren Schlüssels: the rescue offers nothing of it, although this computer still has the content', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('Gone', '', DEFAULT_COLUMNS);
  const { id } = project;
  const ticket = await project.createTicket({ title: 'Must go' });
  const kept = await project.createTicket({ title: 'Stays' });
  const office = server.store('office');
  fs.cpSync(laptop.workspace.store.directory, office.directory, { recursive: true });
  // Another history, so that the rescue has something to offer
  const backup = server.backup();
  const other = await new Workspace(laptop.identity, office).open(id);
  for (const each of [ticket, kept]) await other.addComment(each, 'Offline');
  server.replace(backup);
  await project.deleteTicket(ticket);
  await project.purgeTicket(ticket, project.state.head);
  const back = await newKeys(laptop);
  // This one was switched off, so nothing was removed from its copy
  office.saveIdentity(back.identity);
  const offered = async (): Promise<string[]> => (await new Rescue(new Workspace(back.identity, office)).view(id)).tickets.map((each) => each.title).sort();
  // Nobody has confirmed the order yet, and somebody with the earlier key could have forged it
  expect(await offered()).toEqual(['Must go', 'Stays']);
  const again = await back.workspace.open(id);
  await again.changeOwner(new Set(), again.state.head);
  expect(await offered()).toEqual(['Stays']);
  const rescuer = new Rescue(new Workspace(back.identity, office));
  await expect(rescuer.bring(await rescuer.view(id), 'Copy', [ticket, kept])).rejects.toThrow(/Choose tickets/);
});

it('Rechner der früheren Eigentümerschlüssel: is not offered, and does not come back with the closing entry', async () => {
  const laptop = await setUp();
  const { id } = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const office = await enter('office', laptop.factors);
  await office.workspace.join([await office.workspace.open(id)]);
  const key = keyId(office.identity.computer?.keys.publicKeys as never);
  expect((await laptop.workspace.open(id)).state.members.map(({ keys }) => keyId(keys))).toContain(key);
  const back = await newKeys(laptop);
  server.db.restores.open(id);
  const restore = new Restore(back.workspace);
  const found = (await restore.view()).projects.find((each) => each.id === id);
  expect(found).toMatchObject({ formerOwner: true, computers: [] });
  // Whatever the page sends
  const closed = await restore.close(id, { head: found?.head as ReviewedHead, confirmOwner: true, computers: [key] });
  expect(closed.state.members.map(({ keys }) => keyId(keys))).toEqual([keyId(back.identity.computer?.keys.publicKeys as never)]);
});

it('Projektschlüssel im anderen Verlauf aufgegeben: removes what nobody can read there, but no ticket was deleted by that', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const { id } = project;
  const ticket = await project.createTicket({ title: 'First epoch' });
  await saveDraft(project, ticket, { title: 'Draft', html: '<p>x</p>' });
  const own = project.state.members;
  await project.setMembers([...own, { agentId: 'agent-gone', name: 'Gone', keys: generateKeyPair().publicKeys }]);
  await project.setMembers(own);
  await project.createTicket({ title: 'Second epoch' });
  const back = await newKeys(laptop);
  const { store } = back.workspace;
  const backup = server.backup();
  const whole = store.read(`projects/${id}.keys.json`) as { epoch: number }[];
  (server.db as unknown as { db: Database.Database }).db.prepare('DELETE FROM sealed_keys WHERE epoch = 1').run();
  store.write(`projects/${id}.keys.json`, whole.filter(({ epoch }) => epoch !== 1));
  const first = new Restore(back.workspace);
  const found = (await first.view()).projects.find((each) => each.id === id);
  await first.close(id, { head: found?.head as ReviewedHead, confirmOwner: true, acceptLost: true });
  const other = storedIn(store, id);

  // The backup still has the key, and a computer without a copy looks at both
  server.replaceAndRun(backup);
  const again = await enter('new', back.factors);
  await again.workspace.api.call('POST', `/restore/projects/${id}/entries`, { entries: other.slice(0, -2) });
  const { head } = (await new Restore(again.workspace).status()).projects.find((each) => each.id === id) ?? {};
  expect(head?.seq).toBe(other.length - 2);
  const restore = new Restore(again.workspace);
  await restore.close(id, { head: (await restore.view()).projects.find((each) => each.id === id)?.head as ReviewedHead, confirmOwner: true });
  await again.workspace.api.call('POST', `/restore/projects/${id}/entries`, { entries: other });
  const both = (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
  expect(both.histories).toHaveLength(2);
  expect(both.orders).toEqual([]);
  // The removal stays in force. Texts go into the new board, but the file cannot. That has to be said
  expect(both.missing).toMatchObject([{ ticketId: ticket, kind: 'draft.save' }]);
  await expect(restore.close(id, { head: both.head as ReviewedHead })).rejects.toThrow(/Content is missing/);
  const closed = await restore.close(id, { head: both.head as ReviewedHead, acceptLost: true });
  expect([...closed.state.tickets.values()].map(({ texts }) => texts['title'])).toEqual(['First epoch', 'Second epoch']);
});

it('Inhalt, den ein anderer Verlauf entfernt hat, fehlt beim letzten Lesen: the board is written down as the owner has seen it', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const { id } = project;
  const ticket = await project.createTicket({ title: 'First epoch' });
  const own = project.state.members;
  await project.setMembers([...own, { agentId: 'agent-gone', name: 'Gone', keys: generateKeyPair().publicKeys }]);
  await project.setMembers(own);
  // Only the backup is going to have this
  const later = forged(laptop.workspace, project, { changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: 'Second epoch', column: 'backlog' } }] });
  const texts = new Set(contentOf(project, ({ objectId }) => objectId === ticket));
  const back = await newKeys(laptop);
  const { store } = back.workspace;
  const [backup, putBack] = [server.backup(), snapshot(store)];
  const whole = store.read(`projects/${id}.keys.json`) as { epoch: number }[];
  (server.db as unknown as { db: Database.Database }).db.prepare('DELETE FROM sealed_keys WHERE epoch = 1').run();
  store.write(`projects/${id}.keys.json`, whole.filter(({ epoch }) => epoch !== 1));
  const first = new Restore(back.workspace);
  await first.close(id, { head: (await first.view()).projects.find((each) => each.id === id)?.head as ReviewedHead, confirmOwner: true, acceptLost: true });
  const other = storedIn(store, id);

  // The backup and this computer have the key and the content. The server knows the other history as well
  server.replaceAndRun(backup);
  putBack();
  const { workspace } = await enter('laptop', back.factors);
  for (const entries of [[later], other]) await workspace.api.call('POST', `/restore/projects/${id}/entries`, { entries });
  const restore = new Restore(workspace);
  const both = (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
  expect(both.histories).toHaveLength(2);
  let reads = 0;
  server.tamper = (req, answer): unknown => (req.method !== 'GET' || !req.path.endsWith('/entries') || req.query['after'] !== '0' || ++reads === 1 ? answer
    : { ...answer, entries: answer.entries.map((stored: StoredEntry) => ({ ...stored, blocks: stored.blocks.map((data, index) => (texts.has(stored.entry.blocks[index]?.id as string) ? null : data)) })) });
  const closed = await restore.close(id, { head: both.head as ReviewedHead, confirmOwner: true, acceptLost: true });
  expect(reads).toBeGreaterThan(1);
  expect([...closed.state.tickets.values()].map((each) => each.texts['title'])).toEqual(['First epoch', 'Second epoch']);
});

it.each([false, true])('Neu umhüllter Projektschlüssel fehlt in der Sicherung: what can be read with the former one stays, and the server gets the key back (owner keys changed once more: %s)', async (isAgain) => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const { id } = project;
  const ticket = await project.createTicket({ title: 'First epoch', description: 'Readable' });
  await project.addComment(ticket, 'Also readable');
  await saveDraft(project, ticket, { title: 'Screen', html: '<p>Draft</p>' });
  const own = project.state.members;
  await project.setMembers([...own, { agentId: 'agent-gone', name: 'Gone', keys: generateKeyPair().publicKeys }]);
  await project.setMembers(own);
  await project.createTicket({ title: 'Second epoch' });
  const back = await newKeys(laptop);
  // This computer was off when another one changed the owner of the project
  const putBack = snapshot(back.workspace.store);
  const changing = await back.workspace.open(id);
  await changing.changeOwner(new Set(changing.state.members.map(({ keys }) => keyId(keys))), changing.state.head);
  (server.db as unknown as { db: Database.Database }).db.prepare('DELETE FROM sealed_keys WHERE epoch = 1').run();
  const backup = server.backup();
  server.replaceAndRun(backup);
  putBack();
  const entered = await enter('laptop', back.factors);
  const { workspace, factors } = isAgain ? await newKeys(entered, 'third-Horse9battery staple') : { ...entered, factors: back.factors };
  const restore = new Restore(workspace);
  const found = (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
  expect(found).toMatchObject({ missing: [], missingEpochs: [], heldEpochs: [1], withheld: false, formerOwner: isAgain, name: 'One' });
  if (isAgain) await expect(restore.requireUndisputed(id)).rejects.toThrow(/A project key is missing/);
  // Nothing is lost, so nothing has to be given up: the server gets the key back
  const closed = await restore.close(id, { head: found.head as ReviewedHead, confirmOwner: isAgain });
  expect(closed.entries.filter(({ admin }) => admin?.lostEpochs !== undefined || admin?.remove !== undefined)).toEqual([]);
  expect(ticketViews(closed).map(({ title }) => title).sort()).toEqual(['First epoch', 'Second epoch']);
  expect(closed.state.tickets.get(ticket)).toMatchObject({ texts: { description: 'Readable' }, comments: [{ body: 'Also readable' }] });
  expect((await restore.view()).projects.find((each) => each.id === id)).toBeUndefined();
  // Files are not in the new board, but in their old blocks. Everybody can open them, also a new agent
  const hermes = await server.agent(workspace, 'Hermes', [id]);
  for (const each of [closed, await (await enter('fresh', factors)).workspace.open(id), await hermes.open(id)]) {
    expect(titles(each).sort()).toEqual(['First epoch', 'Second epoch']);
    expect(htmlOf(each, each.state.tickets.get(ticket)?.drafts[0]?.versions[0] as DraftVersion)).toBe('<p>Draft</p>');
  }
});

describe('a wrong project key signed with owner keys that are former ones now', () => {
  /** An entry of the time before the change: the same members, and a key that opens nothing. */
  const withWrongKey = (workspace: Workspace, project: Project, thief: KeyPair, wrongEpoch = 1): StoredEntry & { keys: WrappedKey[] } => {
    const { members, epoch, head } = project.state;
    const right = keyOf(project, epoch);
    const keys = [wrapProjectKey(randomBytes(32), project.id, wrongEpoch, thief.publicKeys), ...[...wrongEpoch === epoch ? [] : [thief.publicKeys], ...members.map((member) => member.keys)].map((each) => wrapProjectKey(right, project.id, epoch, each))];
    const access = { members, removed: [], keys: Object.fromEntries(keys.map((key) => [`${String(key.epoch)}/${key.recipient}`, wrappedKeyHash(key)])) };
    return { ...forged(workspace, project, { author: thief, head, admin: { access } }), keys };
  };
  const inTwoEpochs = async (workspace: Workspace): Promise<{ project: Project; ticket: string }> => {
    const project = await workspace.create('One', '', DEFAULT_COLUMNS);
    const ticket = await project.createTicket({ title: 'First epoch', description: 'Readable' });
    await saveDraft(project, ticket, { title: 'Screen', html: '<p>Draft</p>' });
    const own = project.state.members;
    await project.setMembers([...own, { agentId: 'agent-gone', name: 'Gone', keys: generateKeyPair().publicKeys }]);
    await project.setMembers(own);
    await project.createTicket({ title: 'Second epoch' });
    return { project, ticket };
  };
  const isWhole = (project: Project, ticket: string): void => {
    expect(titles(project).sort()).toEqual(['First epoch', 'Second epoch']);
    expect(project.state.texts['name']).toBe('One');
    expect(htmlOf(project, project.state.tickets.get(ticket)?.drafts[0]?.versions[0] as DraftVersion)).toBe('<p>Draft</p>');
  };
  const sealedKeys = (): Database.Database => (server.db as unknown as { db: Database.Database }).db;

  it.each([[true, false], [false, false], [true, true], [false, true]])('Dieb und Server zusammen: the right one of this computer counts, and is wrapped again (closed after a restore: %s, the thief has also written with the wrong one: %s)', async (isRestored, isUsed) => {
    const laptop = await setUp();
    const { project, ticket } = await inTwoEpochs(laptop.workspace);
    const { id } = project;
    const former = laptop.identity.keys;
    const back = await newKeys(laptop);
    const { keys, ...stored } = withWrongKey(back.workspace, project, former, isUsed ? 2 : 1);
    server.db.e2e.addEntry(stored.entry, stored.blocks);
    for (const key of keys) server.db.e2e.addWrappedKey(key);
    if (isUsed) {
      // In the same epoch, so the wrong key opens something as well
      const wrong = unwrapProjectKey(keys[0] as WrappedKey, id, 2, former);
      const { entry, blocks } = forged(back.workspace, project, { author: former, epoch: 2, key: wrong, head: { seq: stored.entry.seq, hash: entryHash(stored.entry) }, changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: 'Of the thief', column: 'backlog' } }] });
      server.db.e2e.addEntry(entry, blocks);
    }
    server.replaceAndRun(server.backup());
    const { workspace } = await enter('laptop', back.factors);
    const restore = new Restore(workspace);
    if (isRestored) {
      const found = (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
      expect(found).toMatchObject({ name: 'One', missing: [], missingEpochs: [], heldEpochs: [isUsed ? 2 : 1], formerOwner: true });
      await restore.close(id, { head: found.head as ReviewedHead, confirmOwner: true });
    } else {
      const seen = await restore.requireUndisputed(id);
      expect([...seen?.held ?? []]).toEqual([isUsed ? 2 : 1]);
      const open = await workspace.open(id);
      await open.changeOwner(new Set(open.state.members.map((member) => keyId(member.keys))), open.state.head, [], seen);
    }
    isWhole(await workspace.open(id), ticket);
    isWhole(await (await enter('fresh', back.factors)).workspace.open(id), ticket);
    if (isRestored) expect((await restore.view()).projects.find((each) => each.id === id)).toBeUndefined();
  });

  it('nur der falsche ist noch da: the epoch is missing, and nothing is written down without a word', async () => {
    const laptop = await setUp();
    const { project } = await inTwoEpochs(laptop.workspace);
    const { id } = project;
    const former = laptop.identity.keys;
    await laptop.workspace.api.call('POST', `/projects/${id}/entries`, withWrongKey(laptop.workspace, project, former));
    await project.sync();
    // Whoever has read it before still can
    expect(titles(project)).toEqual(['First epoch', 'Second epoch']);
    const back = await newKeys(laptop);
    const { store } = back.workspace;
    const putBack = snapshot(store);
    const open = await back.workspace.open(id);
    await open.changeOwner(new Set(open.state.members.map((member) => keyId(member.keys))), open.state.head);
    server.replaceAndRun(server.backup());
    sealedKeys().prepare('DELETE FROM sealed_keys WHERE epoch = 1').run();
    putBack();
    // Of epoch 1, only the wrong one is left here
    const signed = project.state.wrappedKeys.get(`1/${keyId(former.publicKeys)}`);
    store.write(`projects/${id}.keys.json`, (store.read(`projects/${id}.keys.json`) as WrappedKey[]).filter((key) => key.epoch !== 1 || wrappedKeyHash(key) === signed));
    const { workspace } = await enter('laptop', back.factors);
    const restore = new Restore(workspace);
    const found = (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
    expect(found).toMatchObject({ missingEpochs: [1], heldEpochs: [] });
    await expect(restore.close(id, { head: found.head as ReviewedHead })).rejects.toThrow(/Content is missing/);
  });

  it('Neuer Rechner, der Server zeigt den echten nicht: nothing is given up without asking', async () => {
    const laptop = await setUp();
    const { project, ticket } = await inTwoEpochs(laptop.workspace);
    const { id } = project;
    const former = laptop.identity.keys;
    const back = await newKeys(laptop);
    const { keys, ...stored } = withWrongKey(back.workspace, project, former, 2);
    const wrong = unwrapProjectKey(keys[0] as WrappedKey, id, 2, former);
    const { entry, blocks } = forged(back.workspace, project, { author: former, key: wrong, head: { seq: stored.entry.seq, hash: entryHash(stored.entry) }, changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: 'Of the thief', column: 'backlog' } }] });
    server.db.e2e.addEntry(stored.entry, stored.blocks);
    server.db.e2e.addEntry(entry, blocks);
    for (const key of keys) server.db.e2e.addWrappedKey(key);
    server.replaceAndRun(server.backup());
    const fresh = new Restore((await enter('fresh', back.factors)).workspace);
    const at = async (restore: Restore): Promise<ProjectRestore> => (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
    const found = await at(fresh);
    expect(found).toMatchObject({ missingEpochs: [], heldEpochs: [], doubtfulEpochs: [2] });
    await expect(fresh.close(id, { head: found.head as ReviewedHead, confirmOwner: true })).rejects.toThrow(/Look with another computer first/);
    // That one still has the right key
    const { workspace } = await enter('laptop', back.factors);
    const restore = new Restore(workspace);
    const known = await at(restore);
    expect(known).toMatchObject({ heldEpochs: [2], doubtfulEpochs: [] });
    await restore.close(id, { head: known.head as ReviewedHead, confirmOwner: true });
    isWhole(await workspace.open(id), ticket);
  });

  it('Mitglied und Server zusammen: a key nobody has signed does not count, whatever it opens', async () => {
    const laptop = await setUp();
    const { project } = await inTwoEpochs(laptop.workspace);
    const { id } = project;
    const hermes = await server.agent(laptop.workspace, 'Hermes', [id]);
    const theirs = await hermes.open(id);
    const key = randomBytes(32);
    await submit(hermes, theirs, { key, changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: 'Of the member', column: 'backlog' } }] });
    server.replaceAndRun(server.backup());
    sealedKeys().prepare('DELETE FROM sealed_keys WHERE epoch = 2').run();
    const planted = wrapProjectKey(key, id, 2, laptop.identity.owner);
    server.tamper = (req, answer): unknown => (req.originalUrl.includes(`/restore/projects/${id}/aside`) ? { ...answer, keys: [...(answer as { keys: WrappedKey[] }).keys, planted] } : answer);
    const { workspace } = await enter('fresh', laptop.factors);
    const restore = new Restore(workspace);
    const found = (await restore.view()).projects.find((each) => each.id === id) as ProjectRestore;
    expect(found).toMatchObject({ missingEpochs: [2], heldEpochs: [] });
    await expect(restore.close(id, { head: found.head as ReviewedHead })).rejects.toThrow(/Content is missing/);
  });
});
