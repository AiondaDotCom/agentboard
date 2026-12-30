import Database from 'better-sqlite3';
import express from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anyBody } from '../../../src/api/middleware/json-bodies.js';
import { createBatchRoutes } from '../../../src/api/routes/batch.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { entryHash, signEntry, type Admin, type ChainHead } from '../../../src/e2e/entry.js';
import { generateKeyPair, keyId, sign, type KeyPair, sign as signValue } from '../../../src/e2e/keys.js';
import { signOwnerChange, signOwnerLine } from '../../../src/e2e/owner-change.js';
import { runKeysCommand } from '../../../src/keys.js';
import { BoardService } from '../../../src/services/board.service.js';
import type { RestoreStatus } from '../../../src/services/restore.js';
import type { Agent } from '../../../src/types.js';
import { v7 } from 'uuid';
import { exampleVault } from './example-vault.js';
import { callServer, idsOf, SealedForge, type Member, type StoredEntry, type Submission, type Wish } from './sealed-forge.js';

type Answer = Awaited<ReturnType<typeof callServer>>;
type Delivered = StoredEntry & Partial<Submission>;

const ADMIN_KEY = 'a'.repeat(40);
const owner = generateKeyPair();
const [hermes, iris] = [generateKeyPair(), generateKeyPair()];

let dir: string;
let file: string;
let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let person: Record<string, string>;
let agents: { hermes: Agent; iris: Agent };
let forge: SealedForge;

const start = (): void => {
  db = new AgentboardDB(file);
  service = new BoardService(db);
  app = express();
  app.use(anyBody({ limit: 72 * 1024 * 1024 }));
  app.use('/api/e2e', createE2eRoutes(service));
  app.use('/api/batch', createBatchRoutes(service));
};
const send = async (method: 'get' | 'post' | 'put' | 'delete', route: string, headers: object, body?: object): Promise<Answer> => callServer(app, method, route, headers, body);
const as = (agent: Agent): object => ({ 'X-Api-Key': agent.apiKey });
const members = (): Member[] => [
  { agentId: agents.hermes.id, name: 'Hermes', keys: hermes.publicKeys }, { agentId: agents.iris.id, name: 'Iris', keys: iris.publicKeys },
];
const project = (more = ''): string => `/projects/${forge.projectId}${more}`;
const entries = (): string => project('/entries');
const headersOf = (author: KeyPair): object => (author === hermes ? as(agents.hermes) : author === iris ? as(agents.iris) : person);
/** Sends and keeps, as a client does. */
const post = async (submission: Submission, headers: object = person): Promise<Answer> => {
  const answer = await send('post', entries(), headers, submission);
  if (answer.status === 200) forge.accept(submission);
  return answer;
};
const must = async (submission: Submission, headers: object = person): Promise<Submission> => {
  expect((await post(submission, headers)).body).toMatchObject({ seq: submission.entry.seq });
  return submission;
};
const write = async (author: KeyPair, wish: Wish = {}): Promise<Submission> => must(forge.sign(author, wish), headersOf(author));
const purgeProject = async (): Promise<Submission> => {
  await write(owner, { admin: { project: { step: 'delete' } } });
  return must(forge.purge());
};
/** Signed, but with whatever comes before. */
const after = (head: ChainHead, { entry: { projectId, epoch, time, blocks, admin } }: StoredEntry, author = hermes): StoredEntry => ({
  entry: signEntry(head, { projectId, epoch, time, operationId: randomUUID(), blocks, ...(admin === undefined ? {} : { admin }) }, author), blocks: blocks.map(() => null),
});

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
const status = async (): Promise<RestoreStatus> => (await send('get', '/restore', person)).body as RestoreStatus;
const statusOf = async (id = forge.projectId): Promise<RestoreStatus['projects'][number]> => (await status()).projects.find((each) => each.id === id) as RestoreStatus['projects'][number];
const confirm = async (): Promise<void> => { expect((await send('put', '/owner', person, { keys: owner.publicKeys })).status).toBe(200); };
/** What the restored server asks for first. */
const restoreNow = async (): Promise<void> => { backup(); restore(); await confirm(); };
const deliver = async (given: readonly Delivered[], headers: object = person, more: object = {}): Promise<Answer> => send('post', `/restore${entries()}`, headers, {
  entries: given.map(({ entry, blocks }) => ({ entry, blocks })), keys: given.flatMap(({ keys = [] }) => keys), ...more,
});
const close = async (options?: Parameters<SealedForge['closing']>[1]): Promise<Answer> => post(forge.closing((await status()).set, options));
/** After looking at the project. */
const choose = async (hash: string): Promise<Answer> => {
  const { set, projects } = await status();
  return send('put', `/restore${project('/choice')}`, person, { hash, set, head: projects.find(({ id }) => id === forge.projectId)?.head?.hash ?? '' });
};
/** The same project at an earlier point, to write another history. */
const forkAt = (seq: number): SealedForge => {
  const fork = new SealedForge(owner, forge.projectId);
  fork.keys = new Map(forge.keys);
  for (const submission of forge.sent.slice(0, seq)) fork.accept(submission);
  return fork;
};
const sql = (text: string, ...values: unknown[]): void => { const other = new Database(file); other.prepare(text).run(...values); other.close(); };
const lose = (...ids: (string | undefined)[]): void => { for (const id of ids) sql('UPDATE sealed_blocks SET data = NULL WHERE id = ?', id); };
/** Of an entry that counts, as the server has them. */
const blocksAt = (seq: number): (Buffer | null)[] => (db.e2e.entries(forge.projectId, seq - 1)[0] as StoredEntry).blocks as (Buffer | null)[];
const NO_GAPS = { blocks: [], epochs: [] };

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-restore-'));
  file = path.join(dir, 'board.db');
  start();
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  person = { 'X-Admin-Key': ADMIN_KEY };
  agents = { hermes: service.createAgent('Hermes'), iris: service.createAgent('Iris') };
  await confirm();
  forge = new SealedForge(owner);
  const creation = forge.creation(members());
  expect((await send('post', '/projects', person, creation)).status).toBe(200);
  forge.accept(creation);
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
    await write(hermes);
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
    const list: Member[] = [...members(), { agentId: late.id, name: 'Late', keys: keys.publicKeys }, { agentId: 'office-computer', name: 'Office', keys: generateKeyPair().publicKeys, computer: true }];
    // The newest name counts
    await must(forge.membership(list.map((each) => (each.agentId === late.id ? { ...each, name: 'Early' } : each))));
    await must(forge.membership(list));
    await must(forge.membership([...list, { agentId: 'agent-later', name: 'Later', keys: generateKeyPair().publicKeys }]));
    restore();
    await confirm();
    let count = 0;
    const pair = async (agentId: unknown, headers = person): Promise<Answer> => send('post', '/pairings', headers, { pairingId: `${'p'.repeat(40)}${String(count++)}`, agentId });
    expect((await pair(late.id)).status).toBe(404);
    // Another key than the one of the owner signs nothing here
    const names = [{ agentId: 'agent-of-thief', name: 'Thief', keys: keys.publicKeys }];
    db.restores.addAside(new SealedForge(generateKeyPair(), forge.projectId).creation(names).entry, []);
    db.restores.addAside(forge.membership([...list, ...names], hermes).entry, []);
    await deliver(forge.sent);
    for (const wrong of ['agent-of-thief', 'office-computer', 5]) expect((await pair(wrong)).status).toBe(404);
    expect((await pair(late.id, as(late) as never)).status).toBe(403);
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
    expect((await post(forge.ownerChange(members()))).status).toBe(200);
    expect((await close()).status).toBe(200);
    // Whoever stole the old key cannot close anything any more
    const { entry: { admin, epoch }, keys: wrapped } = forge.closing((await status()).set);
    expect((await post(forge.sign(owner, { admin: admin as Admin, epoch, keys: wrapped, count: 2 }))).status).toBe(400);
  });

  it('Löschauftrag des früheren Eigentümerschlüssels: deletes nothing until the owner has confirmed the project', async () => {
    const added = await write(hermes);
    await must(forge.removal(idsOf(added).slice(1)));
    backup();
    const next = generateKeyPair();
    restore();
    expect((await send('put', '/owner', person, { keys: next.publicKeys, line: signOwnerLine(next, [owner.publicKeys]), approval: signOwnerChange(owner, next.publicKeys, [owner.publicKeys]) })).status).toBe(200);
    expect(await statusOf()).toMatchObject({ disputed: true });
    await deliver([added]);
    expect(blocksAt(2)).toEqual(added.blocks);
    forge.confirm(next);
    // Confirmed on another computer, which delivers it
    const change = forge.ownerChange(members());
    expect((await deliver([change])).body).toMatchObject({ head: { seq: change.entry.seq } });
    expect(await statusOf()).toMatchObject({ disputed: false });
    expect(blocksAt(2)).toEqual([added.blocks[0], null]);
  });
});

it('Projektschlüssel fehlt nach einem Wechsel der Eigentümerschlüssel: the change names exactly the lost ones', async () => {
  backup();
  const next = generateKeyPair();
  forge.confirm(next);
  restore();
  await send('put', '/owner', person, { keys: next.publicKeys, line: signOwnerLine(next, [owner.publicKeys]), approval: signOwnerChange(owner, next.publicKeys, [owner.publicKeys]) });
  const remove = forge.sent.flatMap(idsOf);
  expect((await post(forge.ownerChange(members(), { lost: [1], remove }))).body.error).toMatch(/not exactly/);
  sql('DELETE FROM sealed_keys WHERE epoch = 1');
  expect((await statusOf()).missing.epochs).toEqual([1]);
  // Nobody can read these any more, so nothing of them stays
  expect((await post(forge.ownerChange(members(), { lost: [1] }))).body.error).toMatch(/not exactly/);
  expect((await post(forge.ownerChange(members(), { lost: [1], remove }))).status).toBe(200);
  expect(blocksAt(1)).toEqual([null, null]);
  expect((await statusOf()).missing).toEqual(NO_GAPS);
  expect((await close()).status).toBe(200);
});

