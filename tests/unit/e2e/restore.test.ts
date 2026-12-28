import Database from 'better-sqlite3';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBatchRoutes } from '../../../src/api/routes/batch.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import type { ChangeContent } from '../../../src/e2e/board.js';
import { appendEntry, entryHash, parseEntry } from '../../../src/e2e/chain.js';
import { generateKeyPair, keyId, sign, type KeyPair, sign as signValue } from '../../../src/e2e/keys.js';
import type { Member } from '../../../src/e2e/membership.js';
import { signOwnerChange, signOwnerLine } from '../../../src/e2e/owner-change.js';
import { isLost } from '../../../src/e2e/restore.js';
import { runKeysCommand } from '../../../src/keys.js';
import { BoardService } from '../../../src/services/board.service.js';
import type { RestoreStatus } from '../../../src/services/restore.js';
import type { Agent } from '../../../src/types.js';
import { v7 } from 'uuid';
import { exampleVault } from './example-vault.js';
import { Forge, type Submission, type Wish } from './forge.js';

const ADMIN_KEY = 'a'.repeat(40);
const owner = generateKeyPair();
const [hermes, iris] = [generateKeyPair(), generateKeyPair()];
const [T1, T2] = ['ticket-0001', 'ticket-0002'];

let dir: string;
let file: string;
let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let person: Record<string, string>;
let agents: { hermes: Agent; iris: Agent };
let forge: Forge;
let sent: Submission[];

const start = (): void => {
  db = new AgentboardDB(file);
  service = new BoardService(db);
  app = express();
  app.use(express.json({ limit: '12mb' }));
  app.use('/api/e2e', createE2eRoutes(service));
  app.use('/api/batch', createBatchRoutes(service));
};
const send = async (method: 'get' | 'post' | 'put', route: string, headers: object, body?: object): Promise<request.Response> =>
  request(app)[method](`/api/e2e${route}`).set(headers).send(body);
const as = (agent: Agent): object => ({ 'X-Api-Key': agent.apiKey });
const members = (): Member[] => [
  { agentId: agents.hermes.id, name: 'Hermes', keys: hermes.publicKeys }, { agentId: agents.iris.id, name: 'Iris', keys: iris.publicKeys },
];
const project = (more = ''): string => `/projects/${forge.projectId}${more}`;
const entries = (): string => project('/entries');
const headersOf = (author: KeyPair): object => (author === hermes ? as(agents.hermes) : author === iris ? as(agents.iris) : person);
/** Signs, sends and keeps, as a client does. */
const write = async (author: KeyPair, ...wishes: Wish[]): Promise<Submission> => {
  const submission = forge.sign(author, wishes);
  const answer = await send('post', entries(), headersOf(author), submission);
  expect(answer.body).toMatchObject({ seq: submission.entry.seq });
  forge.accept(submission);
  sent.push(submission);
  return submission;
};
const ticket = (id: string, values: Wish['values'] = {}): Wish => ({ kind: 'ticket.create', id, texts: { title: id }, values: { column: 'todo', ...values } });
const comment = (id: string, parentId = T1): Wish => ({ kind: 'comment.create', id, parentId, texts: { body: id } });
const purge = (id: string): Wish => {
  const { seq, hash } = forge.state.tickets.get(id)?.deleted as { seq: number; hash: string };
  return { kind: 'ticket.purge', id, refers: { seq, hash } };
};
const purgeProject = async (): Promise<Submission> => {
  await write(owner, { kind: 'project.delete' });
  const { seq, hash } = forge.state.deleted as { seq: number; hash: string };
  return write(owner, { kind: 'project.purge', refers: { seq, hash } });
};

