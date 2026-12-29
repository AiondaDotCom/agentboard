import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORIGIN } from '../../src/e2e/board.js';
import { fingerprint } from '../../src/e2e/keys.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { OwnerDoor, type NewPasskey } from '../src/owner.js';
import { pairAgent } from '../src/pairing.js';
import { Workspace, type Project } from '../src/project.js';
import { lostChanges } from '../src/after-restore.js';
import { Restore, type ReviewedHead } from '../src/restore.js';
import { LocalUi } from '../src/ui.js';
import { submit } from './forge.js';
import { contentOf, damageEntry, forgetProject, loseBlocks } from './losing.js';
import { ADMIN_KEY, codeOf, openDoor, TestServer, titles } from './server.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- answers of the routes as the page reads them */
const root = path.resolve(import.meta.dirname, '../..');
const FILES = { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' };
const ROUTE = '/api/local/owner/restore';

let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let id: string;
let ui: LocalUi | undefined;
let call: (method: string, route?: string, body?: unknown) => Promise<{ status: number; body: any }>;

/** The program of the owner, started again as after the restore. */
async function start(): Promise<void> {
  await ui?.stop();
  ui = new LocalUi(openDoor(owner), FILES);
  const address = new URL(await ui.start());
  const headers = { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' };
  call = async (method, route = '', body = undefined): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${address.origin}${route.startsWith('/api') ? route : ROUTE + route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  await call('POST', '/api/local/door/unlock', {});
}
async function restore(backup: Buffer): Promise<void> {
  owner = await server.restore(backup, owner);
  await start();
}
const add = async (workspace: Workspace, title: string): Promise<string> => (await new Workspace(workspace.store.requireIdentity(), workspace.store).open(id)).createTicket({ title });
const page = async (): Promise<any> => (await call('GET')).body;
const projectOf = async (): Promise<any> => (await page()).projects.find((project: { id: string }) => project.id === id);
async function pairAgain(workspace: Workspace, projects = [id]): Promise<Workspace> {
  const { body } = await call('POST', '/invitations', { agent_id: workspace.identity.agentId, project_ids: projects });
  const paired = pairAgent(workspace.store, body.code, () => undefined, 10);
  paired.catch(() => undefined);
  await expect.poll(async () => (await call('GET', `/invitations/${String(body.id)}`)).body).not.toBeNull();
  expect((await call('POST', `/invitations/${String(body.id)}/approve`)).status).toBe(200);
  return new Workspace(await paired, workspace.store);
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  server = await new TestServer().start();
  owner = await server.owner();
  ({ id } = await owner.create('Secret', '', DEFAULT_COLUMNS));
  hermes = await server.agent(owner, 'Hermes', [id]);
});
afterEach(async () => { await ui?.stop(); ui = undefined; await server.stop(); vi.restoreAllMocks(); });

/** As the page does it, with what it has just shown. */
const choose = async (what: { hash: string; orders?: string[] }): ReturnType<typeof call> => call('POST', `/projects/${id}/choice`, { ...what, set: (await page()).set, head: (await projectOf()).head.hash });

describe('the routes for the page after a restore', () => {
  it('have nothing to tell without a restore', async () => {
    await start();
    expect((await call('GET', '/status')).body).toMatchObject({ open: 0, agents: 0 });
    expect(await page()).toMatchObject({ projects: [], agents: [{ suspended: false, paired: true }], closed: [{ id, name: 'Secret' }], server: server.address, fingerprint: fingerprint(owner.identity.owner) });
  });

  it('lead from the locked project to one that everybody can use, and end the alarm', async () => {
    await add(owner, 'Before');
    const backup = server.backup();
    await hermes.open(id);
    await add(hermes, 'After');
    await restore(backup);
    const before = (await call('GET', '/status')).body;
    expect(before).toMatchObject({ open: 1, agents: 1 });
    expect((await call('GET', '/status')).body).toEqual(before);
    expect(await page()).toMatchObject({ agents: [{ name: 'Hermes', suspended: true, projects: [id] }], closed: [] });
    expect((await projectOf()).tickets).not.toEqual({});

    hermes = await pairAgain(hermes);
    await hermes.refresh().catch(() => undefined);
    // The page notices this without loading everything
    expect((await call('GET', '/status')).body.state).not.toBe(before.state);
    const { head, tickets, columns, agents } = await projectOf();
    expect(Object.values(tickets).sort()).toEqual(['After', 'Before']);
    expect(columns).toEqual(DEFAULT_COLUMNS.map(({ id: column, title }) => ({ id: column, title })));
    expect(agents).toMatchObject([{ name: 'Hermes', ready: true }]);
    expect((await call('POST', `/projects/${id}/close`, { head: { ...head, hash: 'a'.repeat(64) } })).status).toBe(409);
    expect((await call('POST', `/projects/${id}/close`, { head })).status).toBe(200);
    expect((await call('POST', '/finish')).status).toBe(200);
    expect((await call('GET', '/api/local/status')).body.problem).toBeNull();
    expect((await call('GET', '/status')).body).toMatchObject({ open: 0 });
    await add(hermes, 'Goes on');
    expect((await call('POST', `/api/projects/${id}/tickets`, { title: 'So does the owner' })).status).toBe(200);
  });

  it('propose the former projects of an agent also after they were closed without him', async () => {
    await restore(server.backup());
    const { head } = await projectOf();
    await call('POST', `/projects/${id}/close`, { head });
    expect(await page()).toMatchObject({ projects: [], closed: [{ id, name: 'Secret' }], agents: [{ name: 'Hermes', suspended: true, projects: [id] }] });
    hermes = await pairAgain(hermes);
    await add(hermes, 'Back');
  });

  it('name what is lost in each of two histories, also in the one the server has now', async () => {
    const early = server.backup();
    await add(hermes, 'Other history');
    const other = server.backup();
    await restore(early);
    await call('POST', `/projects/${id}/close`, { head: (await projectOf()).head });
    await add(owner, 'Counts');
    await restore(other);
    const lost = async (): Promise<[boolean, string[]][]> => (await projectOf()).histories.map(({ current, changes }: any) => [current, changes.map(({ texts }: any) => texts.title).filter(Boolean)]);
    expect((await lost()).sort()).toEqual([[false, ['Counts']], [true, ['Other history']]]);
    const { hash } = (await projectOf()).histories.find(({ recommended }: any) => recommended);
    // Without what was shown, nobody can say whether it is still the same
    expect((await call('POST', `/projects/${id}/choice`, { hash })).body.error).toMatch(/was changed since/);
    expect((await choose({ hash })).status).toBe(200);
    expect((await lost()).sort()).toEqual([[false, ['Other history']], [true, ['Counts']]]);
    await call('POST', `/projects/${id}/close`, { head: (await projectOf()).head });
    // What was put aside can still be read
    expect(await projectOf()).toMatchObject({ open: false });
  });

  it('close with lost content only after a confirmation, and go on with the last known value', async () => {
    const ticket = await add(owner, 'Moved');
    await (await owner.open(id)).updateTicket(ticket, { column: 'done' });
    owner = await server.restore(server.backup(), owner);
    // Gone on the server and in the only copy that has reported
    loseBlocks(server, id, contentOf(await owner.open(id), ({ kind }) => kind === 'ticket.update'), owner.store);
    await start();
    const { head, missing } = await projectOf();
    expect(missing).toMatchObject([{ kind: 'ticket.update', ticketId: ticket, title: 'Moved' }]);
    expect((await call('POST', `/projects/${id}/close`, { head })).body.error).toMatch(/Content is missing/);
    expect((await call('POST', `/projects/${id}/close`, { head, accept_lost: true })).status).toBe(200);
    expect((await new Workspace(owner.identity, owner.store).open(id)).state.tickets.get(ticket)?.column).toBe(DEFAULT_COLUMNS[0]?.id);
  });

  it('refuse an unknown project and a wrong fingerprint, and let an agent bring back more', async () => {
    await restore(server.backup());
    const { head } = await projectOf();
    expect((await call('POST', '/projects/00000000-0000-4000-8000-000000000000/close', { head })).status).toBe(404);
    expect((await call('POST', `/agents/${String(hermes.identity.agentId)}/unblock`, { fingerprint: 'x' })).status).toBeGreaterThanOrEqual(400);
    expect((await call('POST', `/agents/${String(hermes.identity.agentId)}/checks`, { projects: [id] })).status).toBe(200);
    expect((await page()).agents).toMatchObject([{ checks: [id] }]);
  });

  it('say that the server cannot be reached, and work again afterwards', async () => {
    await restore(server.backup());
    server.tamper = (): null => null;
    expect((await call('GET')).status).toBe(502);
    server.tamper = undefined;
    expect((await call('GET')).status).toBe(200);
  });

  it('are locked before the owner has unlocked', async () => {
    await start();
    await call('POST', '/api/local/door/lock');
    expect((await call('GET')).status).toBe(423);
  });
});

describe('decisions about projects that cannot come back as they were', () => {
  const sqlite = (): Database.Database => (server.db as unknown as { db: Database.Database }).db;
  const takeOver = async (): Promise<{ source: string; target: Project }> => {
    const source = server.service.createProject('Old').id;
    const target = await owner.create('New', '', DEFAULT_COLUMNS, [], { source, origin: '{}' });
    await target.addTakenOver([{ kind: 'ticket.create', objectId: '11111111-1111-4111-8111-111111111111', texts: { title: 'Readable', [ORIGIN]: '{}' }, values: { column: 'backlog' } }], 2);
    return { source, target };
  };
  it.each([true, false])('give up a project nobody can check, and say whether the old one is still there (%s)', async (exists) => {
    const { source, target } = await takeOver();
    owner = await server.restore(server.backup(), owner);
    damageEntry(server, target.id, 2, owner.store);
    if (!exists) {
      sqlite().pragma('foreign_keys = OFF');
      sqlite().prepare('DELETE FROM projects WHERE id = ?').run(source);
    }
    await start();
    const stuckOf = async (): Promise<unknown> => (await page()).projects.find((project: { id: string }) => project.id === target.id).stuck;
    expect(await stuckOf()).toEqual({ source, sourceExists: exists, givenUp: false });
    expect((await call('GET', '/status')).body.open).toBe(2);
    expect((await call('POST', `/projects/${id}/give-up`)).status).toBe(400);
    expect((await call('POST', `/projects/${target.id}/give-up`, { source })).status).toBe(200);
    expect(await stuckOf()).toMatchObject({ givenUp: true });
    expect((await call('GET', '/status')).body.open).toBe(1);
    if (exists) expect(server.service.createTicket(source, 'Can be changed again').title).toBe('Can be changed again');
  });

  it('choose one of two projects that follow the same old one', async () => {
    const { source, target: first } = await takeOver();
    await first.releaseTakeover(first.state.head);
    owner = await server.restore(server.backup(), owner);
    forgetProject(server, first.id);
    const second = await owner.create('Again', '', DEFAULT_COLUMNS, [], { source, origin: '{}' });
    await second.releaseTakeover(second.state.head);
    await start();
    const [found] = (await page()).targets;
    expect(found).toMatchObject({ source, name: 'Old' });
    expect([...found.candidates].sort()).toEqual([first.id, second.id].sort());
    expect((await call('GET', '/status')).body.targets).toBe(1);
    expect((await call('POST', `/sources/${source}/target`, { project_id: second.id })).status).toBe(200);
    expect((await page()).targets).toEqual([]);
    expect((await call('GET', '/status')).body.targets).toBe(0);
    expect(server.service.getProject(source).takenOver?.projectId).toBe(second.id);
  });

  it('close with a lost project key only after a confirmation, and say when it was in use', async () => {
    const project = await owner.open(id);
    const own = project.state.members;
    await project.setMembers(own.slice(1));
    await project.createTicket({ title: 'With the second key' });
    owner = await server.restore(server.backup(), owner);
    sqlite().prepare('DELETE FROM sealed_keys WHERE epoch = 1 AND project_id = ?').run(id);
    const { store } = owner;
    store.write(`projects/${id}.keys.json`, (store.read(`projects/${id}.keys.json`) as { epoch: number }[]).filter(({ epoch }) => epoch !== 1));
    await start();
    const { head, missingEpochs, missingPeriods } = await projectOf();
    expect(missingEpochs).toEqual([1]);
    expect(missingPeriods).toEqual([{ epoch: 1, from: expect.stringMatching(/^20/) as unknown, until: expect.stringMatching(/^20/) as unknown }]);
    expect((await call('POST', `/projects/${id}/close`, { head })).body.error).toMatch(/Content is missing/);
    expect((await call('POST', `/projects/${id}/close`, { head, accept_lost: true })).status).toBe(200);
    // What an agent may have to compare
    expect((await page()).accepted).toEqual([{ id, head: { seq: head.seq, hash: head.hash } }]);
  });
});

it('names deletions of a former owner key also when no backup was restored, and goes on from the entry before', async () => {
  await server.stop();
  server = await new TestServer().start();
  const announced: string[] = [];
  const passkey = (): NewPasskey => ({ credentialId: randomBytes(32).toString('base64'), name: 'Key', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });
  const at = await OwnerDoor.connect(server.store('laptop'), server.address, server.fingerprint, ADMIN_KEY, (text) => { announced.push(text); });
  const first = at.workspaceOf(await at.protect({ password: 'correct-Horse7battery staple', phrase: (await at.state()).offer?.phrase as string, passkeys: [passkey()] }));
  const project = await first.create('Shop', '', DEFAULT_COLUMNS);
  ({ id } = project);
  await server.agent(first, 'Hermes', [id]);
  const ticket = await (await first.open(id)).createTicket({ title: 'X' });
  const { hash } = (await first.open(id)).state.head;
  const open = await first.open(id);
  await open.deleteTicket(ticket);
  const before = open.state.head;
  await open.purgeTicket(ticket, before);
  at.requestChange('keys');
  const { phrase } = at.prepareChange(codeOf(announced));
  owner = at.workspaceOf(await at.change({ password: 'another-Horse8battery staple', phrase, passkeys: [passkey()], adminKey: ADMIN_KEY }));
  await start();

  expect((await call('GET', '/status')).body).toMatchObject({ open: 0, agents: 0, disputed: [id] });
  expect(await projectOf()).toMatchObject({ open: false, disputed: true, formerOwner: true, back: { hash: before.hash }, orders: [{ certain: false, tickets: [{ id: ticket }] }] });
  // The title is gone with the content, so the page also names the time
  expect((await projectOf()).histories).toMatchObject([{ disputed: [{ closing: null, time: expect.stringMatching(/^\d{4}-/) as unknown }] }]);
  expect(before.hash).not.toBe(hash);
  expect((await choose({ hash: before.hash })).status).toBe(200);
  // From here on it is locked and waits like after a restore. Hermes has to be set up again to stay a member
  expect((await call('GET', '/status')).body).toMatchObject({ open: 1, disputed: [] });
  expect(await projectOf()).toMatchObject({ open: true, disputed: false, agents: [{ name: 'Hermes', ready: false }], missing: [{ ticketId: ticket }] });
  const { head } = await projectOf();
  expect((await call('POST', `/projects/${id}/close`, { head, confirm_owner: true, accept_lost: true })).status).toBe(200);
  expect((await new Workspace(owner.identity, owner.store).open(id)).state.tickets.has(ticket)).toBe(true);
  expect((await call('GET', '/status')).body).toMatchObject({ open: 0, disputed: [] });
});

it('asks for each decision of a former owner key before a project gets the new one, also for a restore that was finished long ago', async () => {
  await server.stop();
  server = await new TestServer().start();
  const announced: string[] = [];
  const passkey = (): NewPasskey => ({ credentialId: randomBytes(32).toString('base64'), name: 'Key', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });
  const at = await OwnerDoor.connect(server.store('laptop'), server.address, server.fingerprint, ADMIN_KEY, (text) => { announced.push(text); });
  const first = at.workspaceOf(await at.protect({ password: 'correct-Horse7battery staple', phrase: (await at.state()).offer?.phrase as string, passkeys: [passkey()] }));
  ({ id } = await first.create('Shop', '', DEFAULT_COLUMNS));
  const ticket = await (await first.open(id)).createTicket({ title: 'X' });
  server.db.restores.open(id);
  const { projects } = await new Restore(first).view();
  const closed = await new Restore(first).close(id, { head: projects[0]?.head as ReviewedHead });
  await closed.deleteTicket(ticket);
  await closed.purgeTicket(ticket, closed.state.head);
  at.requestChange('keys');
  const { phrase } = at.prepareChange(codeOf(announced));
  owner = at.workspaceOf(await at.change({ password: 'another-Horse8battery staple', phrase, passkeys: [passkey()], adminKey: ADMIN_KEY }));
  await start();

  expect((await call('GET', '/status')).body).toMatchObject({ open: 0, disputed: [id] });
  const { body } = await call('GET', '/api/local/owner');
  const [{ head, disputed }] = body.projects as { head: object; disputed: { hash: string }[] }[] as [{ head: object; disputed: { hash: string }[] }];
  expect(disputed).toMatchObject([{ closing: { until: expect.stringMatching(/^\d{4}-/) as unknown }, tickets: [] }, { closing: null, tickets: [{ id: ticket }] }]);
  const change = (orders: string[]): Promise<{ status: number; body: any }> => call('POST', `/api/local/owner/projects/${id}`, { confirmed: [], head, orders });
  const all = disputed.map(({ hash }) => hash);
  for (const missing of all) expect((await change(all.filter((hash) => hash !== missing))).body.error).toMatch(/may be forged/);
  expect((await change(all)).status).toBe(200);
  expect((await call('GET', '/status')).body).toMatchObject({ open: 0, disputed: [] });
  expect((await call('GET', '/api/local/owner')).body.projects).toMatchObject([{ open: false, disputed: [] }]);
  expect(await projectOf()).toBeUndefined();
});

describe('unchecked content', () => {
  it('comes into a new project after the owner has looked at it, and only for the owner', async () => {
    const early = server.backup();
    const ticket = await add(hermes, 'Kept aside');
    await (await hermes.open(id)).addComment(ticket, 'A comment');
    const other = server.backup();
    await restore(early);
    await call('POST', `/projects/${id}/close`, { head: (await projectOf()).head });
    await restore(other);
    const { hash } = (await projectOf()).histories.find(({ recommended }: { recommended: boolean }) => recommended);
    await choose({ hash });
    await call('POST', `/projects/${id}/close`, { head: (await projectOf()).head });
    hermes = await pairAgain(hermes);
    const { body: found } = await call('GET', `/projects/${id}/unchecked`);
    expect(found).toMatchObject({ id, name: 'Secret', tickets: [{ id: ticket, title: 'Kept aside', missing: [], drafts: [], diagrams: [], comments: [{ body: 'A comment' }] }] });
    expect((await call('POST', `/projects/${id}/rescue`, { digest: found.digest, name: 'New', tickets: [] })).status).toBe(400);
    const { status, body } = await call('POST', `/projects/${id}/rescue`, { digest: found.digest, name: 'New', tickets: [ticket] });
    expect(status).toBe(200);
    expect((await call('POST', '/finish')).status).toBe(200);
    expect((await call('GET', `/api/projects/${String(body.id)}`)).body.name).toBe('New');
    await expect(hermes.open(body.id as string)).rejects.toThrow();
    expect((await call('GET', '/projects/00000000-0000-4000-8000-000000000000/unchecked')).status).toBe(404);
  });
});

describe('histories with deletions of a former owner key', () => {
  const door = async (name: string): Promise<OwnerDoor> => OwnerDoor.connect(server.store(name), server.address, server.fingerprint, ADMIN_KEY, (text) => { announced.push(text); });
  const announced: string[] = [];
  const passkey = (): NewPasskey => ({ credentialId: randomBytes(32).toString('base64'), name: 'Key', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });
  let x: string;
  let y: string;

  /** Each history has a deletion for good of its own. After that, the owner made new keys. */
  beforeEach(async () => {
    await server.stop();
    server = await new TestServer().start();
    const first = await door('laptop');
    const factors = { password: 'correct-Horse7battery staple', phrase: (await first.state()).offer?.phrase as string };
    const project = await first.workspaceOf(await first.protect({ ...factors, passkeys: [passkey()] })).create('Shop', '', DEFAULT_COLUMNS);
    ({ id } = project);
    [x, y] = [await project.createTicket({ title: 'X' }), await project.createTicket({ title: 'Y' })];
    const shared = project.state.head.seq;
    const backup = server.backup();
    const history = async (title: string, ticket: string): Promise<{ at: OwnerDoor; workspace: Workspace }> => {
      server.replaceAndRun(backup);
      const at = await door('laptop');
      const identity = await at.unlock(factors);
      const workspace = at.workspaceOf('compare' in identity ? await at.confirm() : identity);
      const { projects } = await new Restore(workspace).view();
      const open = await new Restore(workspace).close(id, { head: projects[0]?.head as ReviewedHead });
      await open.createTicket({ title });
      await open.deleteTicket(ticket);
      await open.purgeTicket(ticket, open.state.head);
      return { at, workspace };
    };
    const { workspace: one } = await history('Only in the first', x);
    const early = server.store('early');
    fs.cpSync(one.store.directory, early.directory, { recursive: true });
    one.store.shorten(id, shared, () => undefined);
    const { at } = await history('Only in the second', y);
    at.requestChange('keys');
    const { phrase } = at.prepareChange(codeOf(announced));
    owner = at.workspaceOf(await at.change({ password: 'another-Horse8battery staple', phrase, passkeys: [passkey()], adminKey: ADMIN_KEY }));
    early.saveIdentity(owner.identity);
    await new Workspace(owner.identity, early).open(id).catch(() => undefined);
    await start();
  });

  it('go on only with every deletion confirmed, and the page of the keys sends the owner here', async () => {
    const before = await projectOf();
    expect(before).toMatchObject({ formerOwner: true, back: { takeover: null } });
    // The page shows what is lost in both, and each deletion with its title
    for (const { orders } of before.histories) expect(before.orders.filter(({ hash }: { hash: string }) => orders.includes(hash))).toMatchObject([{ certain: false, tickets: [{ title: expect.stringMatching(/^[XY]$/) as unknown }] }]);
    const { hash, orders } = before.histories.find(({ current }: { current: boolean }) => !current);
    expect((await choose({ hash })).body.error).toMatch(/may be forged/);
    expect((await choose({ hash, orders })).status).toBe(200);
    const { head } = await projectOf();
    const refused = await call('POST', `/api/local/owner/projects/${id}`, { confirmed: [], head });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/^This history contains deletions/);
    expect((await call('POST', `/projects/${id}/close`, { head, orders })).status).toBe(403);
    expect((await call('POST', `/projects/${id}/close`, { head, confirm_owner: true })).status).toBe(400);
    expect((await call('POST', `/projects/${id}/close`, { head, orders, confirm_owner: true })).status).toBe(200);
    const { state } = await new Workspace(owner.identity, owner.store).open(id);
    expect([state.tickets.has(x), state.tickets.has(y)]).toEqual([false, true]);
  });

  it('or from the state both share, without any deletion', async () => {
    const { back } = await projectOf();
    expect((await choose({ hash: back.hash, orders: [] })).status).toBe(200);
    const { head, histories, back: none } = await projectOf();
    expect(none).toBeNull();
    // The page asks to confirm what the others lose
    expect(histories.filter(({ current }: { current: boolean }) => !current)).toHaveLength(2);
    expect(histories.find(({ current }: { current: boolean }) => current)).toMatchObject({ hash: back.hash, changes: [] });
    expect((await call('POST', `/projects/${id}/close`, { head, confirm_owner: true })).status).toBe(200);
    const { state } = await new Workspace(owner.identity, owner.store).open(id);
    expect([state.tickets.has(x), state.tickets.has(y)]).toEqual([true, true]);
  });
});

it('an agent that was set up after the backup can be set up again', async () => {
  const backup = server.backup();
  const iris = await server.agent(owner, 'Iris', [id]);
  await add(iris, 'Only Iris has it');
  await restore(backup);
  // The project still names Iris, the server does not know Iris any more
  expect((await projectOf()).agents.map(({ name }: { name: string }) => name)).toEqual(['Hermes', 'Iris']);
  expect((await page()).agents).toHaveLength(2);
  expect((await call('POST', '/invitations', { agent_id: iris.identity.agentId, project_ids: [id] })).status).toBe(200);
});

describe('newer rules', () => {
  const NEWER = 'This project uses newer rules. Update agentboard-client';
  /** Raises the rules, then writes something only a newer version could judge. */
  const raise = async (title: string, store = owner.store): Promise<void> => {
    const project = await new Workspace(owner.identity, store).open(id);
    await submit(owner, project, { admin: { rules: 2 } });
    await project.sync();
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title, column: 'backlog' } }] });
    await project.sync();
  };
  const expectNothing = (shown: unknown, ...secrets: string[]): void => { for (const secret of secrets) expect(JSON.stringify(shown)).not.toContain(secret); };

  it('show no content after a restore, say why, and nothing is signed without understanding it', async () => {
    const ticket = await add(owner, 'Known title');
    await raise('Later title');
    await restore(server.backup());
    const project = await projectOf();
    expectNothing(project, 'Secret', 'Known title', 'Later title');
    expect(project).toMatchObject({ name: id, problem: NEWER, columns: [], tickets: {}, histories: [{ current: true, newer: true }] });
    expect((await call('POST', `/projects/${id}/close`, { head: project.head })).body.error).toBe(NEWER);
    const rescue = await call('GET', `/projects/${id}/unchecked`);
    expect(rescue).toMatchObject({ status: 403, body: { error: NEWER } });
    expect((await call('POST', `/projects/${id}/rescue`, { digest: '', name: 'New', tickets: [ticket] })).body.error).toBe(NEWER);
    expect(await projectOf()).toMatchObject({ open: true });
  });

  it('leave the choice of a history that is understood, and what was put aside stays closed', async () => {
    const early = server.backup();
    // Only another computer has them
    const elsewhere = server.store('elsewhere');
    await raise('Later title', elsewhere);
    const later = server.backup();
    await restore(early);
    await call('POST', `/projects/${id}/close`, { head: (await projectOf()).head });
    await add(owner, 'Counts');
    await restore(later);
    const both = await projectOf();
    expectNothing(both, 'Later title');
    expect(both).toMatchObject({ name: id, problem: NEWER });
    expect(both.histories.map(({ current, newer }: any) => [current, newer]).sort()).toEqual([[false, false], [true, true]]);
    expect((await call('POST', `/projects/${id}/close`, { head: both.head })).body.error).toBe(NEWER);
    expect((await choose({ hash: both.histories.find(({ newer }: any) => !newer).hash })).status).toBe(200);
    const known = await projectOf();
    expectNothing(known, 'Later title');
    expect(known).toMatchObject({ name: 'Secret', problem: null });
    expect((await call('POST', `/projects/${id}/close`, { head: known.head })).status).toBe(200);
    elsewhere.saveIdentity(owner.identity);
    expect(titles(await new Workspace(owner.identity, elsewhere).open(id))).toEqual(['Counts']);
    expectNothing(lostChanges(elsewhere), 'Later title');
    expect((await call('GET', `/projects/${id}/unchecked`)).body.error).toBe(NEWER);
  });

  it('hide the name of a closed project as well', async () => {
    await raise('Later title');
    await start();
    const { closed } = await page();
    expect(closed).toEqual([{ id, name: id }]);
  });

  it('of a history that begins anew, in a project the server cannot check, are named before the choice', async () => {
    await raise('Later title');
    forgetProject(server, id);
    await restore(server.backup());
    const project = await projectOf();
    expectNothing(project, 'Secret', 'Later title');
    expect(project).toMatchObject({ name: id, histories: [{ newer: true }] });
  });
});