it('Projektschlüssel fehlt nach einem Wechsel der Eigentümerschlüssel, der Eigentümer hat ihn noch: the change brings it back', async () => {
  backup();
  const next = generateKeyPair();
  forge.confirm(next);
  restore();
  await send('put', '/owner', person, { keys: next.publicKeys, line: signOwnerLine(next, [owner.publicKeys]), approval: signOwnerChange(owner, next.publicKeys, [owner.publicKeys]) });
  sql('DELETE FROM sealed_keys WHERE epoch = 1');
  const before = blocksAt(1);
  expect((await post(forge.ownerChange(members()))).status).toBe(200);
  expect((await statusOf()).missing).toEqual(NO_GAPS);
  expect(blocksAt(1)).toEqual(before);
});

describe('check access', () => {
  let checker: Agent;

  beforeEach(async () => {
    await write(hermes);
    backup();
    await write(hermes);
    restore();
    await confirm();
    checker = service.reactivateAgent(agents.hermes.id);
  });

  it('Prüfzugang: may compare and deliver, but neither read content nor write', async () => {
    const chain = `/restore${project('/chain')}`;
    for (const route of [`${chain}?after=0`, entries()]) expect((await send('get', route, as(checker))).status).toBe(404);
    expect((await deliver(forge.sent, as(checker))).status).toBe(404);
    const hash = entryHash((forge.sent[0] as Submission).entry);
    await send('put', '/restore/claims', as(checker), { projects: [{ id: forge.projectId, seq: 3, hash, note: 'x' }] });
    await send('put', '/restore/claims', person, { projects: [] });
    expect((await status()).claims).toEqual([{ agentId: checker.id, id: forge.projectId, seq: 3, hash }]);
    expect((await send('put', `/restore/checks/${checker.id}`, as(checker), { projects: [forge.projectId] })).status).toBe(403);
    expect((await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] })).status).toBe(200);
    expect((await send('get', '/restore', as(checker))).body).toEqual({ set: (await status()).set, checks: [{ id: forge.projectId, open: true }] });
    expect((await statusOf()).checkers).toEqual([checker.id]);

    const read = await send('get', chain, as(checker));
    // Neither blocks nor project keys
    expect(read.body).toEqual({ entries: forge.sent.slice(0, 2).map(({ entry }) => entry), head: { seq: 2, hash: forge.sent[2]?.entry.prev }, open: true });
    for (const route of [entries(), `/restore${project('/aside')}`]) expect((await send('get', route, as(checker))).status).toBeGreaterThanOrEqual(401);
    expect((await send('post', entries(), as(checker), forge.sign(hermes))).body).toMatchObject({ code: 'restore_open' });
    expect((await send('put', `/restore${project('/choice')}`, as(checker), {})).status).toBe(403);
    expect((await deliver(forge.sent, as(checker))).body).toMatchObject({ head: { seq: 3 } });
    expect((await send('get', '/projects', as(checker))).body).toEqual([]);

    // Removed: nothing is left of it
    service.deactivateAgent(checker.id);
    expect(db.restores.checks()).toEqual([]);
  });

  it('Agent nach dem Abschluss entfernt: its check access ends with the member list that leaves it out', async () => {
    const chain = `/restore${project('/chain')}?after=0`;
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    await send('put', `/restore/checks/${agents.iris.id}`, person, { projects: [forge.projectId, 'project-other'] });
    await deliver(forge.sent);
    expect((await close({ members: members().slice(0, 1) })).status).toBe(200);
    // Needed to follow the closing entry, also by whoever is not back yet
    expect(db.restores.checks()).toHaveLength(3);
    expect((await send('get', chain, as(checker))).status).toBe(200);
    expect((await post(forge.membership([]))).status).toBe(200);
    expect((await send('get', chain, as(checker))).status).toBe(404);
    expect((await deliver(forge.sent, as(checker))).status).toBe(404);
    expect(db.restores.checks()).toEqual([{ agentId: agents.iris.id, projectId: 'project-other' }]);
  });

  it('Agent liefert Müll: what breaks the rules is not kept, and the rest is limited', async () => {
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    const wrong = Array.from({ length: 30 }, () => forge.sign(hermes, { admin: { rules: 2 } }));
    const child = after({ seq: 4, hash: entryHash((wrong[0] as Submission).entry) }, forge.sign(hermes));
    expect((await deliver([...forge.sent, ...wrong, child], as(checker))).body).toMatchObject({ head: { seq: 3 }, refused: 31 });
    expect(await statusOf()).toMatchObject({ aside: 0, open: true });
    // Nobody can check these: what came before is unknown
    const lost = Array.from({ length: 21 }, (_, index) => after({ seq: 50 + index, hash: 'a'.repeat(64) }, forge.sign(hermes)));
    expect((await deliver(lost, as(checker))).status).toBe(409);
    expect((await deliver(lost.slice(0, 20), as(checker))).status).toBe(200);
    expect((await deliver(lost.slice(0, 20), as(checker))).status).toBe(200);
    expect((await deliver(lost.slice(20), as(checker))).body.error).toMatch(/too much/i);
    expect(await statusOf()).toMatchObject({ aside: 20 });
    // The owner is not held up by it
    expect((await deliver(lost)).status).toBe(200);
    expect((await close()).status).toBe(200);
  });

  it('checks what it is asked for', async () => {
    for (const projects of [undefined, [1], ['../x'], Array.from({ length: 1001 }, () => forge.projectId)]) {
      expect((await send('put', `/restore/checks/${checker.id}`, person, { projects })).status).toBe(400);
      expect((await send('put', '/restore/claims', as(checker), { projects })).status).toBe(400);
    }
    expect((await send('put', '/restore/checks/nobody', person, { projects: [] })).status).toBe(404);
    expect((await send('get', `/restore${project('/chain?after=x')}`, person)).status).toBe(400);
    expect((await send('get', '/restore/projects/project-unknown/chain', person)).body).toMatchObject({ entries: [], head: { seq: 0 } });
    expect((await send('get', `/restore${project('/aside?from=x')}`, person)).status).toBe(400);
    expect((await deliver([], person, { entries: 1 })).status).toBe(400);
  });
});