const backup = (): void => {
  const other = new Database(file);
  other.pragma('wal_checkpoint(TRUNCATE)');
  other.close();
  fs.copyFileSync(file, path.join(dir, 'backup.db'));
};
const putBack = (): void => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  fs.copyFileSync(path.join(dir, 'backup.db'), file);
};
/** Stops the server, puts the copy in its place, runs the command and starts again. */
const restore = (env: NodeJS.ProcessEnv = {}): string => {
  putBack();
  const output = runKeysCommand(['after-restore'], { DB_PATH: file, ...env }, false).join('\n');
  person = { 'X-Admin-Key': env['ADMIN_API_KEY'] ?? /admin-\S+/.exec(output)?.[0] ?? '' };
  start();
  return output;
};
const restoreNow = (): void => { backup(); restore(); };
const status = async (): Promise<RestoreStatus> => (await send('get', '/restore', person)).body as RestoreStatus;
const statusOf = async (id = forge.projectId): Promise<RestoreStatus['projects'][number]> => (await status()).projects.find((each) => each.id === id) as RestoreStatus['projects'][number];
const confirm = async (): Promise<void> => { expect((await send('put', '/owner', person, { keys: owner.publicKeys })).status).toBe(200); };
const deliver = async (given: readonly (Pick<Submission, 'entry'> & { contents: (ChangeContent | null)[] } & Partial<Submission>)[], headers: object = person, more: object = {}): Promise<request.Response> => send('post', `/restore${entries()}`, headers, {
  entries: given.map(({ entry, contents }) => ({ entry, contents })), keys: given.flatMap(({ keys = [] }) => keys), files: given.flatMap(({ files = [] }) => files), ...more,
});
type CloseOptions = Parameters<Forge['close']> extends [string, ...infer Rest] ? Rest : never;
const close = async (...options: CloseOptions): Promise<request.Response> => {
  const submission = forge.close((await status()).set, ...options);
  const answer = await send('post', entries(), person, submission);
  if (answer.status === 200) { forge.accept(submission); sent.push(submission); }
  return answer;
};
/** The same project at an earlier point, to write another history. */
const forkAt = (seq: number): Forge => {
  const fork = new Forge(owner);
  Object.assign(fork, { projectId: forge.projectId, keys: new Map(forge.keys) });
  fork.state = { ...fork.state, projectId: forge.projectId, usedIds: new Set([forge.projectId]) };
  for (const submission of sent.slice(0, seq)) fork.accept(submission);
  return fork;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-restore-'));
  file = path.join(dir, 'board.db');
  start();
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  person = { 'X-Admin-Key': ADMIN_KEY };
  agents = { hermes: service.createAgent('Hermes'), iris: service.createAgent('Iris') };
  await confirm();
  forge = new Forge(owner);
  sent = [forge.creation(members())];
  expect((await send('post', '/projects', person, sent[0])).status).toBe(200);
  forge.accept(sent[0] as Submission);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('keys after-restore', () => {
  it('Backup zurückgespielt, Admin-Schlüssel unverändert aus der Umgebung: the old sessions of people end all the same', () => {
    const session = service.signIn(ADMIN_KEY) as string;
    backup();
    restore({ ADMIN_API_KEY: ADMIN_KEY });
    expect(service.signIn(ADMIN_KEY)).toBeDefined();
    expect(service.hasSession(session)).toBe(false);
  });

  it('Backup zurückgespielt: refuses every old access, and keeps names and assignments', async () => {
    const readable = service.createProject('Readable', '', agents.hermes.id);
    const task = service.createTicket(readable.id, 'Task', '', undefined, agents.hermes.id);
    service.assignTicket(readable.id, task.id, agents.hermes.id);
    service.resetKey('runtime');
    const session = service.signIn(ADMIN_KEY) as string;
    await write(hermes, ticket(T1, { assignee: agents.hermes.id }));
    db.devices.approve(agents.iris.id, JSON.stringify(iris.publicKeys));
    const { set } = await status();
    backup();
    const output = restore();
    expect(output).toMatch(/admin-[\s\S]*runtime[\s\S]*After a restore/);
    expect(service.hasSession(session)).toBe(false);
    expect((await send('get', '/projects', { 'X-Admin-Key': ADMIN_KEY })).status).toBe(403);
    expect((await send('get', '/projects', as(agents.hermes))).status).toBe(403);
    expect(service.devices.needsSignIn(agents.iris.id)).toBe(false);
    expect(await status()).toMatchObject({ ownerConfirmed: false, agents: [{ name: 'Hermes' }, { name: 'Iris' }], projects: [{ open: true, closing: 0 }] });
    expect((await status()).set).not.toBe(set);
    expect(service.getTicket(readable.id, task.id)).toMatchObject({ assigneeId: agents.hermes.id });
    expect((await send('get', '/agents', person)).body).toMatchObject([{ id: agents.hermes.id, suspended: true }, { id: agents.iris.id, suspended: true }]);

    // Whoever does not belong here any more is removed for real, and only then loses the tickets
    service.deactivateAgent(agents.hermes.id);
    expect(service.getTicket(readable.id, task.id)).toMatchObject({ assigneeId: null });
    const back = service.reactivateAgent(agents.iris.id);
    expect((await status()).agents).toEqual([]);
    expect((await send('get', '/projects', as(back))).status).toBe(200);
  });

  it('keeps keys from the environment, but not those an old backup holds as plain text', () => {
    backup();
    const NEW_KEY = 'n'.repeat(40);
    expect(restore({ ADMIN_API_KEY: NEW_KEY, RUNTIME_API_KEY: 'r'.repeat(40) })).toMatch(/ADMIN_API_KEY stays valid[\s\S]*RUNTIME_API_KEY stays valid/);
    expect(service.signIn(NEW_KEY)).toBeDefined();
    const old = path.join(dir, 'old.db');
    const plain = new Database(old);
    plain.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('admin_api_key', '${NEW_KEY}')`);
    plain.close();
    expect(() => runKeysCommand(['after-restore'], { DB_PATH: old, ADMIN_API_KEY: NEW_KEY }, true)).toThrow(/Change ADMIN_API_KEY first/);
    expect(runKeysCommand(['after-restore'], { DB_PATH: old, ADMIN_API_KEY: 'o'.repeat(40) }, true).join('\n')).not.toMatch(/Encrypted projects/);
    const empty = path.join(dir, 'empty.db');
    new Database(empty).exec('CREATE TABLE x (y)').close();
    expect(runKeysCommand(['after-restore'], { DB_PATH: empty }, true).join()).toMatch(/admin-/);
    expect(() => runKeysCommand(['after-restore'], { DB_PATH: path.join(dir, 'missing.db') }, true)).toThrow(/no database/);
    expect(fs.existsSync(path.join(dir, 'missing.db'))).toBe(false);
  });

  it('Vorgang von vor der Rücksicherung: is refused by its former data id, a new one succeeds', async () => {
    const { set } = await status();
    backup();
    restore();
    const agent = service.reactivateAgent(agents.hermes.id);
    const run = async (id: unknown): Promise<request.Response> => request(app).post('/api/batch').set(as(agent)).send({ operations: [{ op: 'create_project', args: { name: 'Again' }, data_set: id }] });
    expect((await run(set)).body.results[0]).toMatchObject({ ok: false, code: 'data_set_changed' });
    expect((await run((await status()).set)).body.results[0]).toMatchObject({ ok: true });
    expect((await run(1)).status).toBe(400);
    expect(service.getAllProjects()).toHaveLength(1);
  });

  it('Agent nach dem Backup eingerichtet: comes back under its id, but only if the owner has signed it', async () => {
    backup();
    const late = service.createAgent('Late');
    const keys = generateKeyPair();
    const list = [...members(), { agentId: late.id, name: 'Late', keys: keys.publicKeys }, { agentId: 'office-computer', name: 'Office', keys: generateKeyPair().publicKeys, computer: true as const }];
    // The newest name counts
    await write(owner, { kind: 'members.update', members: list.map((each) => (each.agentId === late.id ? { ...each, name: 'Early' } : each)) });
    await write(owner, { kind: 'members.update', members: list });
    await write(owner, { kind: 'members.update', members: [...list, { agentId: 'agent-later', name: 'Later', keys: generateKeyPair().publicKeys }] });
    restore();
    await confirm();
    let count = 0;
    const pair = async (agentId: unknown, headers = person): Promise<request.Response> => send('post', '/pairings', headers, { pairingId: `${'p'.repeat(40)}${String(count++)}`, agentId });
    expect((await pair(late.id)).status).toBe(404);
    // Another key than the one of the owner signs nothing here
    const thief = new Forge(generateKeyPair());
    db.restores.addAside(thief.creation([{ agentId: 'agent-of-thief', name: 'Thief', keys: keys.publicKeys }]).entry, []);
    const copy = thief.sign(hermes, [{ kind: 'members.update', members: [{ agentId: 'agent-of-thief', name: 'Thief', keys: keys.publicKeys }] }], { projectId: forge.projectId });
    db.restores.addAside(copy.entry, copy.contents);
    await deliver(sent);
    for (const wrong of ['agent-of-thief', 'office-computer', 5]) expect((await pair(wrong)).status).toBe(404);
    expect((await pair(late.id, as(late))).status).toBe(403);
    expect((await pair(late.id)).body).toMatchObject({ agentId: late.id });
    expect(service.getAgentById(late.id)).toMatchObject({ name: 'Late', deactivatedAt: null });
    expect((await pair(late.id)).body).toMatchObject({ agentId: late.id });
    service.deactivateAgent(late.id);
    expect((await pair(late.id)).status).toBe(404);
  });

  it('counts the stored owner again only after the admin has confirmed it', async () => {
    backup();
    restore();
    const vault = exampleVault(1);
    expect((await send('put', '/owner/vault', person, { vault, signature: sign('owner-vault', vault as never, owner.secretKeys) })).body).toMatchObject({ code: 'owner_unconfirmed' });
    expect((await deliver([])).body).toMatchObject({ code: 'owner_unconfirmed' });
    expect((await send('get', '/owner', person)).body).toMatchObject({ unconfirmed: true });
    // A thief with other keys, even with the admin key
    expect((await send('put', '/owner', person, { keys: hermes.publicKeys })).status).toBe(409);
    await confirm();
    expect((await send('get', '/owner', person)).body).toEqual({ keys: owner.publicKeys });
    expect((await status()).ownerConfirmed).toBe(true);
  });

  it('Eigentümerschlüssel seit dem Backup gewechselt: takes the newer key of the owner with its line', async () => {
    backup();
    const next = generateKeyPair();
    forge.confirm(next);
    restore();
    const keys = next.publicKeys;
    expect((await send('put', '/owner', person, { keys, line: signOwnerLine(next, [hermes.publicKeys]) })).status).toBe(409);
    const line = signOwnerLine(next, [owner.publicKeys]);
    // The admin key alone is not enough: anybody can sign that the stored key came before his own
    for (const approval of [undefined, signOwnerChange(next, keys, [owner.publicKeys]), signOwnerChange(owner, hermes.publicKeys, [owner.publicKeys])]) expect((await send('put', '/owner', person, { keys, line, approval })).status).toBe(400);
    expect((await send('get', '/owner', person)).body).toMatchObject({ keys: owner.publicKeys, unconfirmed: true });
    expect((await send('put', '/owner', person, { keys, line, approval: signOwnerChange(owner, keys, [owner.publicKeys]) })).status).toBe(200);
    // Then it takes over the project, although that is still locked
    const change = forge.ownerChange(members());
    expect((await send('post', entries(), person, change)).status).toBe(200);
    forge.accept(change);
    expect((await close(members())).status).toBe(200);
    // Whoever stole the old key cannot close anything any more
    const stolen = forge.close((await status()).set, members(), {}, [], owner);
    expect((await send('post', entries(), person, stolen)).status).toBe(400);
  });

  it('Löschauftrag des früheren Eigentümerschlüssels: deletes nothing until the owner has confirmed the project', async () => {
    await write(hermes, ticket(T1));
    await write(hermes, { kind: 'ticket.delete', id: T1 });
    await write(owner, purge(T1));
    const [, added] = sent as [Submission, Submission];
    backup();
    const next = generateKeyPair();
    restore();
    expect((await send('put', '/owner', person, { keys: next.publicKeys, line: signOwnerLine(next, [owner.publicKeys]), approval: signOwnerChange(owner, next.publicKeys, [owner.publicKeys]) })).status).toBe(200);
    expect(await statusOf()).toMatchObject({ disputed: true });
    const kept = (): boolean => db.e2e.entries(forge.projectId, 1, 1)[0]?.contents[0] !== null;
    await deliver([added]);
    expect(kept()).toBe(true);
    forge.confirm(next);
    // Confirmed on another computer, which delivers it
    const change = forge.ownerChange(members());
    expect((await deliver([change])).body).toMatchObject({ head: { seq: change.entry.seq } });
    expect(await statusOf()).toMatchObject({ disputed: false });
    expect(kept()).toBe(false);
  });
});

it('Projektschlüssel fehlt nach einem Wechsel der Eigentümerschlüssel: the change names exactly the lost ones', async () => {
  backup();
  const next = generateKeyPair();
  forge.confirm(next);
  restore();
  await send('put', '/owner', person, { keys: next.publicKeys, line: signOwnerLine(next, [owner.publicKeys]), approval: signOwnerChange(owner, next.publicKeys, [owner.publicKeys]) });
  expect((await send('post', entries(), person, forge.changeWithout([1], members()))).body.error).toMatch(/not exactly/);
  new Database(file).prepare('DELETE FROM e2e_wrapped_keys WHERE epoch = 1').run();
  expect((await statusOf()).missing.epochs).toEqual([1]);
  expect((await send('post', entries(), person, forge.ownerChange(members()))).body.error).toMatch(/not exactly/);
  const change = forge.changeWithout([1], members());
  expect((await send('post', entries(), person, change)).status).toBe(200);
  forge.accept(change);
  expect((await statusOf()).missing.epochs).toEqual([]);
  expect((await close(members())).status).toBe(200);
});

describe('check access', () => {
  let checker: Agent;

  beforeEach(async () => {
    await write(hermes, ticket(T1));
    backup();
    await write(hermes, comment('comment-01'));
    restore();
    await confirm();
    checker = service.reactivateAgent(agents.hermes.id);
  });

  it('Prüfzugang: may compare and deliver, but neither read content nor write', async () => {
    const chain = `/restore${project('/chain')}`;
    const all = [`${chain}?after=0`, entries(), project('/files/x')];
    for (const route of all) expect((await send('get', route, as(checker))).status).toBe(404);
    expect((await deliver(sent, as(checker))).status).toBe(404);
    const [creation] = sent as [Submission];
    await send('put', '/restore/claims', as(checker), { projects: [{ id: forge.projectId, seq: 3, hash: entryHash(creation.entry), note: 'x' }] });
    await send('put', '/restore/claims', person, { projects: [] });
    expect((await status()).claims).toEqual([{ agentId: checker.id, id: forge.projectId, seq: 3, hash: entryHash(creation.entry) }]);
    expect((await send('put', `/restore/checks/${checker.id}`, as(checker), { projects: [forge.projectId] })).status).toBe(403);
    expect((await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] })).status).toBe(200);
    expect((await send('get', '/restore', as(checker))).body).toEqual({ set: (await status()).set, checks: [{ id: forge.projectId, open: true }] });
    expect((await statusOf()).checkers).toEqual([checker.id]);

    const read = await send('get', chain, as(checker));
    expect(read.body.entries).toMatchObject([{ contents: [null, { list: { members: [{ name: 'Hermes' }, {}] } }] }, { contents: [null] }]);
    expect(JSON.stringify(read.body)).not.toMatch(/"ct"|"opening"|"wrapped"/);
    for (const route of [...all.slice(1), `/restore${project('/aside')}`]) expect((await send('get', route, as(checker))).status).toBeGreaterThanOrEqual(401);
    expect((await send('post', entries(), as(checker), forge.sign(hermes, [ticket(T2)]))).status).toBe(404);
    expect((await send('put', `/restore${project('/choice')}`, as(checker), {})).status).toBe(403);
    expect((await deliver(sent, as(checker))).body).toMatchObject({ head: { seq: 3 } });
    expect((await send('get', '/projects', as(checker))).body).toEqual([]);

    // Removed: nothing is left of it
    service.deactivateAgent(checker.id);
    expect(db.restores.checks()).toEqual([]);
  });

  it('Agent nach dem Abschluss entfernt: its check access ends with the member list that leaves it out', async () => {
    const chain = `/restore${project('/chain')}?after=0`;
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    await send('put', `/restore/checks/${agents.iris.id}`, person, { projects: [forge.projectId, 'project-other'] });
    await deliver(sent);
    expect((await close(members().slice(0, 1))).status).toBe(200);
    // Needed to follow the closing entry, also by whoever is not back yet
    expect(db.restores.checks()).toHaveLength(3);
    const change = forge.sign(owner, [{ kind: 'members.update', members: [] }], { epoch: forge.state.epoch + 1 });
    expect((await send('get', chain, as(checker))).status).toBe(200);
    expect((await send('post', entries(), person, change)).status).toBe(200);
    expect((await send('get', chain, as(checker))).status).toBe(404);
    expect((await deliver(sent, as(checker))).status).toBe(404);
    expect(db.restores.checks()).toEqual([{ agentId: agents.iris.id, projectId: 'project-other' }]);
  });

  it('Agent liefert Müll: what breaks the rules is not kept, and the rest is limited', async () => {
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    const wrong = Array.from({ length: 30 }, (_, index) => forge.sign(hermes, [ticket(`ticket-1${String(index).padStart(3, '0')}`, { column: 'nowhere' })]));
    const child = appendEntry({ seq: 4, hash: entryHash((wrong[0] as Submission).entry) }, { ...(wrong[0] as Submission).entry, operationId: 'operation-child' }, hermes);
    expect((await deliver([...sent, ...wrong, { entry: child, contents: (wrong[0] as Submission).contents }], as(checker))).body).toMatchObject({ head: { seq: 3 }, refused: 31 });
    expect(await statusOf()).toMatchObject({ aside: 0, open: true });
    // Nobody can check these: what came before is unknown
    const lost = Array.from({ length: 21 }, (_, index) => ({ entry: appendEntry({ seq: 50 + index, hash: 'a'.repeat(64) }, (wrong[0] as Submission).entry, hermes), contents: [null] }));
    expect((await deliver(lost, as(checker))).status).toBe(409);
    expect((await deliver(lost.slice(0, 20), as(checker))).status).toBe(200);
    expect((await deliver(lost.slice(0, 20), as(checker))).status).toBe(200);
    expect((await deliver(lost.slice(20), as(checker))).body.error).toMatch(/too much/i);
    expect(await statusOf()).toMatchObject({ aside: 20 });
    // The owner is not held up by it
    expect((await deliver(lost)).status).toBe(200);
    expect((await close(members())).status).toBe(200);
  });

  it('checks what it is asked for', async () => {
    for (const projects of [undefined, [1], ['../x'], Array.from({ length: 1001 }, () => forge.projectId)]) {
      expect((await send('put', `/restore/checks/${checker.id}`, person, { projects })).status).toBe(400);
      expect((await send('put', '/restore/claims', as(checker), { projects })).status).toBe(400);
    }
    expect((await send('put', '/restore/checks/nobody', person, { projects: [] })).status).toBe(404);
    expect((await send('get', `/restore${project('/chain?after=x')}`, person)).status).toBe(400);
    expect((await send('get', '/restore/projects/project-unknown/chain', person)).body).toMatchObject({ entries: [], head: { seq: 0 } });
    expect((await deliver([], person, { entries: 1 })).status).toBe(400);
  });
});

describe('missing entries', () => {
  it('Client liefert fehlende Einträge: they come back unchanged and without a limit of time', async () => {
    await write(hermes, ticket(T1));
    backup();
    await write(hermes, comment('comment-01'));
    await write(iris, ticket(T2, { dependsOn: [T1] }));
    restore();
    await confirm();
    expect((await send('post', entries(), person, forge.sign(owner, [ticket('ticket-0003')]))).body).toMatchObject({ code: 'restore_open' });
    // Out of order and in parts
    expect((await deliver(sent.slice(3))).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ aside: 1, head: { seq: 2 } });
    expect((await deliver(sent.slice(2, 3))).body).toMatchObject({ head: forge.state.head });
    expect((await deliver(sent)).body).toMatchObject({ head: forge.state.head });
    expect(await statusOf()).toMatchObject({ aside: 0, open: true, missing: { contents: [], files: [] } });
    expect(db.e2e.entries(forge.projectId, 0, 10).map(({ entry }) => entry)).toEqual(sent.map(({ entry }) => entry));

    expect((await close(members())).status).toBe(200);
    expect(await statusOf()).toMatchObject({ open: false, closing: 1 });
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    await write(hermes, comment('comment-02'));
  });

  it('refuses what was not signed like this', async () => {
    const added = await write(hermes, ticket(T1));
    const other = forge.sign(hermes, [ticket('ticket-0009')]);
    backup();
    restore();
    await confirm();
    expect((await deliver([{ ...added, contents: other.contents }])).status).toBe(400);
    expect((await deliver([{ ...added, contents: [{}] }])).status).toBe(400);
    const [creation] = sent as [Submission];
    expect((await deliver([{ ...creation, contents: [creation.contents[0] as ChangeContent, { list: { ...creation.contents[1]?.list, epoch: 2 } as never }] }])).status).toBe(400);
    expect((await deliver([{ ...new Forge(owner).creation(), keys: [], contents: [null, null] }])).status).toBe(400);
    expect((await deliver([], person, { keys: [{ ...creation.keys[0], epoch: 7 }] })).status).toBe(400);
    expect((await deliver([], person, { files: [added.contents[0]?.sealed?.['title']] })).status).toBe(400);
    // Signed and complete, but against the rules of the board: the content is not taken
    const wrong = forge.sign(hermes, [ticket(T2, { column: 'nowhere' })]);
    expect((await deliver([{ ...wrong, contents: [null] }])).body).toMatchObject({ head: { seq: 3 } });
    expect((await deliver([wrong])).status).toBe(400);
    expect(db.e2e.entries(forge.projectId, 2, 1)[0]?.contents).toEqual([null]);
  });

  it('keeps aside what somebody signed who does not belong here', async () => {
    await write(hermes, ticket(T1));
    restoreNow();
    await confirm();
    // Signed by nobody who belongs here: kept aside, but never part of the project
    const stranger = forge.sign(generateKeyPair(), [ticket(T2)]);
    expect((await deliver([stranger])).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ aside: 1, head: { seq: 2 } });
  });

  it('Projekt erst nach dem Backup angelegt: comes back as a whole, and says that the project keys of the owner are missing', async () => {
    backup();
    forge = new Forge(owner);
    const creation = forge.creation(members());
    expect((await send('post', '/projects', person, creation)).status).toBe(200);
    forge.accept(creation);
    restore();
    await confirm();
    sent = [creation];
    expect((await deliver([{ ...creation, keys: [] }])).body).toMatchObject({ head: { seq: 1 } });
    expect(await statusOf()).toMatchObject({ open: true, missing: { epochs: [1] } });
    expect((await deliver([creation])).body).toMatchObject({ head: { seq: 1 } });
    expect(await statusOf()).toMatchObject({ open: true, missing: { epochs: [] } });
    expect((await close(members())).status).toBe(200);
    const readable = service.createProject('Readable');
    expect((await send('post', `/restore/projects/${readable.id}/entries`, person, {})).status).toBe(409);
  });

  it('brings back files, and names those nobody has', async () => {
    await write(hermes, ticket(T1));
    backup();
    const draft: Wish = { kind: 'draft.save', id: 'draft-0001', parentId: T1, texts: { title: 'Page' }, file: { field: 'html', content: Buffer.from('<p>') } };
    const added = await write(hermes, draft);
    restore();
    await confirm();
    expect((await deliver([{ ...added, files: [] }])).body).toMatchObject({ head: { seq: 3 }, wanted: [expect.any(String)] });
    expect(await statusOf()).toMatchObject({ missing: { files: [{ ticketId: T1 }] } });
    // Neither all of it nor less can be given up
    const [lost] = (await statusOf()).missing.files.map(({ hash }) => ({ seq: 3, index: 0, file: hash }));
    expect((await close(members())).body.error).toMatch(/not exactly/);
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(await statusOf()).toMatchObject({ missing: { files: [] } });
    expect((await close(members(), { lost: [lost as never] })).body.error).toMatch(/not exactly/);
  });

  it('Datei eines endgültig gelöschten Tickets: is not stored again, whatever else names it', async () => {
    await write(hermes, ticket(T1), ticket(T2));
    backup();
    const draft = (id: string, parentId: string): Wish => ({ kind: 'draft.save', id, parentId, texts: { title: 'Page' }, file: { field: 'html', content: Buffer.from('<p>') } });
    const added = await write(hermes, draft('draft-0001', T1));
    const { ct } = added.files[0] as { ct: string };
    // Names the same file at another ticket
    const signed = forge.sign(hermes, [draft('draft-0002', T2)]);
    const [change] = signed.entry.changes as [(typeof signed.entry.changes)[number]];
    const copy = { ...signed, files: added.files, entry: appendEntry(forge.state.head, { ...signed.entry, changes: [{ ...change, sealed: { ...change.sealed, html: added.entry.changes[0]?.sealed?.['html'] as string } }] }, hermes) };
    forge.accept(copy);
    sent.push(copy);
    const later = [forge.do(hermes, { kind: 'ticket.delete', id: T1 }), forge.do(owner, purge(T1))];
    restore();
    await confirm();
    for (const given of [[...sent, ...later], [added, copy]]) {
      expect((await deliver(given)).body).toMatchObject({ head: { seq: 6 }, wanted: [] });
      expect(fs.readFileSync(file).includes(ct) || db.e2e.file(forge.projectId, copy.entry.changes[0]?.sealed?.['html'] as string) !== undefined).toBe(false);
    }
  });

  it('Abzweigung nennt die Datei bei einem gelöschten Ticket: the history that counts decides, so the file of the living one comes back', async () => {
    await write(hermes, ticket(T1), ticket(T2));
    const draft = (id: string, parentId: string): Wish => ({ kind: 'draft.save', id, parentId, texts: { title: 'Page' }, file: { field: 'html', content: Buffer.from('<p>') } });
    const added = await write(hermes, draft('draft-0001', T1));
    const hash = added.entry.changes[0]?.sealed?.['html'] as string;
    // Signed by a member before the deletion, at another ticket
    const signed = forge.sign(hermes, [draft('draft-0002', T2)]);
    const [change] = signed.entry.changes as [(typeof signed.entry.changes)[number]];
    const fork = { ...signed, files: [], entry: appendEntry(forge.state.head, { ...signed.entry, changes: [{ ...change, sealed: { ...change.sealed, html: hash } }] }, hermes) };
    await write(hermes, { kind: 'ticket.delete', id: T2 });
    await write(owner, purge(T2));
    backup();
    restore();
    await confirm();
    new Database(file).exec('DELETE FROM e2e_files').close();
    expect((await deliver([fork])).body).toMatchObject({ wanted: [hash] });
    expect(await statusOf()).toMatchObject({ aside: 1, missing: { files: [{ hash, ticketId: T1 }] } });
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(await statusOf()).toMatchObject({ missing: { files: [] } });
  });

  it('Screenshot fehlt überall: the owner accepts the loss, and an old copy can still bring it back', async () => {
    await write(hermes, ticket(T1));
    const added = await write(hermes, { kind: 'draft.save', id: 'draft-0001', parentId: T1, texts: { title: 'Page' }, file: { field: 'html', content: Buffer.from('<p>') } });
    db.e2e.removeContents(forge.projectId, 'nothing');
    new Database(file).exec('DELETE FROM e2e_files').close();
    backup();
    restore();
    await confirm();
    const lost = (await statusOf()).missing.files.map(({ hash }) => ({ seq: 3, index: 0, file: hash }));
    expect((await close(members(), { lost })).status).toBe(200);
    expect([...forge.state.lost]).toEqual(lost.map(({ file: hash }) => hash));
    expect(await statusOf()).toMatchObject({ missing: { files: [] } });
    expect((await deliver([added])).status).toBe(200);
    expect(db.e2e.file(forge.projectId, lost[0]?.file as string)).toBeDefined();
  });
});

describe('an id that somebody else has taken', () => {
  const sign = async (id: string): Promise<void> => {
    const directory = { v: 1 as const, owner: keyId(owner.publicKeys), version: 1, projects: { [id]: 'encrypted' as const } };
    expect((await send('put', '/directory', person, { directory, signature: signValue('project-directory', directory as never, owner.secretKeys) })).status).toBe(200);
  };
  const LOST = '99999999-0000-4000-8000-000000000001';
  const take = (op: string, args: object): { ok: boolean } => service.executeBatch([{ op, args, operation_id: v7(), object_id: LOST, data_set: db.restores.dataSet() }], agents.hermes.id)[0] as { ok: boolean };

  it('Agent belegt die ID eines verlorenen verschlüsselten Projekts: is refused for projects, tickets and comments', async () => {
    await sign(LOST);
    const { id } = service.createProject('Readable');
    const ticketId = service.createTicket(id, 'One').id;
    expect(take('create_project', { name: 'Twin' }).ok).toBe(false);
    expect(take('create_ticket', { project_id: id, title: 'Twin' }).ok).toBe(false);
    expect(take('add_comment', { project_id: id, ticket_id: ticketId, body: 'Twin' }).ok).toBe(false);
  });

  it('Vorher belegt: the owner gets it back after a person has removed the readable project for good', async () => {
    const lost = new Forge(owner);
    Object.assign(lost, { projectId: LOST });
    lost.state = { ...lost.state, projectId: LOST };
    const { entry, contents } = lost.creation();
    const bring = async (): Promise<request.Response> => send('post', `/restore/projects/${LOST}/entries`, person, { entries: [{ entry, contents }] });
    expect(take('create_project', { name: 'Twin' }).ok).toBe(true);
    expect((await bring()).body.error).toMatch(/already used/);
    await sign(LOST);
    expect((await bring()).body.error).toMatch(/without encryption/);
    service.deleteProject(LOST, null);
    expect((await bring()).status).toBe(409);
    expect(service.getDeletedProjects()).toHaveLength(1);
    service.purgeProject(LOST, service.getDeletedProjects()[0]?.deletionId);
    expect((await bring()).body).toMatchObject({ head: { seq: 1 } });
    expect(take('create_project', { name: 'Twin' }).ok).toBe(false);
  });
});

describe('without a restore that is open', () => {
  const back = (): void => { putBack(); start(); };

  it('Server unbemerkt zurückgegangen: entries that fit come to light, and nothing else is kept', async () => {
    await write(hermes, ticket(T1));
    backup();
    await write(hermes, comment('comment-01'));
    await write(hermes, comment('comment-02'));
    back();
    const [, , first, second] = sent as [Submission, Submission, Submission, Submission];
    expect((await deliver(sent, as(agents.hermes))).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ open: false, aside: 2 });
    // In parts, as clients send them
    back();
    await deliver([first], as(agents.hermes));
    expect((await deliver([second], as(agents.iris))).body).toMatchObject({ refused: 0 });
    expect(await statusOf()).toMatchObject({ aside: 2 });
  });

  it('Mitglied liefert Müll: nothing of it is kept, and too many histories are refused', async () => {
    await write(hermes, ticket(T1));
    const wrong = [forge.sign(hermes, [ticket(T2, { column: 'nowhere' })]), forge.sign(generateKeyPair(), [ticket(T2)])];
    expect((await deliver(wrong, as(agents.hermes))).body).toMatchObject({ refused: 2 });
    const unknown = { entry: appendEntry({ seq: 50, hash: 'a'.repeat(64) }, (wrong[0] as Submission).entry, hermes), contents: [null] };
    expect((await deliver([unknown], as(agents.hermes))).status).toBe(409);
    expect(await statusOf()).toMatchObject({ aside: 0 });
    // Only so often, because checking costs time
    const many = Array.from({ length: 200 }, (_, index) => ({ ...wrong[0] as Submission, keys: [], entry: appendEntry({ seq: 3, hash: entryHash((wrong[0] as Submission).entry) }, { ...(wrong[0] as Submission).entry, operationId: `operation-${String(index)}` }, hermes) }));
    expect((await deliver([wrong[0] as Submission, ...many], as(agents.iris))).body).toMatchObject({ refused: 201 });
    expect((await deliver([wrong[0] as Submission], as(agents.iris))).status).toBe(409);
    db.close();
    start();
    // Allowed by the rules, but each one is a history of its own
    const fork = forkAt(1);
    const forks = Array.from({ length: 21 }, (_, index) => fork.sign(hermes, [ticket(`ticket-2${String(index).padStart(3, '0')}`)]));
    expect((await deliver(forks, as(agents.hermes))).status).toBe(409);
    expect((await deliver(forks.slice(0, 20), as(agents.hermes))).body).toMatchObject({ refused: 0 });
    expect((await deliver(forks.slice(20), as(agents.hermes))).status).toBe(409);
    expect((await deliver(forks.slice(20), as(agents.iris))).status).toBe(200);
    expect(await statusOf()).toMatchObject({ aside: 21 });
    // One of them can still grow
    fork.accept(forks[0] as Submission);
    expect((await deliver([fork.sign(hermes, [comment('comment-09', 'ticket-2000')])], as(agents.hermes))).status).toBe(200);
  });
});

describe('the closing entry', () => {
  beforeEach(async () => {
    await write(hermes, ticket(T1));
    backup();
  });

  it('Abschluss von einem Agenten signiert: never counts, also where it needs no member list', async () => {
    const { set } = await status();
    await purgeProject();
    expect(() => forge.accept(forge.close(set, undefined, {}, [], hermes))).toThrow(/Only the owner/);
    forge.accept(forge.close(set));
    expect(forge.state.closing?.number).toBe(1);
  });

  it('is only accepted from the owner, for this data and with a higher number', async () => {
    restore();
    await confirm();
    const { set } = await status();
    const refused = async (submission: Submission, pattern: RegExp): Promise<void> => { expect((await send('post', entries(), person, submission)).body.error).toMatch(pattern); };
    const hash = 'a'.repeat(64);
    await refused(forge.close('another-set', members()), /other data/);
    await refused(forge.close(set, members(), { number: 3, dropped: [{ number: 3, hash, common: { seq: 1, hash } }] }), /higher/);
    await refused(forge.close(set, members(), { dropped: [{ number: 0, hash, common: { seq: 9, hash } }] }), /earlier one/);
    await refused(forge.close(set), /new member list/);
    await refused(forge.close(set, members(), {}, [ticket(T2)]), /only adds values/);
    await refused(forge.close(set, members(), { lost: [{ seq: 2, index: 0 }] }), /not exactly/);
    await refused(forge.close(set, members(), { lost: [{ seq: 2, index: 0, file: 'b'.repeat(64) }] }), /does not belong/);
    await refused(forge.close(set, members(), { purges: [(sent[1] as Submission).entry] }), /can only delete/);
    await refused(forge.sign(owner, [{ kind: 'restore.close', bare: true, closing: { number: 1, set, lost: [], dropped: [], purges: [] } }, { kind: 'members.update', members: members() }]), /new epoch/);
    expect(() => forge.accept(forge.sign(owner, [{ kind: 'restore.close', bare: true }, { kind: 'members.update', members: members() }], { epoch: 2 }))).toThrow(/says how/);
    expect((await close(members())).status).toBe(200);
    // Sent again later, as a server with an old backup could
    await refused(forge.close(set, members(), { number: 1 }), /higher/);
  });

  it('reads only what belongs to it', async () => {
    restore();
    await confirm();
    const base = forge.close((await status()).set, members());
    const valid = { number: 1, set: 'x', lost: [], dropped: [], purges: [] };
    for (const closing of [null, { ...valid, set: 1 }, { ...valid, number: 'x' }, { ...valid, lost: 1 }, { ...valid, lost: [1] }, { ...valid, lost: [{ seq: 1, index: 0, file: 'x' }] }, { ...valid, dropped: [{ number: 1, hash: 'a'.repeat(64) }] }]) {
      const [first, ...rest] = base.entry.changes;
      expect((await send('post', entries(), person, { ...base, entry: { ...base.entry, changes: [{ ...first, closing }, ...rest] } })).body.error).toBe('Malformed closing entry');
    }
  });

  it('Agent nicht neu gekoppelt: gets no new content, and his entries are refused', async () => {
    restore();
    await confirm();
    expect((await close([])).status).toBe(200);
    expect(forge.state.epoch).toBe(2);
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    expect((await send('get', entries(), as(agents.hermes))).status).toBe(404);
    expect((await send('post', entries(), as(agents.hermes), forge.sign(hermes, [ticket(T2)]))).status).toBe(404);
    // Other clients refuse it as well
    expect(() => forge.accept(forge.sign(hermes, [ticket(T2)]))).toThrow();
  });

  it('keeps the tickets of agents that are not back yet, but not of those the owner removes later', async () => {
    await write(hermes, ticket(T2, { assignee: agents.hermes.id }));
    backup();
    restore();
    await confirm();
    expect((await close([])).status).toBe(200);
    expect(forge.state.tickets.get(T2)?.assignee).toBe(agents.hermes.id);
    expect((await send('post', entries(), person, forge.sign(owner, [{ kind: 'members.update', members: members() }]))).status).toBe(200);
    forge.accept(forge.sign(owner, [{ kind: 'members.update', members: members() }]));
    expect(forge.state.away.size).toBe(0);
    expect(() => forge.accept(forge.sign(owner, [{ kind: 'members.update', members: [] }], { epoch: 3 }))).toThrow(/unassigned/);
  });
});

describe('different histories', () => {
  it('Backup zwischen Rücksicherung und Abschluss: the closing entry that comes back closes the project again', async () => {
    restoreNow();
    await confirm();
    backup();
    expect((await close(members())).status).toBe(200);
    putBack();
    start();
    expect(await statusOf()).toMatchObject({ open: true, closing: 0 });
    await deliver(sent);
    expect(await statusOf()).toMatchObject({ open: false, closing: 1 });
  });

  it('Zwei Verläufe: the owner chooses one, purges of the other stay in force', async () => {
    await write(hermes, ticket(T1));
    await write(hermes, ticket(T2, { dependsOn: [T1] }));
    backup();
    await write(hermes, { kind: 'ticket.delete', id: T1 });
    const order = await write(owner, purge(T1));
    restore();
    await confirm();
    // Nobody had the longer history, so the owner closed without it
    const known = [...sent];
    const longer = forge;
    forge = forkAt(3);
    expect((await close(members())).status).toBe(200);
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    await write(hermes, comment('comment-01'));
    const chosen = forge.state.head;

    // Then its computer comes back, as a member
    expect((await deliver(known, as(agents.hermes))).body).toMatchObject({ head: chosen });
    expect(await statusOf()).toMatchObject({ aside: 2 });
    const aside = await send('get', `/restore${project('/aside')}`, person);
    expect(aside.body).toMatchObject({ next: null, entries: [{ entry: { seq: 4 } }, { entry: { seq: 5 } }] });
    const choice = `/restore${project('/choice')}`;
    expect((await send('put', choice, person, { hash: 'x' })).status).toBe(409);
    // Large ones come in parts
    db.restores.addAside(known[4]?.entry as never, [{ list: 'x'.repeat(5_000_000) } as never]);
    expect((await send('get', `/restore${project('/aside')}`, person)).body).toMatchObject({ next: 1, entries: [{ entry: { seq: 4 } }] });
    expect((await send('get', `/restore${project('/aside?from=1')}`, person)).body).toMatchObject({ next: null, keys: [], entries: [{ entry: { seq: 5 } }] });
    db.restores.addAside(known[4]?.entry as never, [null]);
    expect((await send('put', choice, person, { hash: longer.state.head.hash })).body).toEqual({ head: longer.state.head });
    expect(await statusOf()).toMatchObject({ open: true, aside: 2, closing: 0 });
    expect((await send('put', choice, person, { hash: chosen.hash })).body).toEqual({ head: chosen });
    expect((await send('put', '/restore/projects/project-unknown/choice', person, { hash: 'x' })).status).toBe(404);

    expect((await close(members(), { purges: [order.entry] })).status).toBe(200);
    expect(forge.state.tickets.has(T1)).toBe(false);
    expect(forge.state.tickets.get(T2)?.dependsOn).toEqual([]);
    // Not even by delivering it once more
    await deliver(known);
    // After going back on purpose, nothing is added again by itself
    await send('put', choice, person, { hash: chosen.hash });
    await deliver([]);
    expect(await statusOf()).toMatchObject({ open: true, closing: 1, head: chosen });
    await send('put', choice, person, { hash: forge.state.head.hash });
    expect(await statusOf()).toMatchObject({ open: true, closing: 2 });
    const all = [...db.e2e.entries(forge.projectId, 0, 20), ...db.restores.aside(forge.projectId).values()];
    const left = all.flatMap(({ entry, contents }) => contents.filter((_, index) => [entry.changes[index]?.objectId, entry.changes[index]?.parentId].includes(T1)));
    expect(left.length).toBeGreaterThan(3);
    expect(left.every((content) => content === null)).toBe(true);
    expect(await statusOf()).toMatchObject({ missing: { contents: [] } });
  });

  it('Gefälschter Löschauftrag: refuses orders that somebody else has signed or that belong elsewhere', async () => {
    await write(hermes, ticket(T1));
    await write(hermes, { kind: 'ticket.delete', id: T1 });
    backup();
    restore();
    await confirm();
    const other = new Forge(owner);
    other.accept(other.creation(members()));
    const foreign = other.sign(owner, [{ kind: 'ticket.purge', id: T1, refers: { seq: 1, hash: 'a'.repeat(64) } }]).entry;
    expect((await close(members(), { purges: [foreign] })).body.error).toMatch(/another project/);
    expect((await close(members(), { purges: [forge.sign(hermes, [purge(T1)]).entry] })).body.error).toMatch(/not signed by the owner/);
  });

  it('Endgültig gelöschtes Projekt: takes only decisions of the owner and never opens again', async () => {
    await write(hermes, ticket(T1));
    backup();
    const order = await purgeProject();
    // Signed member lists stay to check who was allowed to write, wrapped project keys go
    expect(db.restores.currentKeys(forge.projectId)).toEqual([]);
    expect(db.e2e.entries(forge.projectId, 0, 1)[0]?.contents[1]).toHaveProperty('list');
    restore();
    await confirm();
    expect((await deliver(sent)).body).toMatchObject({ head: { seq: order.entry.seq } });
    expect(db.restores.currentKeys(forge.projectId)).toEqual([]);
    expect((await close(members())).status).toBeGreaterThanOrEqual(400);
    const marked = forge.close((await status()).set);
    const again = forge.sign(owner, [{ kind: 'restore.close', bare: true, closing: marked.entry.changes[0]?.closing as never }], { takeover: true });
    expect((await send('post', entries(), person, again)).body.error).toMatch(/nothing but its decision/);
    expect((await close()).status).toBe(200);
    expect(forge.state).toMatchObject({ purged: true, epoch: 1, closing: { number: 1 } });
    for (const kind of ['project.restore', 'project.delete', 'takeover.release', 'takeover.reject']) {
      expect((await send('post', entries(), person, forge.sign(owner, [{ kind }]))).status).toBeGreaterThanOrEqual(400);
    }
    // The transition to new owner keys needs no member list there. Then only the new ones close
    const next = generateKeyPair();
    forge.confirm(next);
    expect(() => forge.accept(forge.ownerChange(members()))).toThrow(/removed for good/);
    expect(() => forge.accept(forge.sign(next, [{ kind: 'owner.change', bare: true, epochs: [1] }]))).toThrow(/Nothing is lost/);
    forge.accept(forge.sign(next, [{ kind: 'owner.change', bare: true }]));
    expect(() => forge.accept(forge.close('set', undefined, {}, [], owner))).toThrow();
    forge.accept(forge.close('set'));
    expect(forge.state).toMatchObject({ purged: true, epoch: 1, closing: { number: 2 } });
  });

  it('Projekt im anderen Verlauf endgültig gelöscht: it is deleted in this one too', async () => {
    await write(hermes, ticket(T1));
    backup();
    const added = await write(hermes, ticket(T2), { ...comment('comment-01'), parentId: T2 });
    const order = await purgeProject();
    restore();
    await confirm();
    forge = forkAt(2);
    expect((await close(members(), { purges: [order.entry] })).status).toBe(200);
    expect(forge.state).toMatchObject({ purged: true, deleted: { seq: 3 } });
    expect(db.restores.currentKeys(forge.projectId)).toEqual([]);
    await deliver([added]);
    expect([...db.restores.aside(forge.projectId).values()].map(({ contents }) => contents)).toEqual([[null, null]]);
  });

  it('Verstecktes Projekt: takes the closing entry and stays hidden, and lost content of a purged ticket needs no decision', async () => {
    const draft: Wish = { kind: 'draft.save', id: 'draft-0001', parentId: T1, texts: { title: 'Page' }, file: { field: 'html', content: Buffer.from('<p>') } };
    await write(hermes, ticket(T1));
    await write(hermes, ticket(T2));
    const added = await write(hermes, draft);
    new Database(file).prepare('UPDATE e2e_contents SET content = NULL WHERE seq = 2').run();
    await write(owner, { kind: 'project.delete' });
    backup();
    restore();
    await confirm();
    const other = forkAt(4);
    other.accept(other.sign(hermes, [{ kind: 'ticket.delete', id: T1 }]));
    const { seq, hash } = other.state.tickets.get(T1)?.deleted as { seq: number; hash: string };
    const order = other.sign(owner, [{ kind: 'ticket.purge', id: T1, refers: { seq, hash } }]);
    forge = forkAt(1);
    for (const { entry, contents } of sent.slice(1)) forge.accept({ entry, contents: entry.seq === 2 ? [null] : contents });
    expect(forge.state.missing.size).toBe(1);
    expect((await close(members(), { purges: [order.entry] })).status).toBe(200);
    expect(forge.state).toMatchObject({ deleted: { seq: 5 }, purged: false });
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(db.e2e.file(forge.projectId, added.files[0]?.nonce ?? '')).toBeUndefined();
  });
});

describe('takeovers', () => {
  let source: string;

  beforeEach(async () => {
    source = service.createProject('Readable').id;
    forge = new Forge(owner);
    const creation = forge.creation(members());
    const begin = forge.sign(owner, [
      { kind: 'project.create', texts: { name: 'Project', 'column:todo': 'todo', 'column:done': 'done' }, values: { columns: ['todo', 'done'] } }, { kind: 'members.update', members: members() }, { kind: 'takeover.start', parentId: source, bare: true },
    ], { takeover: true });
    expect(creation.entry.seq).toBe(1);
    expect((await send('post', '/projects', person, begin)).status).toBe(200);
    forge.accept(begin);
    sent = [begin];
  });
  const decide = async (kind: string): Promise<Submission> => {
    const submission = forge.sign(owner, [{ kind }], { takeover: true });
    expect((await send('post', entries(), person, submission)).body).toMatchObject({ seq: submission.entry.seq });
    forge.accept(submission);
    sent.push(submission);
    return submission;
  };
  const isLocked = (): boolean => { try { service.updateProject(source, { name: 'Changed' }); return false; } catch { return true; } };

  it('Backup mitten in der Übernahme: takes the closing entry, but can only be rejected', async () => {
    backup();
    restore();
    await confirm();
    expect((await close(members())).body).toMatchObject({ seq: 2 });
    expect(forge.state.takeover).toMatchObject({ status: 'running', interrupted: true });
    const more = forge.sign(owner, [ticket(T1)], { takeover: true });
    expect((await send('post', entries(), person, more)).body.error).toMatch(/only be rejected/);
    expect((await send('post', entries(), person, forge.sign(owner, [{ kind: 'takeover.release' }], { takeover: true }))).status).toBe(409);
    expect(isLocked()).toBe(true);
    await decide('takeover.reject');
    expect(isLocked()).toBe(false);
  });

  it('Freigabe nach dem Backup: comes back with the entries, and the old project stays locked', async () => {
    backup();
    await decide('takeover.release');
    restore();
    await confirm();
    expect((await deliver(sent)).body).toMatchObject({ head: forge.state.head });
    expect((await close(members())).status).toBe(200);
    expect(forge.state.takeover).toEqual({ source, status: 'released' });
    expect(isLocked()).toBe(true);
  });

  it('Verwerfen nach dem Backup: stays rejected, and the chosen history decides about the old project', async () => {
    backup();
    await decide('takeover.reject');
    const rejected = forge.state.head;
    restore();
    await confirm();
    expect(isLocked()).toBe(true);
    await deliver(sent);
    expect(isLocked()).toBe(false);
    // Another computer knows a release instead
    forge = forkAt(1);
    const release = forge.sign(owner, [{ kind: 'takeover.release' }], { takeover: true });
    forge.accept(release);
    expect((await deliver([release])).body).toMatchObject({ head: rejected });
    await send('put', `/restore${project('/choice')}`, person, { hash: forge.state.head.hash });
    expect(isLocked()).toBe(true);
    expect((await close(members())).status).toBe(200);
    expect(forge.state.takeover?.status).toBe('released');
  });

  it('Zweite Übernahme freigegeben: the old project stays protected and points to it, whatever becomes of the first', async () => {
    const first = forge;
    const [begun] = sent as [Submission];
    await decide('takeover.reject');
    const [known, rejected] = [sent, forge.state.head];
    const again = new Forge(owner);
    const second = again.sign(owner, [
      { kind: 'project.create', texts: { name: 'Again', 'column:todo': 'todo', 'column:done': 'done' }, values: { columns: ['todo', 'done'] } }, { kind: 'members.update', members: members() }, { kind: 'takeover.start', parentId: source, bare: true },
    ], { takeover: true });
    expect((await send('post', '/projects', person, second)).status).toBe(200);
    again.accept(second);
    expect(service.getProject(source)).toMatchObject({ takenOver: { projectId: again.projectId, status: 'running' } });
    forge = again;
    await decide('takeover.release');
    const target = { projectId: again.projectId, status: 'released' };
    expect(service.getProject(source)).toMatchObject({ takenOver: target });

    // The first one was still running in the backup, or another history had released it
    backup();
    restore();
    await confirm();
    forge = first;
    sent = [begun];
    forge = forkAt(1);
    const release = forge.sign(owner, [{ kind: 'takeover.release' }], { takeover: true });
    await deliver([release]);
    const choose = async (hash: string): Promise<void> => { expect((await send('put', `/restore${project('/choice')}`, person, { hash })).status).toBe(200); };
    await choose(entryHash(begun.entry));
    expect(service.getProject(source)).toMatchObject({ takenOver: target });
    await deliver(known);
    await choose(rejected.hash);
    expect(service.getProject(source)).toMatchObject({ takenOver: target });
    expect(isLocked()).toBe(true);
  });

  const directory = (version: number, decided?: object, by = owner): object => {
    const value = { v: 1, owner: keyId(by.publicKeys), version, projects: {}, ...(decided === undefined ? {} : { decided }) };
    return { directory: value, signature: sign('project-directory', value as never, by.secretKeys) };
  };
  const put = async (body: object): Promise<number> => (await send('put', '/directory', person, body)).status;

  it('Erste Mitgliederliste eines Übernahmeziels fehlt: only the signed directory lifts the protection, for good', async () => {
    const [begin] = sent as [Submission];
    const target = forge.projectId;
    const raw = new Database(file);
    raw.prepare('UPDATE e2e_contents SET content = NULL WHERE seq = 1 AND change_index = 1 AND project_id = ?').run(target);
    raw.close();
    backup();
    restore();
    await confirm();
    expect(isLocked()).toBe(true);
    const givenUp = { as: 'givenUp', of: source };
    for (const wrong of [{}, null, { x: givenUp }, { [target]: null }, { [target]: { as: 'givenUp', of: null } }, { [target]: { as: 'uncheckable', of: source } }, { [target]: { as: 'else', of: source } }]) expect(await put(directory(1, wrong as object))).toBe(400);
    expect(await put(directory(1, { [target]: givenUp }, hermes))).toBe(400);
    expect(await put(directory(1, { [target]: { as: 'uncheckable', of: null } }))).toBe(200);
    expect(isLocked()).toBe(true);
    expect(await put(directory(2, { [target]: givenUp }))).toBe(200);
    expect(isLocked()).toBe(false);
    expect(await put(directory(3))).toBe(400);
    expect(await put(directory(3, { [target]: { as: 'uncheckable', of: null } }))).toBe(400);
    expect(await put(directory(3, { [target]: givenUp }))).toBe(200);
    // A copy that does not have it either changes nothing. A complete one turns up after all
    expect((await deliver([{ entry: begin.entry, contents: begin.contents.map((content, index) => (index === 1 ? null : content)) }])).body).toMatchObject({ head: { seq: 0 } });
    expect((await deliver([begin])).body).toMatchObject({ head: { seq: 1 } });
    expect(isLocked()).toBe(false);
  });

  it('Zwei freigegebene Ziele: the old project names both until the owner has chosen one', async () => {
    const first = forge;
    backup();
    await decide('takeover.release');
    const known = sent;
    // Restored from before the first takeover
    db.close();
    const raw = new Database(path.join(dir, 'backup.db'));
    for (const table of ['e2e_contents', 'e2e_entries', 'e2e_wrapped_keys', 'e2e_projects']) raw.prepare(`DELETE FROM ${table} WHERE ${table === 'e2e_projects' ? 'id' : 'project_id'} = ?`).run(first.projectId);
    raw.close();
    db = new AgentboardDB(file);
    restore();
    await confirm();
    forge = new Forge(owner);
    const again = forge.sign(owner, [
      { kind: 'project.create', texts: { name: 'Again', 'column:todo': 'todo', 'column:done': 'done' }, values: { columns: ['todo', 'done'] } }, { kind: 'members.update', members: members() }, { kind: 'takeover.start', parentId: source, bare: true },
    ], { takeover: true });
    expect((await send('post', '/projects', person, again)).status).toBe(200);
    forge.accept(again);
    sent = [again];
    await decide('takeover.release');
    const second = forge.projectId;
    expect(await put(directory(1, { [source]: { as: 'target', of: second } }))).toBe(409);

    forge = first;
    expect((await deliver(known)).body).toMatchObject({ head: { seq: 2 } });
    const both = service.getProject(source).takenOver;
    expect([...both?.candidates ?? []].sort()).toEqual([first.projectId, second].sort());
    expect(() => service.createTicket(source, 'x')).toThrow(/several/);
    expect(() => service.deleteTakenOverProject(source, { project_id: second })).toThrow(/Choose/);
    expect(await put(directory(1, { [source]: { as: 'target', of: second } }))).toBe(200);
    expect(service.getProject(source).takenOver).toEqual({ projectId: second, status: 'released' });
    expect(await put(directory(2))).toBe(400);
    expect(isLocked()).toBe(true);
  });

  it('Freigegebene Übernahme: cannot be given up', async () => {
    await decide('takeover.release');
    expect(await put(directory(1, { [forge.projectId]: { as: 'givenUp', of: source } }))).toBe(409);
  });

  it('Neues Projekt endgültig gelöscht: the old one can still be deleted, by an entry of its own', async () => {
    await decide('takeover.release');
    await purgeProject();
    const submission = forge.sign(owner, [{ kind: 'takeover.delete-source', parentId: source, bare: true }], { takeover: true });
    const answer = await request(app).delete(`/api/e2e/takeovers/${source}`).set(person).send({ project_id: forge.projectId, submission });
    expect(answer.body).toMatchObject({ head: { seq: submission.entry.seq } });
    expect(service.getAllProjects()).toEqual([]);
  });

  it('Beide Verläufe ausgeschlossen, Übernahme lief am gemeinsamen Eintrag: the closing entry that names both rejects it', async () => {
    restoreNow();
    await confirm();
    const common = forge.state.head;
    const dropped = ['a', 'b'].map((digit, index) => ({ number: index + 1, hash: digit.repeat(64), common }));
    expect((await close(members(), { number: 2, dropped })).status).toBe(400);
    expect((await close(members(), { number: 3, dropped })).status).toBe(200);
    expect(forge.state).toMatchObject({ closing: { number: 3 }, takeover: { status: 'rejected' } });
    expect(forge.state.deleted).not.toBeNull();
    expect(isLocked()).toBe(false);
  });

  it('Neues Projekt im anderen Verlauf gelöscht: the closing entry also rejects the running takeover', async () => {
    backup();
    await decide('takeover.reject');
    const { seq, hash } = forge.state.deleted as { seq: number; hash: string };
    const order = await write(owner, { kind: 'project.purge', refers: { seq, hash } });
    restore();
    await confirm();
    forge = forkAt(1);
    expect((await close(members(), { purges: [order.entry] })).status).toBe(200);
    expect(forge.state).toMatchObject({ purged: true, takeover: { status: 'rejected' } });
    expect(isLocked()).toBe(false);
  });
});

describe('lost content', () => {
  const lose = (seq: number): void => { new Database(file).prepare('UPDATE e2e_contents SET content = NULL WHERE seq = ? AND project_id = ?').run(seq, forge.projectId); };

  it('Inhalt fehlt überall: is accepted by the owner with an exact list, and taken back when it turns up', async () => {
    await write(hermes, ticket(T1));
    const added = await write(hermes, comment('comment-01'));
    await write(owner, { kind: 'project.update', texts: { name: 'New name' } });
    lose(3);
    lose(4);
    backup();
    restore();
    await confirm();
    expect(await statusOf()).toMatchObject({ missing: { contents: [{ seq: 3, kind: 'comment.create', ticketId: T1, fields: ['body'], needed: [] }, { seq: 4, ticketId: null, fields: ['name'] }] } });
    forge = forkAt(2);
    for (const { entry } of sent.slice(2)) forge.accept({ entry, contents: [null] });
    expect((await close(members())).body.error).toMatch(/not exactly/);
    expect((await close(members(), { lost: [{ seq: 3, index: 0 }, { seq: 4, index: 0 }] })).status).toBe(200);
    expect(forge.state).toMatchObject({ incomplete: false, sealed: { name: { ct: '', version: 2 } } });
    expect(forge.state.tickets.get(T1)).toMatchObject({ incomplete: false, comments: [{ body: { ct: '' } }] });
    expect(isLost(forge.state.sealed['name'] as never)).toBe(true);

    expect((await deliver([added])).body).toMatchObject({ head: forge.state.head });
    expect(service.e2e.stateOf(forge.projectId)?.tickets.get(T1)?.comments[0]?.body?.ct).not.toBe('');
  });

  it('Spalte und Zuweisung fehlen: need a new value in the same entry', async () => {
    await write(hermes, ticket(T1));
    await write(hermes, { kind: 'ticket.update', id: T1, values: { column: 'doing', assignee: agents.hermes.id } });
    lose(3);
    backup();
    restore();
    await confirm();
    forge = forkAt(2);
    forge.accept({ entry: (sent[2] as Submission).entry, contents: [null] });
    const lost = [{ seq: 3, index: 0 }];
    const replacing = (column: string): Wish[] => [{ kind: 'ticket.update', id: T1, values: { column, assignee: null } }];
    expect((await send('post', entries(), person, forge.close((await status()).set, members(), { lost }))).body.error).toMatch(/needs a new one: column, assignee/);
    expect((await send('post', entries(), person, forge.close((await status()).set, members(), { lost }, replacing('nowhere')))).status).toBe(400);
    expect((await close(members(), { lost }, replacing('done'))).status).toBe(200);
    expect(forge.state.tickets.get(T1)).toMatchObject({ column: 'done', incomplete: false });
  });

  it('Inhalt eines gelöschten Tickets fehlt: needs no new value', async () => {
    await write(hermes, ticket(T1));
    await write(hermes, { kind: 'ticket.delete', id: T1 });
    lose(2);
    backup();
    restore();
    await confirm();
    forge = forkAt(1);
    for (const { entry, contents } of sent.slice(1)) forge.accept({ entry, contents: entry.seq === 2 ? [null] : contents });
    expect((await close(members(), { lost: [{ seq: 2, index: 0 }] })).status).toBe(200);
  });

  it('Projektschlüssel einer Epoche fehlt: the owner gives exactly this epoch up, and later keys leave it out', async () => {
    await write(owner, { kind: 'members.update', members: members() });
    backup();
    restore();
    await confirm();
    new Database(file).prepare('DELETE FROM e2e_wrapped_keys WHERE epoch = 1').run();
    expect((await statusOf()).missing.epochs).toEqual([1]);
    expect((await close(members())).body.error).toMatch(/not exactly/);
    expect((await close(members(), { epochs: [1, 2] })).status).toBe(400);
    expect((await close(members(), { epochs: [1] })).status).toBe(200);
    expect([...forge.state.lostEpochs]).toEqual([1]);
    expect((await statusOf()).missing.epochs).toEqual([]);
    expect(() => parseEntry({ ...(sent.at(-1) as Submission).entry, changes: [{ kind: 'restore.close', objectId: forge.projectId, closing: { number: 1, set: 'x', lost: [], dropped: [], purges: [], epochs: [] } }] })).toThrow(/Malformed/);
  });

  it('Mitgliederliste fehlt: the history that can be checked ends before it', async () => {
    await write(hermes, ticket(T1));
    backup();
    const list = await write(owner, { kind: 'members.update', members: members() });
    const later = await write(hermes, comment('comment-01'));
    restore();
    await confirm();
    expect((await deliver([{ ...list, keys: [], contents: [null] }, later])).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ aside: 2 });
    // One copy has it after all
    expect((await deliver([list])).body).toMatchObject({ head: { seq: 4 } });
  });

  it('Erste Mitgliederliste fehlt, ein Agent hat sie: brings the list and a long history together', async () => {
    const loseList = (): void => {
      db.close();
      const raw = new Database(file);
      raw.prepare('UPDATE e2e_contents SET content = NULL WHERE seq = 1 AND change_index = 1').run();
      raw.close();
      start();
    };
    await write(hermes, ticket(T1));
    loseList();
    // Without a restore, nothing can be checked and nothing is kept
    const other = forkAt(1).sign(hermes, [ticket(T2)]);
    expect((await deliver([other], as(agents.hermes))).status).toBe(409);
    backup();
    for (let index = 0; index < 30; index++) sent.push(forge.do(hermes, comment(`comment-1${String(index).padStart(2, '0')}`)));
    restore();
    await confirm();
    expect(await statusOf()).toMatchObject({ head: null });
    await send('put', `/restore/checks/${agents.iris.id}`, person, { projects: [forge.projectId] });
    const helper = as(service.reactivateAgent(agents.iris.id));
    expect((await deliver(sent.slice(2, 3), helper)).body).toMatchObject({ head: { seq: 0 }, refused: 0 });
    const answer = await deliver(sent, helper);
    expect(answer.body).toMatchObject({ refused: 0 });
    expect(await statusOf()).toMatchObject({ aside: 0, head: { seq: 32 } });
  });

  it('Erste Mitgliederliste fehlt: nothing can be checked, so the project stays locked', async () => {
    await write(hermes, ticket(T1));
    db.close();
    const raw = new Database(file);
    raw.prepare('UPDATE e2e_contents SET content = NULL WHERE seq = 1 AND change_index = 1').run();
    raw.close();
    start();
    backup();
    restore();
    await confirm();
    expect(await statusOf()).toMatchObject({ open: true, head: null });
    expect((await close(members())).status).toBe(409);
    expect((await deliver([])).body).toMatchObject({ head: { seq: 0 } });
    // The owner gets everything that is there, to look through it. The keys of others are not included
    const { entries: all, keys } = (await send('get', `/restore${project('/aside')}`, person)).body as { entries: { entry: { seq: number } }[]; keys: { recipient: string }[] };
    expect(all.map(({ entry }) => entry.seq)).toEqual([1, 2]);
    expect(keys.map(({ recipient }) => recipient)).toEqual([keyId(owner.publicKeys)]);
    expect((await send('get', `/restore${project('/aside')}`, as(agents.hermes))).status).toBe(403);
  });
});

describe('an agent whose own computer was restored', () => {
  it('Agenten-Rechner zurückgesichert: the owner lifts the block with a signature after comparing', async () => {
    db.devices.approve(agents.hermes.id, JSON.stringify(hermes.publicKeys));
    const { id, apiKey } = agents.hermes;
    const unblock = async (signature: unknown): Promise<request.Response> => send('post', `/agents/${id}/unblock`, person, { signature });
    expect((await unblock({})).status).toBe(409);
    db.devices.block(id);
    const [{ blocked }] = (await send('get', '/agents', person)).body;
    expect(blocked.keys).toEqual(hermes.publicKeys);
    const approval = { agentId: id, agent: keyId(hermes.publicKeys), blockedAt: blocked.blockedAt };
    const restart = async (time = Date.now(), keys = hermes): Promise<request.Response> =>
      send('post', `/agents/${id}/access`, {}, { apiKey, time, signature: sign('access-restart', { agentId: id, apiKey, time }, keys.secretKeys) });
    expect((await restart()).status).toBe(403);
    expect((await unblock(sign('agent-unblock', approval, hermes.secretKeys))).status).toBe(403);
    expect((await unblock(sign('agent-unblock', approval, owner.secretKeys))).status).toBe(200);
    expect((await restart(Date.now() - 600_000)).status).toBe(400);
    expect((await restart(Date.now(), iris)).status).toBe(403);
    expect((await restart()).body).toMatchObject({ access: expect.any(String) });
    expect((await send('post', '/agents/nobody/access', {}, { apiKey, time: Date.now() })).status).toBe(403);
    expect(() => service.devices.restart(id, undefined)).toThrow(/Malformed/);
    db.devices.block(id);
    expect(() => { service.devices.unblock(id, undefined, owner.publicKeys); }).toThrow(/not signed/);
  });
});