describe('missing entries', () => {
  it('Client liefert fehlende Einträge: they come back unchanged and without a limit of time', async () => {
    await write(hermes);
    backup();
    await write(hermes);
    await write(iris);
    restore();
    await confirm();
    expect((await send('post', entries(), person, forge.sign(owner))).body).toMatchObject({ code: 'restore_open' });
    // Out of order and in parts
    expect((await deliver(forge.sent.slice(3))).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ aside: 1, head: { seq: 2 } });
    expect((await deliver(forge.sent.slice(2, 3))).body).toMatchObject({ head: forge.state.head });
    expect((await deliver(forge.sent)).body).toMatchObject({ head: forge.state.head, wanted: [] });
    expect(await statusOf()).toMatchObject({ aside: 0, open: true, missing: NO_GAPS });
    expect(db.e2e.entries(forge.projectId, 0)).toEqual(forge.stored());

    expect((await close()).status).toBe(200);
    expect(await statusOf()).toMatchObject({ open: false, closing: 1 });
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    await write(hermes);
  });

  it('refuses what was not signed like this', async () => {
    const added = await write(hermes);
    const other = forge.sign(hermes);
    await restoreNow();
    for (const blocks of [other.blocks, [added.blocks[1], added.blocks[0]], ['x', null], [null], 'x']) expect((await deliver([{ ...added, blocks: blocks as never }])).status).toBe(400);
    expect((await deliver([new SealedForge(owner).creation()])).status).toBe(400);
    const [creation] = forge.sent as [Submission];
    expect((await deliver([], person, { keys: [{ ...creation.keys[0], epoch: 7 }] })).status).toBe(400);
    expect((await deliver([], person, { keys: 1 })).status).toBe(400);
    expect((await deliver([{ ...added, entry: { ...added.entry, format: 3 } as never }])).body).toMatchObject({ code: 'server_outdated' });
    expect(blocksAt(2)).toEqual(added.blocks);
  });

  it('keeps aside what somebody signed who does not belong here', async () => {
    await write(hermes);
    await restoreNow();
    // Kept, but never part of the project
    expect((await deliver([forge.sign(generateKeyPair())])).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ aside: 1, head: { seq: 2 } });
  });

  it('Projekt erst nach dem Backup angelegt: comes back as a whole, and says that the project keys of the owner are missing', async () => {
    backup();
    forge = new SealedForge(owner);
    const creation = forge.creation(members());
    expect((await send('post', '/projects', person, creation)).status).toBe(200);
    forge.accept(creation);
    restore();
    await confirm();
    expect((await deliver([{ ...creation, keys: [] }])).body).toMatchObject({ head: { seq: 1 } });
    expect(await statusOf()).toMatchObject({ open: true, missing: { epochs: [1] } });
    expect((await deliver([creation])).body).toMatchObject({ head: { seq: 1 } });
    expect(await statusOf()).toMatchObject({ open: true, missing: NO_GAPS });
    expect((await close()).status).toBe(200);
    expect((await send('get', '/projects', person)).body).toContainEqual(expect.objectContaining({ id: forge.projectId, card: creation.entry.admin?.card }));
    const readable = service.createProject('Readable');
    expect((await send('post', `/restore/projects/${readable.id}/entries`, person, {})).status).toBe(409);
  });

  it('takes blocks later, and names those nobody has', async () => {
    await write(hermes);
    backup();
    const added = await write(hermes, { count: 4 });
    const ids = idsOf(added);
    restore();
    await confirm();
    expect((await deliver([{ ...added, blocks: [added.blocks[0] as Buffer, null, null, null] }])).body).toMatchObject({ head: { seq: 3 }, wanted: expect.arrayContaining(ids.slice(1)) });
    expect((await statusOf()).missing.blocks).toEqual(ids.slice(1).map((id, index) => ({ id, seq: 3, index: index + 1 })));
    // Neither all of it nor less can be given up
    expect((await close()).body.error).toMatch(/not exactly/);
    expect((await close({ lost: ids.slice(2) })).body.error).toMatch(/not exactly/);
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(await statusOf()).toMatchObject({ missing: NO_GAPS });
    expect((await close({ lost: ids.slice(1) })).body.error).toMatch(/not exactly/);
  });

  it('Endgültig gelöschter Block: is not stored again, in whatever order it comes', async () => {
    backup();
    const added = await write(hermes);
    await write(hermes);
    await must(forge.removal(idsOf(added).slice(1)));
    restore();
    await confirm();
    for (const given of [forge.sent, [added]]) {
      expect((await deliver(given)).body).toMatchObject({ head: { seq: 4 }, wanted: [] });
      expect(blocksAt(2)).toEqual([added.blocks[0], null]);
      expect(fs.readFileSync(file).includes((added.blocks[1] as Buffer).subarray(0, 64))).toBe(false);
    }
  });

  it('Abzweigung löscht einen Block: the history that counts decides, so it comes back', async () => {
    const added = await write(hermes);
    const fork = forkAt(2);
    const removal = fork.removal(idsOf(added).slice(1));
    await write(hermes);
    await restoreNow();
    lose(idsOf(added)[1]);
    expect((await deliver([removal])).body).toMatchObject({ wanted: [idsOf(added)[1]] });
    expect(await statusOf()).toMatchObject({ aside: 1, missing: { blocks: [{ id: idsOf(added)[1], seq: 2, index: 1 }] } });
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(blocksAt(2)).toEqual(added.blocks);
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
    const { entry, blocks } = new SealedForge(owner, LOST).creation();
    const bring = async (): Promise<Answer> => send('post', `/restore/projects/${LOST}/entries`, person, { entries: [{ entry, blocks }] });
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
    await write(hermes);
    backup();
    const [first, second] = [await write(hermes), await write(hermes)];
    back();
    expect((await deliver(forge.sent, as(agents.hermes))).body).toMatchObject({ head: { seq: 2 } });
    expect(await statusOf()).toMatchObject({ open: false, aside: 2 });
    // In parts, as clients send them
    back();
    await deliver([first], as(agents.hermes));
    expect((await deliver([second], as(agents.iris))).body).toMatchObject({ refused: 0 });
    expect(await statusOf()).toMatchObject({ aside: 2 });
  });

  it('Mitglied liefert Müll: nothing of it is kept, and too many histories are refused', async () => {
    await write(hermes);
    const bad = forge.sign(hermes, { admin: { rules: 2 } });
    expect((await deliver([bad, forge.sign(generateKeyPair())], as(agents.hermes))).body).toMatchObject({ refused: 2 });
    expect((await deliver([after({ seq: 50, hash: 'a'.repeat(64) }, forge.sign(hermes))], as(agents.hermes))).status).toBe(409);
    expect(await statusOf()).toMatchObject({ aside: 0 });
    // Only so often, because checking costs time
    const parent = { seq: 3, hash: entryHash(bad.entry) };
    expect((await deliver([bad, ...Array.from({ length: 200 }, () => after(parent, bad))], as(agents.iris))).body).toMatchObject({ refused: 201 });
    expect((await deliver([bad], as(agents.iris))).status).toBe(409);
    db.close();
    start();
    // Allowed by the rules, but each one is a history of its own
    const fork = forkAt(1);
    const forks = Array.from({ length: 21 }, () => fork.sign(hermes));
    expect((await deliver(forks, as(agents.hermes))).status).toBe(409);
    expect((await deliver(forks.slice(0, 20), as(agents.hermes))).body).toMatchObject({ refused: 0 });
    expect((await deliver(forks.slice(20), as(agents.hermes))).status).toBe(409);
    expect((await deliver(forks.slice(20), as(agents.iris))).status).toBe(200);
    expect(await statusOf()).toMatchObject({ aside: 21 });
    // One of them can still grow
    fork.accept(forks[0] as Submission);
    expect((await deliver([fork.sign(hermes)], as(agents.hermes))).status).toBe(200);
  });

  it('keeps a removal of another history, also of blocks that are only in this one', async () => {
    const shared = await write(hermes);
    const fork = forkAt(2);
    const own = fork.do(hermes);
    const here = await write(hermes);
    // One block from before the fork, one of its own
    const more = fork.do(hermes);
    const good = fork.removal([idsOf(shared)[1] as string, idsOf(own)[1] as string]);
    const other = fork.removal([idsOf(here)[1] as string]);
    expect((await deliver([own, more, good, other], as(agents.hermes))).body).toMatchObject({ refused: 0 });
    // A block cannot be used twice in the same history either
    const reused = fork.signWith(hermes, own.entry.blocks, own.blocks as Buffer[]);
    expect((await deliver([reused], as(agents.hermes))).body).toMatchObject({ refused: 1 });
    expect(await statusOf()).toMatchObject({ aside: 4 });
    expect(blocksAt(2)).toEqual(shared.blocks);
    expect(blocksAt(3)).toEqual(here.blocks);
    // Nor in the history that counts, as long as the other one is kept
    expect((await post(forge.signWith(hermes, own.entry.blocks, own.blocks as Buffer[]), as(agents.hermes))).body.error).toMatch(/already used/);
  });
});

describe('the closing entry', () => {
  beforeEach(async () => {
    await write(hermes);
    backup();
  });

  it('Abschluss von einem Agenten signiert: never counts, also where it needs no member list', async () => {
    const { set } = await status();
    await purgeProject();
    const closing = forge.closing(set);
    expect(() => forge.accept(forge.sign(hermes, { admin: closing.entry.admin as Admin }))).toThrow();
    forge.accept(closing);
    expect(forge.state.closing?.number).toBe(1);
  });

  it('is only accepted from the owner, for this data and with a higher number', async () => {
    restore();
    await confirm();
    const { set } = await status();
    const refused = async (submission: Submission, pattern: RegExp): Promise<void> => { expect((await send('post', entries(), person, submission)).body.error).toMatch(pattern); };
    const hash = 'a'.repeat(64);
    await refused(forge.closing('another-set'), /other data/);
    await refused(forge.closing(set, { number: 3, dropped: [{ number: 3, hash, common: { seq: 1, hash } }] }), /higher/);
    await refused(forge.closing(set, { number: 2, dropped: [{ number: 1, hash, common: { seq: 9, hash } }] }), /earlier one/);
    const good = forge.closing(set);
    const { close: decision, access } = good.entry.admin as Required<Pick<Admin, 'close' | 'access'>>;
    await refused(forge.sign(owner, { admin: { close: decision }, epoch: 2, count: 2 }), /new members/);
    await refused(forge.sign(owner, { admin: { close: decision, access }, keys: good.keys, epoch: 2 }), /state of the board/);
    await refused(forge.sign(owner, { admin: { close: decision, access }, keys: good.keys, count: 2 }), /another epoch/);
    await refused(forge.closing(set, { lost: [idsOf(forge.sent[1] as Submission)[1] as string] }), /not exactly/);
    await refused(forge.closing(set, { lost: idsOf(forge.sign(hermes)).slice(1) }), /not exactly/);
    expect((await close()).status).toBe(200);
    // Sent again later, as a server with an old backup could
    await refused(forge.closing(set, { number: 1 }), /higher/);
  });

  it('reads only what belongs to it', async () => {
    restore();
    await confirm();
    const base = forge.closing((await status()).set);
    const valid = { number: 1, set: 'x', lost: [], dropped: [] };
    for (const closing of [null, { ...valid, set: 1 }, { ...valid, number: 'x' }, { ...valid, lost: 1 }, { ...valid, lost: [1] }, { ...valid, lost: [{ seq: 1 }] }, { ...valid, dropped: [{ number: 1, hash: 'a'.repeat(64) }] }]) {
      expect((await send('post', entries(), person, { ...base, entry: { ...base.entry, admin: { ...base.entry.admin, close: closing } } })).status).toBe(400);
    }
  });

  it('Agent nicht neu gekoppelt: gets no new content, and what it writes is refused', async () => {
    restore();
    await confirm();
    expect((await close({ members: [] })).status).toBe(200);
    expect(forge.state.epoch).toBe(2);
    expect([...forge.state.away].sort()).toEqual([agents.hermes.id, agents.iris.id].sort());
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    expect((await send('get', entries(), as(agents.hermes))).status).toBe(404);
    expect((await send('post', entries(), as(agents.hermes), forge.sign(hermes))).status).toBe(404);
    // Other clients refuse it as well
    expect(() => forge.accept(forge.sign(hermes))).toThrow();
    expect((await post(forge.membership(members()))).status).toBe(200);
    await write(hermes);
    expect(forge.state.away.size).toBe(0);
  });
});

describe('different histories', () => {
  it('Backup zwischen Rücksicherung und Abschluss: the closing entry that comes back closes the project again', async () => {
    await restoreNow();
    backup();
    expect((await close()).status).toBe(200);
    putBack();
    start();
    expect(await statusOf()).toMatchObject({ open: true, closing: 0 });
    await deliver(forge.sent);
    expect(await statusOf()).toMatchObject({ open: false, closing: 1 });
  });

  it('Zwei Verläufe: the owner chooses one, and what the other removed for good stays removed', async () => {
    const shared = await write(hermes);
    await write(hermes);
    backup();
    await write(hermes, { count: 512 });
    await must(forge.removal(idsOf(shared).slice(1)));
    restore();
    await confirm();
    // Nobody had the longer history, so the owner closed without it
    const longer = forge;
    forge = forkAt(3);
    expect((await close()).status).toBe(200);
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    await write(hermes);
    const chosen = forge.state.head;

    // Then its computer comes back, as a member
    expect((await deliver(longer.sent, as(agents.hermes))).body).toMatchObject({ head: chosen });
    expect(await statusOf()).toMatchObject({ aside: 2 });
    // Large ones come in parts
    const read = async (from: string): Promise<unknown> => (await send('get', `/restore${project('/aside')}${from}`, person)).body;
    expect(await read('')).toEqual({ next: 1, keys: expect.any(Array), entries: longer.stored(4, 4) });
    expect(await read('?from=1')).toEqual({ next: null, keys: [], entries: longer.stored(5, 5) });
    expect((await choose('x')).status).toBe(409);
    expect((await choose(longer.state.head.hash)).body).toEqual({ head: longer.state.head });
    expect(await statusOf()).toMatchObject({ open: true, aside: 2, closing: 0, missing: NO_GAPS });
    expect(blocksAt(2)).toEqual([shared.blocks[0], null]);
    expect((await choose(chosen.hash)).body).toEqual({ head: chosen });
    expect((await send('put', '/restore/projects/project-unknown/choice', person, { hash: 'x', set: 'x', head: '' })).status).toBe(404);

    // It is gone here too now, and the owner says so
    const [gone] = idsOf(shared).slice(1) as [string];
    expect((await statusOf()).missing.blocks).toEqual([{ id: gone, seq: 2, index: 1 }]);
    expect((await close()).body.error).toMatch(/not exactly/);
    expect((await close({ remove: [gone] })).status).toBe(200);
    // Not even by delivering it once more
    await deliver(longer.sent);
    // After going back on purpose, nothing is added again by itself
    await choose(chosen.hash);
    await deliver([]);
    expect(await statusOf()).toMatchObject({ open: true, closing: 1, head: chosen });
    await choose(forge.state.head.hash);
    expect(await statusOf()).toMatchObject({ open: true, closing: 2, missing: NO_GAPS });
    expect(blocksAt(2)).toEqual([shared.blocks[0], null]);
  });

  it('Endgültig gelöschtes Projekt: takes only decisions of the owner and never opens again', async () => {
    await write(hermes);
    backup();
    const order = await purgeProject();
    expect(db.e2e.wrappedKeys(forge.projectId)).toEqual([]);
    restore();
    await confirm();
    expect((await deliver(forge.sent)).body).toMatchObject({ head: { seq: order.entry.seq }, wanted: [] });
    expect([...db.e2e.wrappedKeys(forge.projectId), ...db.restores.keys(forge.projectId)]).toEqual([]);
    const { set } = await status();
    const { admin } = forge.closing(set).entry;
    const { access, keys } = forge.access(members());
    for (const wish of [{ admin: { ...admin, access }, keys }, { admin: admin as Admin, count: 2 }]) expect(await post(forge.sign(owner, wish))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/removed for good/) } });
    expect((await close()).status).toBe(200);
    expect(forge.state).toMatchObject({ purged: true, epoch: 1, closing: { number: 1 } });
    for (const other of [{ project: { step: 'restore' } }, { project: { step: 'delete' } }, { takeover: { step: 'release' } }, { takeover: { step: 'reject' } }] as Admin[]) {
      expect(await post(forge.sign(owner, { admin: other }))).toMatchObject({ status: 409, body: { error: expect.any(String) } });
    }
    // The transition to new owner keys needs no members there. Then only the new ones close
    forge.confirm(generateKeyPair());
    forge.accept(forge.ownerChange(members()));
    const closing = forge.closing('set');
    expect(() => forge.accept(forge.sign(owner, { admin: closing.entry.admin as Admin }))).toThrow();
    forge.accept(closing);
    expect(forge.state).toMatchObject({ purged: true, epoch: 1, closing: { number: 2 } });
  });

  it('Projekt im anderen Verlauf endgültig gelöscht: it is deleted in this one too', async () => {
    await write(hermes);
    backup();
    const added = await write(hermes);
    await purgeProject();
    restore();
    await confirm();
    forge = forkAt(2);
    expect((await close({ purge: true })).status).toBe(200);
    expect(forge.state).toMatchObject({ purged: true, deleted: { seq: 3 } });
    expect(db.e2e.wrappedKeys(forge.projectId)).toEqual([]);
    await deliver([added]);
    expect((await send('get', `/restore${project('/aside')}`, person)).body).toMatchObject({ entries: [{ entry: added.entry, blocks: [null, null] }], keys: [] });
  });

  it('Verstecktes Projekt: takes the closing entry and stays hidden', async () => {
    const added = await write(hermes);
    await write(owner, { admin: { project: { step: 'delete' } } });
    await restoreNow();
    lose(idsOf(added)[1]);
    // Removed for good in another history, so it is no loss
    expect((await close({ remove: idsOf(added).slice(1) })).status).toBe(200);
    expect(forge.state).toMatchObject({ deleted: { seq: 3 }, purged: false });
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(blocksAt(2)).toEqual([added.blocks[0], null]);
  });
});

describe('takeovers', () => {
  let source: string;

  beforeEach(async () => {
    source = service.createProject('Readable').id;
    forge = new SealedForge(owner);
    await begin();
  });
  const begin = async (): Promise<Submission> => {
    const submission = forge.creation(members(), source);
    expect((await send('post', '/projects', person, submission)).status).toBe(200);
    forge.accept(submission);
    return submission;
  };
  const decide = async (step: 'release' | 'reject'): Promise<Submission> => write(owner, { admin: { takeover: { step } } });
  const isLocked = (): boolean => { try { service.updateProject(source, { name: 'Changed' }); return false; } catch { return true; } };

  it('Backup mitten in der Übernahme: takes the closing entry, but can only be rejected', async () => {
    backup();
    restore();
    await confirm();
    expect((await close()).body).toMatchObject({ seq: 2 });
    expect(forge.state.takeover).toMatchObject({ status: 'running', interrupted: true });
    expect((await post(forge.sign(owner, { admin: { takeover: { step: 'release' } } }))).body.error).toMatch(/only be rejected/);
    expect(isLocked()).toBe(true);
    await decide('reject');
    expect(isLocked()).toBe(false);
  });

  it('Freigabe nach dem Backup: comes back with the entries, and the old project stays locked', async () => {
    backup();
    await decide('release');
    restore();
    await confirm();
    expect((await deliver(forge.sent)).body).toMatchObject({ head: forge.state.head });
    expect((await close()).status).toBe(200);
    expect(forge.state.takeover).toEqual({ source, status: 'released' });
    expect(isLocked()).toBe(true);
  });

  it('Verwerfen nach dem Backup: stays rejected, and the chosen history decides about the old project', async () => {
    backup();
    await decide('reject');
    const rejected = forge.state.head;
    restore();
    await confirm();
    expect(isLocked()).toBe(true);
    await deliver(forge.sent);
    expect(isLocked()).toBe(false);
    // Another computer knows a release instead
    forge = forkAt(1);
    const release = forge.do(owner, { admin: { takeover: { step: 'release' } } });
    expect((await deliver([release])).body).toMatchObject({ head: rejected });
    await choose(forge.state.head.hash);
    expect(isLocked()).toBe(true);
    expect((await close()).status).toBe(200);
    expect(forge.state.takeover?.status).toBe('released');
  });

  it('Zweite Übernahme freigegeben: the old project stays protected and points to it, whatever becomes of the first', async () => {
    const first = forge;
    const [begun] = forge.sent as [Submission];
    await decide('reject');
    const rejected = forge.state.head;
    forge = new SealedForge(owner);
    await begin();
    expect(service.getProject(source)).toMatchObject({ takenOver: { projectId: forge.projectId, status: 'running' } });
    await decide('release');
    const target = { projectId: forge.projectId, status: 'released' };
    expect(service.getProject(source)).toMatchObject({ takenOver: target });

    // The first one was still running in the backup, or another history had released it
    await restoreNow();
    forge = first;
    await deliver([forkAt(1).sign(owner, { admin: { takeover: { step: 'release' } } })]);
    expect((await choose(entryHash(begun.entry))).status).toBe(200);
    expect(service.getProject(source)).toMatchObject({ takenOver: target });
    await deliver(first.sent);
    expect((await choose(rejected.hash)).status).toBe(200);
    expect(service.getProject(source)).toMatchObject({ takenOver: target });
    expect(isLocked()).toBe(true);
  });

  const directory = (version: number, decided?: object, by = owner): object => {
    const value = { v: 1, owner: keyId(by.publicKeys), version, projects: {}, ...(decided === undefined ? {} : { decided }) };
    return { directory: value, signature: sign('project-directory', value as never, by.secretKeys) };
  };
  const put = async (body: object): Promise<number> => (await send('put', '/directory', person, body)).status;

  it('Übernahmeziel beschädigt: only the signed directory lifts the protection, for good', async () => {
    const [first] = forge.sent as [Submission];
    const target = forge.projectId;
    db.close();
    sql("UPDATE sealed_entries SET entry = json_set(entry, '$.time', 1) WHERE project_id = ?", target);
    start();
    await restoreNow();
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
    // Whoever had stolen the earlier keys could have signed this. The owner decides again
    const next = generateKeyPair();
    const changed = vi.spyOn(service.e2e, 'getOwner').mockReturnValue(next.publicKeys);
    expect(isLocked()).toBe(true);
    changed.mockRestore();
    expect(isLocked()).toBe(false);
    // A good copy turns up after all
    expect((await deliver([first])).body).toMatchObject({ head: { seq: 0 } });
    expect((await choose(entryHash(first.entry))).body).toMatchObject({ head: { seq: 1 } });
    expect(isLocked()).toBe(false);
  });

  it('Zwei freigegebene Ziele: the old project names both until the owner has chosen one', async () => {
    const first = forge;
    backup();
    await decide('release');
    // Restored from before the first takeover
    db.close();
    const raw = new Database(path.join(dir, 'backup.db'));
    for (const table of ['blocks', 'entries', 'keys']) raw.prepare(`DELETE FROM sealed_${table} WHERE project_id = ?`).run(first.projectId);
    raw.prepare('DELETE FROM sealed_projects WHERE id = ?').run(first.projectId);
    raw.close();
    db = new AgentboardDB(file);
    restore();
    await confirm();
    forge = new SealedForge(owner);
    await begin();
    await decide('release');
    const second = forge.projectId;
    expect(await put(directory(1, { [source]: { as: 'target', of: second } }))).toBe(409);

    forge = first;
    expect((await deliver(first.sent)).body).toMatchObject({ head: { seq: 2 } });
    const both = service.getProject(source).takenOver;
    expect([...both?.candidates ?? []].sort()).toEqual([first.projectId, second].sort());
    expect(() => service.createTicket(source, 'x')).toThrow(/several/);
    expect(() => service.deleteTakenOverProject(source, { project_id: second })).toThrow(/Choose/);
    expect(await put(directory(1, { [source]: { as: 'target', of: second } }))).toBe(200);
    expect(service.getProject(source).takenOver).toEqual({ projectId: second, status: 'released' });
    expect(await put(directory(2))).toBe(400);
    expect(isLocked()).toBe(true);
    // With new keys of the owner both are open again, and the same decision is checked like any other
    const next = generateKeyPair();
    vi.spyOn(service.e2e, 'getOwner').mockReturnValue(next.publicKeys);
    expect(service.getProject(source).takenOver?.candidates).toHaveLength(2);
    expect(await put(directory(1, { [source]: { as: 'target', of: 'elsewhere' } }, next))).toBe(409);
    const check = vi.spyOn(service.e2e, 'takeoverOf');
    expect(await put(directory(1, { [source]: { as: 'target', of: second } }, next))).toBe(200);
    expect(check).toHaveBeenCalled();
    expect(service.getProject(source).takenOver).toEqual({ projectId: second, status: 'released' });
    vi.restoreAllMocks();
  });

  it('Freigegebene Übernahme: cannot be given up', async () => {
    await decide('release');
    expect(await put(directory(1, { [forge.projectId]: { as: 'givenUp', of: source } }))).toBe(409);
  });

  it('Neues Projekt endgültig gelöscht: the old one can still be deleted, by an entry of its own', async () => {
    await decide('release');
    await purgeProject();
    const submission = forge.sign(owner, { admin: { takeover: { step: 'delete-source', source } } });
    const answer = await send('delete', `/takeovers/${source}`, person, { project_id: forge.projectId, submission });
    expect(answer.body).toMatchObject({ head: { seq: submission.entry.seq } });
    expect(service.getAllProjects()).toEqual([]);
  });

  it('Beide Verläufe ausgeschlossen, Übernahme lief am gemeinsamen Eintrag: the closing entry that names both rejects it', async () => {
    await restoreNow();
    const common = forge.state.head;
    const dropped = ['a', 'b'].map((digit, index) => ({ number: index + 1, hash: digit.repeat(64), common }));
    expect((await close({ number: 2, dropped })).status).toBe(400);
    expect((await close({ number: 3, dropped })).status).toBe(200);
    expect(forge.state).toMatchObject({ closing: { number: 3 }, takeover: { status: 'rejected' } });
    expect(forge.state.deleted).not.toBeNull();
    expect(isLocked()).toBe(false);
  });

  it('Neues Projekt im anderen Verlauf gelöscht: the closing entry also rejects the running takeover', async () => {
    backup();
    await decide('reject');
    await must(forge.purge());
    restore();
    await confirm();
    forge = forkAt(1);
    expect((await close({ purge: true })).status).toBe(200);
    expect(forge.state).toMatchObject({ purged: true, takeover: { status: 'rejected' } });
    expect(isLocked()).toBe(false);
  });
});

describe('lost content', () => {
  it('Inhalt fehlt überall: is accepted by the owner with an exact list, and taken back when it turns up', async () => {
    const added = await write(hermes, { count: 4 });
    const [, second, third] = idsOf(added) as [string, string, string];
    lose(second, third);
    await restoreNow();
    expect((await statusOf()).missing.blocks).toEqual([{ id: second, seq: 2, index: 1 }, { id: third, seq: 2, index: 2 }]);
    for (const lost of [[], [second], [second, third, idsOf(added)[3] as string]]) expect((await close({ lost })).body.error).toMatch(/not exactly/);
    expect((await close({ lost: [second], remove: [third] })).status).toBe(200);
    expect([...forge.state.lost]).toEqual([second]);
    expect(await statusOf()).toMatchObject({ missing: NO_GAPS });
    // Nothing is brought back that was removed for good
    expect((await deliver([added])).body).toMatchObject({ head: forge.state.head });
    expect(blocksAt(2)).toEqual(added.blocks.map((block, index) => (index === 2 ? null : block)));
  });

  it('Kopf eines Eintrags fehlt: nobody can say what it is about, so all of it has to go', async () => {
    const added = await write(hermes, { count: 4 });
    const ids = idsOf(added);
    lose(ids[0]);
    await restoreNow();
    expect((await close({ lost: [ids[0] as string] })).body.error).toMatch(/not exactly/);
    expect((await close({ remove: ids.slice(0, 2) })).body.error).toMatch(/not exactly/);
    expect((await close({ remove: ids })).status).toBe(200);
    expect(blocksAt(2)).toEqual([null, null, null, null]);
  });

  it('Projektschlüssel einer Epoche fehlt: the owner gives exactly this epoch up, with all that it hides', async () => {
    const first = await write(hermes);
    await must(forge.membership(members().slice(0, 1)));
    const later = await write(hermes);
    await restoreNow();
    sql('DELETE FROM sealed_keys WHERE epoch = 1');
    expect((await statusOf()).missing.epochs).toEqual([1]);
    const remove = forge.sent.slice(0, 2).flatMap(idsOf);
    expect((await close()).body.error).toMatch(/not exactly/);
    expect((await close({ lostEpochs: [1, 2], remove })).status).toBe(409);
    expect((await close({ lostEpochs: [1] })).body.error).toMatch(/not exactly/);
    expect((await close({ lostEpochs: [1], remove })).status).toBe(200);
    expect([...forge.state.lostEpochs]).toEqual([1]);
    expect((await statusOf()).missing).toEqual(NO_GAPS);
    expect([blocksAt(first.entry.seq), blocksAt(later.entry.seq)]).toEqual([[null, null], later.blocks]);
  });

  it('Projektschlüssel einer Epoche fehlt, der Eigentümer hat ihn noch: it comes back with the closing entry, and nothing is given up', async () => {
    const first = await write(hermes);
    await must(forge.membership(members().slice(0, 1)));
    await write(hermes);
    await restoreNow();
    sql('DELETE FROM sealed_keys WHERE epoch = 1');
    const closing = forge.closing((await status()).set);
    const { access } = closing.entry.admin as Required<Admin>;
    const again = forge.access(members(), [1, forge.state.epoch + 1], []);
    // Both at once is not exact either
    const remove = { blocks: forge.sent.slice(0, 2).flatMap(idsOf), rejected: [] };
    const signed = (more: object): Submission => forge.sign(forge.owner, { admin: { ...closing.entry.admin, access: { ...access, keys: again.access.keys }, ...more }, keys: again.keys, epoch: forge.state.epoch + 1, count: 2 });
    expect((await send('post', entries(), person, signed({ lostEpochs: [1], remove }))).body.error).toMatch(/not exactly/);
    await must(signed({}));
    expect((await statusOf()).missing).toEqual(NO_GAPS);
    expect(blocksAt(first.entry.seq)).toEqual(first.blocks);
  });

  it('Erster Eintrag beschädigt, ein Agent hat ihn: brings the whole history, and the owner chooses it', async () => {
    const damage = (): void => {
      db.close();
      sql("UPDATE sealed_entries SET entry = json_set(entry, '$.time', 1) WHERE seq = 1");
      start();
    };
    await write(hermes);
    damage();
    // Without a restore, nothing can be checked and nothing is kept
    expect((await deliver([forkAt(1).sign(hermes)], as(agents.hermes))).status).toBe(409);
    backup();
    for (let index = 0; index < 30; index++) forge.do(hermes);
    restore();
    await confirm();
    expect(await statusOf()).toMatchObject({ open: true, head: null, missing: NO_GAPS });
    expect((await close()).status).toBeGreaterThanOrEqual(400);
    // The owner gets everything that is there, to look through it. The keys of others are not included
    const { entries: all, keys } = (await send('get', `/restore${project('/aside')}`, person)).body as { entries: StoredEntry[]; keys: { recipient: string }[] };
    expect(all.map(({ entry }) => entry.seq)).toEqual([1, 2]);
    expect(keys.map(({ recipient }) => recipient)).toEqual([keyId(owner.publicKeys)]);
    await send('put', `/restore/checks/${agents.iris.id}`, person, { projects: [forge.projectId] });
    const helper = as(service.reactivateAgent(agents.iris.id));
    expect((await deliver(forge.sent.slice(2, 3), helper)).body).toMatchObject({ head: { seq: 0 }, refused: 0 });
    expect((await deliver(forge.sent, helper)).body).toMatchObject({ head: { seq: 0 }, refused: 0 });
    expect((await choose(forge.state.head.hash)).body).toEqual({ head: forge.state.head });
    expect((await send('get', entries(), person)).body.entries).toEqual(forge.stored());
    expect((await close()).status).toBe(200);
  });
});

describe('limits for agents', () => {
  /** Signs on top of the head without telling anybody. */
  const branch = (fork: SealedForge, count: number, blocks = 2): StoredEntry[] => Array.from({ length: count }, () => {
    const { entry } = fork.do(hermes, { count: blocks });
    return { entry, blocks: entry.blocks.map(() => null) };
  });
  const isKept = async (given: readonly StoredEntry[]): Promise<number> => (await deliver(given, as(agents.hermes))).status;

  it('Agent legt sehr viel beiseite: entries and blocks are limited, also without their data', async () => {
    await write(iris);
    const [first] = branch(forkAt(1), 1);
    expect(await isKept([first as StoredEntry])).toBe(200);
    sql('UPDATE sealed_aside SET blocks = 131071');
    expect(await isKept(branch(forkAt(1), 1))).toBe(409);
    sql('UPDATE sealed_aside SET blocks = 2');
    sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO sealed_aside (project_id, hash, seq, prev, blocks, entry, agent_id)
      SELECT project_id, 'x' || i, 9, 'x' || (i + 1), 0, '{}', agent_id FROM sealed_aside, n`);
    expect(await isKept(branch(forkAt(1), 1))).toBe(409);
    expect((await statusOf()).aside).toBe(10_001);
    // The owner is not held up by it
    expect((await deliver(branch(forkAt(1), 1))).status).toBe(200);
  });

  it('Langer Verlauf beiseite: is not checked again for every part', async () => {
    await write(iris);
    const fork = forkAt(1);
    expect(await isKept(branch(fork, 40))).toBe(200);
    expect(await isKept(branch(fork, 1))).toBe(200);
    // Only where it leaves the other history
    expect(service.restore['checkedAgain'].entries.get(agents.hermes.id)).toBe(1);
  });

  it('Viele Verläufe beiseite: all of them are listed once, over several answers', async () => {
    await write(iris);
    const fork = forkAt(1);
    const all = Array.from({ length: 230 }, () => fork.sign(hermes));
    await deliver(all);
    const seen: string[] = [];
    for (let from: number | null = 0; from !== null;) {
      const { entries: page, next } = (await send('get', `/restore${project('/aside')}?from=${String(from)}`, person)).body as { entries: StoredEntry[]; next: number | null };
      seen.push(...page.map(({ entry }) => entryHash(entry)));
      from = next;
    }
    expect(seen).toEqual(all.map(({ entry }) => entryHash(entry)).sort());
  });

  it('Agent lässt immer wieder nachprüfen: has to wait for the next minute', async () => {
    await write(iris);
    await write(iris);
    expect(await isKept(branch(forkAt(2), 1))).toBe(200);
    service.restore['checkedAgain'].entries.set(agents.hermes.id, 5000);
    expect((await deliver(branch(forkAt(1), 1), as(agents.hermes))).body).toMatchObject({ code: 'too_fast' });
    // Known by now, so nothing has to be checked again
    expect(await isKept(branch(forkAt(2), 1))).toBe(200);
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
    try { expect(await isKept(branch(forkAt(1), 1))).toBe(200); } finally { vi.useRealTimers(); }
  });

  it('keeps only so many states of other histories in memory, and for each agent its own', async () => {
    await write(iris);
    expect((await deliver(branch(forkAt(1), 1), as(agents.hermes))).status).toBe(200);
    const { known } = service.restore as unknown as { known: Map<string, Map<string, unknown>> };
    const [own] = [...known.values()] as [Map<string, unknown>];
    for (let index = 0; index < 60; index++) own.set(`x${String(index)}`, forge.state);
    const other = forkAt(1).do(iris);
    expect((await deliver([{ entry: other.entry, blocks: [null, null] }], as(agents.iris))).status).toBe(200);
    expect([known.size, own.size]).toEqual([2, 62]);
    expect(await isKept(branch(forkAt(1), 1))).toBe(200);
    expect([own.size, own.has('x0'), own.has('x59')]).toEqual([25, false, true]);
  });

  it('Prüfaufwand eines anderen Agenten: is not counted for whoever brings what was missing', async () => {
    await write(iris);
    await write(iris);
    backup();
    const lost = [await write(iris), await write(iris)];
    restore();
    await confirm();
    const [checker, honest] = [service.reactivateAgent(agents.hermes.id), service.reactivateAgent(agents.iris.id)];
    for (const { id } of [checker, honest]) await send('put', `/restore/checks/${id}`, person, { projects: [forge.projectId] });
    const waiting = after(forge.state.head, forge.sign(hermes), generateKeyPair());
    expect((await deliver([waiting], as(checker))).status).toBe(200);
    const checked = new Map([[checker.id, 5000]]);
    service.restore['checkedAgain'] = { minute: Math.floor(Date.now() / 60_000), entries: checked };
    expect((await deliver(lost, as(honest))).body).toMatchObject({ head: { seq: 5 } });
    expect(checked.get(honest.id)).toBeUndefined();
    expect((await statusOf()).aside).toBe(0);
  });

  it('Nachprüfung zu teuer: what waits stays there, and the honest delivery is kept', async () => {
    await write(iris);
    await restoreNow();
    const [checker, honest] = [service.reactivateAgent(agents.hermes.id), service.reactivateAgent(agents.iris.id)];
    for (const { id } of [checker, honest]) await send('put', `/restore/checks/${id}`, person, { projects: [forge.projectId] });
    const fork = forkAt(1);
    const [second, third] = [fork.do(iris), fork.do(hermes)];
    await deliver([third], as(checker));
    service.restore['checkedAgain'] = { minute: Math.floor(Date.now() / 60_000), entries: new Map([[checker.id, 5000]]) };
    expect((await deliver([second], as(honest))).status).toBe(200);
    expect(db.restores.unchecked(forge.projectId).size).toBe(1);
    const failure = new Error('disk full');
    vi.spyOn(db.restores, 'asideAt').mockImplementation((_id, hash) => { if (hash === third.entry.prev) throw failure; return undefined; });
    expect((await deliver([forkAt(1).sign(iris)], as(honest))).status).toBe(500);
    vi.restoreAllMocks();
    // The owner is never held up
    expect((await deliver([second])).status).toBe(200);
    expect(db.restores.unchecked(forge.projectId).size).toBe(0);
  });

  it('Blöcke zuerst unter fremdem Namen genannt: count for whoever has really written them', async () => {
    await write(iris);
    await restoreNow();
    const checker = service.reactivateAgent(agents.hermes.id);
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    const real = forge.do(hermes);
    const helper = { entry: signEntry(forge.state.head, { projectId: forge.projectId, epoch: 1, time: 1, operationId: randomUUID(), blocks: real.entry.blocks }, generateKeyPair()), blocks: real.blocks };
    await deliver([helper], as(checker));
    expect((await deliver([real], as(checker))).body).toMatchObject({ head: { seq: 3 } });
    expect(db.e2e.countBlocks(forge.projectId, keyId(hermes.publicKeys))).toBe(2);
  });

  it('Mehr fehlende Blöcke als in eine Antwort passen: the rest follows after the last one', async () => {
    const added = await write(hermes);
    const [creation] = forge.sent as [Submission];
    sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO sealed_blocks (project_id, id, hash, author) SELECT ?, printf('%064d', i), 'x', 'x' FROM n`, forge.projectId);
    const lostIds = [...idsOf(added), ...idsOf(creation)].sort();
    lose(...lostIds);
    const first = (await deliver([])).body as { wanted: string[]; more: boolean };
    expect(first).toMatchObject({ more: true, wanted: expect.objectContaining({ length: 10_000 }) as unknown });
    const { wanted, more } = (await deliver([], person, { wantedAfter: first.wanted.at(-1) })).body as typeof first;
    expect([...first.wanted, ...wanted]).toEqual([...first.wanted, ...wanted].sort());
    expect([...first.wanted, ...wanted]).toEqual(expect.arrayContaining(lostIds));
    expect(more).toBe(false);
    expect((await deliver([], person, { wantedAfter: 1 })).status).toBe(400);
  });

  it('Prüfzugang mit fremdem Namen: what nobody can check counts for whoever sent it, and a forged signature is refused', async () => {
    await restoreNow();
    const checker = service.reactivateAgent(agents.hermes.id);
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    const before = db.e2e.countBlocks(forge.projectId, keyId(iris.publicKeys));
    const lost = { seq: 50, hash: 'a'.repeat(64) };
    const real = forge.sign(iris);
    const signed: StoredEntry = { entry: signEntry(lost, { projectId: forge.projectId, epoch: 1, time: 1, operationId: randomUUID(), blocks: real.entry.blocks }, iris), blocks: real.blocks };
    const forged = { ...signed, entry: { ...signed.entry, operationId: randomUUID() } };
    expect((await deliver([forged], as(checker))).body).toMatchObject({ refused: 1 });
    // Somebody this server does not know may have joined in between
    const stranger = after(lost, forge.sign(hermes), generateKeyPair());
    expect((await deliver([signed, stranger], as(checker))).body).toMatchObject({ refused: 0 });
    expect(db.e2e.countBlocks(forge.projectId, keyId(iris.publicKeys))).toBe(before);
    expect(db.restores.asideFrom(forge.projectId, checker.id)).toEqual({ entries: 2, blocks: 4, histories: 0, unchecked: 2 });
    // Nor does an access list count that nobody has signed
    const { access, keys } = forge.access(members());
    const list = after(lost, forge.sign(hermes, { admin: { access } }), generateKeyPair());
    expect((await deliver([list], as(checker), { keys })).status).toBe(400);
  });
});

describe('order and repetition', () => {
  it('Eintrag schon vor dem Backup beiseite gelegt: does not go first, the owner decides', async () => {
    await write(hermes);
    const early = forkAt(2).sign(hermes);
    expect((await deliver([early], as(agents.hermes))).status).toBe(200);
    backup();
    const honest = await write(iris);
    restore();
    await confirm();
    expect((await deliver([])).body).toMatchObject({ head: { seq: 2 } });
    expect((await deliver([honest])).body).toMatchObject({ head: { seq: 2 } });
    expect((await choose(entryHash(honest.entry))).body).toMatchObject({ head: { seq: 3 } });
  });

  it('Vorgangsnummer noch einmal verwendet: does not fit, and stops nothing', async () => {
    const { entry: { operationId } } = await write(hermes);
    await restoreNow();
    const twice = forge.sign(hermes, { operationId });
    expect((await deliver([twice])).body).toMatchObject({ head: { seq: 2 } });
    expect((await choose(entryHash(twice.entry))).body.error).toMatch(/same operation twice/);
    const good = forge.sign(hermes);
    expect((await deliver([good])).body).toMatchObject({ head: { seq: 3 } });
  });

  it('Derselbe Eintrag zweimal in einer Lieferung: keeps what either of them has', async () => {
    await write(hermes);
    await restoreNow();
    // Two could follow, so it stays aside
    const [one, two] = [forge.sign(hermes), forge.sign(hermes)];
    const { entry, blocks: [first, second] } = one;
    expect((await deliver([{ entry, blocks: [first as Buffer, null] }, { entry, blocks: [null, second as Buffer] }, { entry, blocks: [null, null] }, two])).body).toMatchObject({ head: { seq: 2 }, wanted: [] });
  });

  it('Vorgänger kommt später: what nobody could check is judged again, and the rest goes with the closing entry', async () => {
    await write(hermes);
    await restoreNow();
    const checker = service.reactivateAgent(agents.hermes.id);
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    const fork = forkAt(1);
    const [second, third, wrong] = [fork.do(hermes), fork.do(hermes), fork.sign(hermes, { admin: { rules: 2 } })];
    expect((await deliver([third, wrong], as(checker))).body).toMatchObject({ refused: 0 });
    expect(db.restores.unchecked(forge.projectId).size).toBe(2);
    expect((await deliver([second], as(checker))).body).toMatchObject({ refused: 0 });
    expect(db.restores.asideFrom(forge.projectId, checker.id)).toMatchObject({ entries: 2, histories: 1, unchecked: 0 });
    expect(db.e2e.isBlockKnown(forge.projectId, idsOf(third)[0] as string)).toBe(true);
    // Its predecessor never comes. A block that somebody else names as well stays
    const lost = { seq: 50, hash: 'a'.repeat(64) };
    const alone = after(lost, forge.sign(hermes));
    const shared: StoredEntry = { entry: signEntry(lost, { projectId: forge.projectId, epoch: 1, time: 1, operationId: randomUUID(), blocks: second.entry.blocks }, hermes), blocks: second.blocks };
    expect((await deliver([alone, shared], as(checker))).status).toBe(200);
    expect((await close()).status).toBe(200);
    expect((await statusOf()).aside).toBe(2);
    expect(db.e2e.isBlockKnown(forge.projectId, idsOf(alone)[0] as string)).toBe(false);
    expect(db.e2e.isBlockKnown(forge.projectId, idsOf(second)[0] as string)).toBe(true);
    // Later deliveries are not held up by them
    expect((await deliver([forkAt(1).sign(hermes)], as(checker))).status).toBe(200);
  });

  it('Abschluss kommt in Teilen zurück: the project opens only when everything is there, and what followed is added in any order', async () => {
    await restoreNow();
    backup();
    const closing = forge.closing((await status()).set);
    await must(closing);
    agents = { ...agents, hermes: service.reactivateAgent(agents.hermes.id) };
    const later = await write(hermes);
    await must(forge.membership(members().slice(0, 1)));
    putBack();
    start();
    await send('put', `/restore/checks/${agents.iris.id}`, person, { projects: [forge.projectId] });
    const without = { ...closing, blocks: closing.blocks.map(() => null) };
    await deliver([{ entry: without.entry, blocks: without.blocks }]);
    expect(await statusOf()).toMatchObject({ open: true, closing: 1, missing: { epochs: [2], blocks: [{ seq: 2 }, { seq: 2 }] } });
    await deliver([closing, forge.sent[3] as Submission]);
    expect(await statusOf()).toMatchObject({ open: false, closing: 1, head: { seq: 2 }, aside: 1 });
    expect(db.restores.checks()).toHaveLength(1);
    await deliver([later]);
    expect(await statusOf()).toMatchObject({ open: false, head: { seq: 4 }, aside: 0 });
    expect(db.restores.checks()).toEqual([]);
    // From the next change on, the history has moved on
    const fork = forge.fork();
    await must(forge.sign(owner));
    await deliver([fork.sign(owner)]);
    expect(db.restores.isResumed(forge.projectId)).toBe(false);
    expect(await statusOf()).toMatchObject({ head: { seq: 5 }, aside: 1 });
  });

  it.each(['at once', 'one after the other'])('Abschluss kommt zurück, der Nachfolger ohne Inhalt: waits aside until it is complete, and locks nothing (%s)', async (way) => {
    await restoreNow();
    backup();
    await must(forge.closing((await status()).set));
    const list = await must(forge.membership([]));
    const later = await write(owner);
    putBack();
    start();
    const [first, closing] = forge.sent as [Submission, Submission];
    const empty = { entry: later.entry, blocks: [null, null] };
    // The list names a key that does not come either
    const parts = [[first, closing], [{ entry: list.entry, blocks: [] }, empty]];
    for (const part of way === 'at once' ? [parts.flat()] : parts) await deliver(part);
    expect(await statusOf()).toMatchObject({ open: false, head: { seq: 2 }, aside: 2, missing: NO_GAPS });
    await deliver([], person, { keys: list.keys });
    expect(await statusOf()).toMatchObject({ open: false, head: { seq: 3 }, aside: 1 });
    await deliver([later]);
    expect(await statusOf()).toMatchObject({ open: false, head: { seq: 4 }, aside: 0, missing: NO_GAPS });
  });

  it('Lieferung abgebrochen: nothing of it helps to check a later one', async () => {
    await write(hermes);
    await restoreNow();
    const checker = service.reactivateAgent(agents.hermes.id);
    await send('put', `/restore/checks/${checker.id}`, person, { projects: [forge.projectId] });
    const forks = Array.from({ length: 21 }, () => { const fork = forkAt(1); return { fork, entry: fork.do(hermes) }; });
    expect((await deliver(forks.map(({ entry }) => entry), as(checker))).status).toBe(409);
    expect((await statusOf()).aside).toBe(0);
    expect((await deliver([forks[0]?.fork.sign(hermes) as Submission], as(checker))).status).toBe(200);
    expect(db.restores.asideFrom(forge.projectId, checker.id)).toMatchObject({ entries: 1, unchecked: 1 });
  });

  it('Abschluss kommt mit späterer Mitgliederliste auf einmal zurück: ends the check access as well', async () => {
    await restoreNow();
    backup();
    await must(forge.closing((await status()).set));
    await must(forge.membership([]));
    putBack();
    start();
    await send('put', `/restore/checks/${agents.iris.id}`, person, { projects: [forge.projectId] });
    await deliver(forge.sent);
    expect(await statusOf()).toMatchObject({ open: false, head: { seq: 3 } });
    expect(db.restores.checks()).toEqual([]);
  });

  it('Wahl kommt verspätet noch einmal an: undoes nothing', async () => {
    await write(hermes);
    await restoreNow();
    const { set } = await status();
    const first = entryHash((forge.sent[0] as Submission).entry);
    const wish = { hash: first, set, head: forge.state.head.hash };
    const pick = async (body: object): Promise<Answer> => send('put', `/restore${project('/choice')}`, person, body);
    for (const incomplete of [{ hash: first }, { hash: first, set }, { hash: first, head: wish.head }]) expect((await pick(incomplete)).status).toBe(400);
    expect((await pick({ ...wish, set: 'other' })).status).toBe(409);
    expect((await pick({ ...wish, head: 'other' })).status).toBe(409);
    expect((await pick(wish)).body).toEqual({ head: { seq: 1, hash: first } });
    expect((await pick(wish)).body).toEqual({ head: { seq: 1, hash: first } });
    forge = forkAt(1);
    expect((await close()).status).toBe(200);
    expect((await pick(wish)).status).toBe(409);
    expect(await statusOf()).toMatchObject({ open: false, head: { seq: 2 } });
  });

  it('Projekt fehlt im Backup und hat zwei Anfänge: is listed, and the owner chooses', async () => {
    backup();
    const id = randomUUID();
    restore();
    await confirm();
    forge = new SealedForge(owner, id);
    const [a, b] = [forge.creation(members()), forge.creation(members())];
    expect((await deliver([a, b])).body).toMatchObject({ head: { seq: 0 } });
    expect(await statusOf(id)).toMatchObject({ open: true, head: null, aside: 2, missing: NO_GAPS });
    const pick = { hash: entryHash(a.entry), head: '', set: (await status()).set };
    expect((await send('put', `/restore/projects/${id}/choice`, person, pick)).body).toMatchObject({ head: { seq: 1 } });
    expect((await send('get', '/projects', person)).body).toContainEqual(expect.objectContaining({ id, head: { seq: 1, hash: pick.hash } }));
    expect(await statusOf(id)).toMatchObject({ open: true, aside: 1 });
  });
});

describe('what is there and what is not', () => {
  it('Endgültig Gelöschtes: stays gone after going back to a history that does not have the order', async () => {
    const added = await write(hermes);
    const at = forge.state.head.hash;
    const fork = forge.fork();
    const [, second] = idsOf(added) as [string, string];
    await must(forge.removal([second]));
    await restoreNow();
    expect((await choose(at)).status).toBe(200);
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(blocksAt(2)).toEqual([added.blocks[0], null]);
    forge = fork;
    expect((await close({ lost: [second] })).body.error).toMatch(/not exactly/);
    expect((await close({ remove: [second, 'f'.repeat(64)] })).body.error).toMatch(/does not belong/);
    expect((await close({ remove: [second] })).status).toBe(200);
  });

  it('Löschliste nennt Blöcke anderer Verläufe: also those that only a decision there names', async () => {
    await write(hermes);
    const fork = forkAt(1);
    const [own, other] = [fork.do(hermes), 'e'.repeat(64)];
    const order = fork.removal([other]);
    await restoreNow();
    await deliver([own, order]);
    expect((await close({ remove: [idsOf(own)[1] as string, other] })).status).toBe(200);
    expect((await send('get', `/restore${project('/aside')}`, person)).body).toMatchObject({ entries: [{ blocks: [own.blocks[0], null] }, {}] });
  });

  it('Ganzes Projekt endgültig gelöscht: nothing comes back, no key either, whatever history is chosen', async () => {
    const added = await write(hermes);
    const at = forge.state.head.hash;
    const fork = forge.fork();
    await purgeProject();
    await restoreNow();
    expect((await choose(at)).status).toBe(200);
    expect((await deliver(forge.sent)).body).toMatchObject({ wanted: [], more: false });
    expect(blocksAt(2)).toEqual([null, null]);
    expect([...db.e2e.wrappedKeys(forge.projectId), ...db.restores.keys(forge.projectId)]).toEqual([]);
    forge = fork;
    // It must not go on as if nothing had happened
    expect((await send('post', entries(), person, forge.closing((await status()).set, { lostEpochs: [1], remove: forge.sent.flatMap(idsOf) }))).body.error).toMatch(/removed for good/);
    expect((await close({ purge: true })).status).toBe(200);
    expect(db.e2e.isBlockKnown(forge.projectId, idsOf(added)[0] as string)).toBe(true);
  });

  it('Beschädigte Bytes im Backup: count as missing, and the right ones replace them', async () => {
    const added = await write(hermes);
    const [first, second] = idsOf(added);
    sql('UPDATE sealed_blocks SET data = ? WHERE id = ?', Buffer.alloc(8220), second);
    await restoreNow();
    expect((await statusOf()).missing.blocks).toEqual([{ id: second, seq: 2, index: 1 }]);
    expect((await deliver([added])).body).toMatchObject({ wanted: [] });
    expect(blocksAt(2)).toEqual(added.blocks);
    // Damaged only later
    sql('UPDATE sealed_blocks SET data = ? WHERE id = ?', Buffer.alloc(8220), first);
    await deliver([added]);
    expect(blocksAt(2)).toEqual(added.blocks);
  });

  it('Zeilen für Blöcke im Backup fehlen oder sind falsch: the signed entries say which ones there are', async () => {
    const added = await write(hermes);
    const fork = forkAt(1);
    const other = fork.do(hermes);
    const [first, second] = idsOf(added);
    await restoreNow();
    await deliver([other]);
    sql('DELETE FROM sealed_blocks WHERE id IN (?, ?)', first, idsOf(other)[0]);
    sql('UPDATE sealed_blocks SET hash = ? WHERE id = ?', 'a'.repeat(64), second);
    await restoreNow();
    expect((await statusOf()).missing.blocks).toEqual([{ id: first, seq: 2, index: 0 }, { id: second, seq: 2, index: 1 }]);
    expect((await deliver([added, other])).body).toMatchObject({ wanted: [] });
    expect(blocksAt(2)).toEqual(added.blocks);
    expect((await statusOf()).missing).toEqual(NO_GAPS);
  });

  it('Eingepackter Schlüssel überholt: the epoch counts as missing until the right one is there', async () => {
    await write(hermes);
    backup();
    const list = await must(forge.membership(members()));
    restore();
    await confirm();
    await deliver([{ entry: list.entry, blocks: [] }]);
    expect(await statusOf()).toMatchObject({ head: { seq: 3 }, missing: { epochs: [1] } });
    // The old one would look like a forgery to a new computer
    expect((await send('get', `${entries()}?after=0`, person)).body.keys).toEqual([]);
    await deliver([], person, { keys: list.keys });
    expect((await send('get', `${entries()}?after=0`, person)).body.keys).toHaveLength(1);
    expect((await statusOf()).missing).toEqual(NO_GAPS);
  });

  it('Abschluss eines anderen Verlaufs: has to be named, with an entry both share', async () => {
    await write(hermes);
    await restoreNow();
    const { set } = await status();
    const fork = forkAt(1);
    const other = fork.do(hermes);
    fork.accept(fork.closing(set, { number: 3 }));
    const [closing] = fork.sent.slice(-1) as [Submission];
    // Another project with the same id has nothing in common that could be named
    const apart = new SealedForge(owner, forge.projectId);
    apart.do(owner, { admin: apart.creation([]).entry.admin as Admin });
    apart.accept(apart.closing(set, { number: 2 }));
    await deliver([other, closing, ...apart.sent]);
    const hash = entryHash(closing.entry);
    const common = { seq: 1, hash: entryHash((forge.sent[0] as Submission).entry) };
    expect((await close()).body.error).toMatch(/does not name/);
    expect((await close({ number: 4 })).body.error).toMatch(/does not name/);
    expect((await close({ number: 4, dropped: [{ number: 3, hash, common: { seq: 1, hash } }] })).body.error).toMatch(/does not name/);
    expect((await close({ number: 4, dropped: [{ number: 2, hash, common }] })).body.error).toMatch(/does not name/);
    expect((await close({ number: 4, dropped: [{ number: 3, hash, common }] })).status).toBe(200);
  });

  it('Datenbank kurz nicht lesbar: is an error once, and nothing is taken for damaged', async () => {
    await write(hermes);
    db.close();
    start();
    const problem = Object.assign(new Error('disk I/O error'), { name: 'SqliteError' });
    const chain = vi.spyOn(db.e2e, 'chain').mockImplementation(() => { throw problem; });
    expect(() => service.e2e.isCheckable(forge.projectId)).toThrow(problem);
    expect((await send('get', '/projects', person)).status).toBe(500);
    expect((await send('get', '/restore', person)).status).toBe(500);
    chain.mockRestore();
    expect((await send('get', '/projects', person)).body).toHaveLength(1);
  });

  it('Aufräumen nach der Wahl scheitert: the chosen history counts all the same', async () => {
    await write(hermes);
    await restoreNow();
    const first = entryHash((forge.sent[0] as Submission).entry);
    const scrub = vi.spyOn(db, 'scrubIfPending').mockImplementation(() => { throw new Error('disk full'); });
    expect((await choose(first)).status).toBe(500);
    scrub.mockRestore();
    expect(await statusOf()).toMatchObject({ head: { seq: 1 } });
  });

  it('finds the place of a block by its id', () => {
    const plan = new Database(file).prepare('EXPLAIN QUERY PLAN SELECT id, seq, position AS "index" FROM sealed_blocks WHERE project_id = ? AND id = ? AND seq IS NOT NULL ORDER BY seq LIMIT 1').all('a', 'b') as { detail: string }[];
    expect(plan.map(({ detail }) => detail).join()).toMatch(/idx_sealed_blocks_id .*id=\?/);
  });
});

describe('an agent whose own computer was restored', () => {
  it('Agenten-Rechner zurückgesichert: the owner lifts the block with a signature after comparing', async () => {
    db.devices.approve(agents.hermes.id, JSON.stringify(hermes.publicKeys));
    const { id, apiKey } = agents.hermes;
    const unblock = async (signature: unknown): Promise<Answer> => send('post', `/agents/${id}/unblock`, person, { signature });
    expect((await unblock({})).status).toBe(409);
    db.devices.block(id);
    const [{ blocked }] = (await send('get', '/agents', person)).body;
    expect(blocked.keys).toEqual(hermes.publicKeys);
    const approval = { agentId: id, agent: keyId(hermes.publicKeys), blockedAt: blocked.blockedAt };
    const restart = async (time = Date.now(), keys = hermes): Promise<Answer> =>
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
