import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { anyBody } from '../../../src/api/middleware/json-bodies.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { createResolvers } from '../../../src/graphql/resolvers.js';
import { BoardService } from '../../../src/services/board.service.js';
import { E2eProjectService } from '../../../src/services/e2e-projects.js';
import type { Agent } from '../../../src/types.js';
import { signCard, type BlockRef, type Entry } from '../../../src/e2e/entry.js';
import { generateKeyPair, keyId, sign, type KeyPair } from '../../../src/e2e/keys.js';
import { isPairingProof, newPairingNonce, newPairingSecret, pairingCommitment, pairingProof } from '../../../src/e2e/pairing.js';
import { decodeBody } from '../../../src/e2e/wire.js';
import { EVENTS, pubsub } from '../../../src/graphql/pubsub.js';
import { callServer, idsOf, SealedForge, type Member, type StoredEntry, type Submission, type Wish } from './sealed-forge.js';

const ADMIN_KEY = 'a'.repeat(40);
const owner = generateKeyPair();
const [hermes, iris, laptop] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];

let dir: string;
let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let person: { 'X-Admin-Key': string };
let agents: { hermes: Agent; iris: Agent };
let forge: SealedForge;

const send = (method: 'get' | 'post' | 'put', route: string, headers: object, body?: object): ReturnType<typeof callServer> => callServer(app, method, route, headers, body);
const as = (agent: Agent): object => ({ 'X-Api-Key': agent.apiKey });
const members = (): Member[] => [
  { agentId: agents.hermes.id, name: 'Hermes', keys: hermes.publicKeys }, { agentId: agents.iris.id, name: 'Iris', keys: iris.publicKeys },
];
const entries = (): string => `/projects/${forge.projectId}/entries`;
/** Sends a submission and, if the server takes it, applies it on this side too. */
const submit = async (submission: Submission, headers: object): ReturnType<typeof callServer> => {
  const response = await send('post', entries(), headers, submission);
  if (response.status === 200) forge.accept(submission);
  return response;
};
const write = async (wish: Wish = {}): Promise<Submission> => {
  const submission = forge.sign(hermes, wish);
  expect((await submit(submission, as(agents.hermes))).status).toBe(200);
  return submission;
};
const onDisk = (data: Buffer | undefined): boolean => fs.readdirSync(dir).some((name) => fs.readFileSync(path.join(dir, name)).includes((data as Buffer).subarray(0, 64)));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-e2e-'));
  db = new AgentboardDB(path.join(dir, 'board.db'));
  service = new BoardService(db);
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  person = { 'X-Admin-Key': ADMIN_KEY };
  app = express();
  app.use(anyBody({ limit: 72 * 1024 * 1024 }));
  app.use('/api/e2e', createE2eRoutes(service));
  agents = { hermes: service.createAgent('Hermes'), iris: service.createAgent('Iris') };
  await send('put', '/owner', person, { keys: owner.publicKeys });
  forge = new SealedForge(owner);
  const creation = forge.creation(members());
  expect((await send('post', '/projects', person, creation)).status).toBe(200);
  forge.accept(creation);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('owner key', () => {
  it('is set once and never exchanged', async () => {
    expect((await send('get', '/owner', as(agents.hermes))).body).toEqual({ keys: owner.publicKeys });
    expect((await send('put', '/owner', person, { keys: owner.publicKeys })).status).toBe(200);
    expect((await send('put', '/owner', person, { keys: hermes.publicKeys })).status).toBe(409);
    expect((await send('put', '/owner', person, { keys: {} })).status).toBe(400);
    expect((await send('put', '/owner', person, {})).status).toBe(400);
    expect((await send('put', '/owner', as(agents.hermes), { keys: owner.publicKeys })).status).toBe(401);
  });

  it('is needed before anything encrypted exists', async () => {
    const fresh = new AgentboardDB(':memory:');
    const { e2e } = new BoardService(fresh);
    expect(e2e.getOwner()).toBeNull();
    expect(e2e.canRead('project-x', 'person')).toBe(false);
    expect(() => e2e.create(forge.creation(), 'person')).toThrow(/not set up/);
    fresh.close();
  });
});

describe('writing entries', () => {
  it('stores changes of members and shows them to members only', async () => {
    const submission = forge.sign(hermes);
    expect((await submit(submission, as(agents.hermes))).body).toEqual(forge.state.head);
    const outsider = service.createAgent('Outsider');
    const read = await send('get', `${entries()}?after=1`, as(agents.iris));
    expect(read.body).toMatchObject({ head: forge.state.head, keys: [{ epoch: 1, recipient: keyId(iris.publicKeys) }, { epoch: 1, recipient: keyId(owner.publicKeys) }] });
    expect(read.body.entries).toEqual([{ entry: submission.entry, blocks: submission.blocks }]);
    expect((await send('get', entries(), person)).body.keys[0].recipient).toBe(keyId(owner.publicKeys));
    expect((await send('get', entries(), as(outsider))).status).toBe(404);
    expect((await submit(forge.sign(hermes), as(outsider))).status).toBe(404);
    expect((await send('get', '/projects', as(outsider))).body).toEqual([]);
    expect((await send('get', '/projects', as(agents.iris))).body).toEqual([{ id: forge.projectId, format: 2, card: forge.sent[0]?.entry.admin?.card, head: forge.state.head, deleted: false, purged: false }]);
    expect((await send('get', `${entries()}?after=x`, person)).status).toBe(400);
    expect((await send('get', `${entries()}?after=-1`, person)).status).toBe(400);
  });

  it('offers no way to ask for a single block', async () => {
    const [id] = idsOf(await write());
    for (const route of [`/blocks/${String(id)}`, `/files/${String(id)}`, `/entries/${String(id)}`]) expect((await send('get', `/projects/${forge.projectId}${route}`, person)).status).toBe(404);
  });

  it('refuses entries signed with the key of somebody else', async () => {
    expect((await submit(forge.sign(iris), as(agents.hermes))).status).toBe(409);
    expect((await submit(forge.sign(owner), as(agents.hermes))).status).toBe(409);
    expect((await submit(forge.sign(hermes), person)).status).toBe(409);
    expect((await submit(forge.sign(generateKeyPair()), person)).status).toBe(409);
  });

  it('takes entries of a person with the key of a computer of the owner', async () => {
    expect((await submit(forge.membership([...members(), { agentId: 'laptop-01', name: 'Laptop', keys: laptop.publicKeys, computer: true }]), person)).status).toBe(200);
    expect((await submit(forge.sign(laptop), person)).status).toBe(200);
    expect((await submit(forge.sign(laptop), as(agents.hermes))).status).toBe(409);
  });

  it('executes a repeated request once and names a changed project', async () => {
    const first = forge.sign(hermes);
    const late = forge.sign(iris);
    const stolen = forge.sign(iris, { operationId: first.entry.operationId });
    const answer = await send('post', entries(), as(agents.hermes), first);
    expect((await submit(first, as(agents.hermes))).body).toEqual(answer.body);
    expect((await submit(late, as(agents.iris))).body).toMatchObject({ code: 'version_conflict' });
    expect((await submit(stolen, as(agents.iris))).body.error).toMatch(/operation id/);
    expect(db.e2e.entries(forge.projectId, 0)).toHaveLength(2);
  });

  it('stores only what is signed', async () => {
    const { entry, blocks } = forge.sign(hermes);
    const smuggled = { ...entry, note: 'plain text', blocks: entry.blocks.map((block) => ({ ...block, ticket: 'plain text' })) };
    expect((await send('post', entries(), as(agents.hermes), { entry: smuggled, blocks, keys: [] })).status).toBe(200);
    forge.accept({ entry, blocks, keys: [] });
    const change = forge.membership(members());
    expect((await submit({ ...change, keys: change.keys.map((key) => ({ ...key, note: 'plain text', kem: { ...key.kem, note: 'plain text' } })) }, person)).status).toBe(200);
    expect(JSON.stringify([db.e2e.entries(forge.projectId, 0), db.e2e.wrappedKeys(forge.projectId)])).not.toMatch(/plain text/);
  });

  it('stores exactly the blocks that are signed, each id once', async () => {
    const good = forge.sign(hermes, { count: 4 });
    const [first, second, ...rest] = good.blocks as [Buffer, Buffer, ...Buffer[]];
    for (const blocks of [[], [second, first, ...rest], [first, second], [first, second, ...rest, first], [first, second.subarray(1), ...rest], [first, null, ...rest], ['x', second, ...rest], 'x', undefined]) {
      const answer = await send('post', entries(), as(agents.hermes), { ...good, blocks });
      expect([answer.status, answer.body.error]).toEqual([400, expect.stringMatching(/block|Malformed/)]);
    }
    expect((await submit(good, as(agents.hermes))).status).toBe(200);
    // Also not one that was removed for good
    expect((await submit(forge.removal(idsOf(good).slice(1)), person)).status).toBe(200);
    for (const index of [0, 1]) {
      const { entry, blocks } = forge.sign(hermes);
      const reused = forge.signWith(hermes, [good.entry.blocks[index] as BlockRef, entry.blocks[1] as BlockRef], [good.blocks[index] as Buffer, blocks[1] as Buffer]);
      expect((await submit(reused, as(agents.hermes))).body.error).toMatch(/already used/);
    }
  });

  it('keeps a damaged project away from all others', async () => {
    const healthy = new SealedForge(owner);
    expect((await send('post', '/projects', person, healthy.creation())).status).toBe(200);
    const chain = db.e2e.chain.bind(db.e2e);
    vi.spyOn(db.e2e, 'chain').mockImplementation(function* (id, after) { for (const entry of chain(id, after)) yield id === forge.projectId ? { ...entry, time: 1 } : entry; });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const restarted = new BoardService(db);
    for (let round = 0; round < 2; round++) expect(restarted.e2e.list('person').map(({ id }) => id)).toEqual([healthy.projectId]);
    expect(() => restarted.e2e.read(forge.projectId, 0, 'person')).toThrow(/damaged/);
    expect([restarted.e2e.isCheckable(forge.projectId), restarted.e2e.isCheckable(healthy.projectId)]).toEqual([false, true]);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('explains why a change is refused', async () => {
    const answer = async (wish: Wish): Promise<[number, unknown]> => { const { status, body } = await submit(forge.sign(hermes, wish), as(agents.hermes)); return [status, body.code]; };
    expect(await answer({ admin: { rules: 2 } })).toEqual([409, undefined]);
    expect(await answer({ time: Date.now() - 600_000 })).toEqual([400, undefined]);
    expect(await answer({ projectId: 'another-project' })).toEqual([400, undefined]);
    expect(await answer({ epoch: 2 })).toEqual([400, undefined]);
    expect((await submit(forge.sign(owner, { admin: { project: { step: 'restore' } } }), person)).status).toBe(400);
    const { entry, blocks } = forge.sign(hermes);
    for (const body of [{ entry }, { entry, blocks, keys: {} }, { entry, blocks, keys: [null] }, { entry: { ...entry, author: 'x' }, blocks }, {}]) {
      expect((await send('post', entries(), as(agents.hermes), body)).status).toBe(400);
    }
    expect((await send('post', entries(), as(agents.hermes), { entry: { ...entry, format: 3 }, blocks })).body).toEqual({ error: expect.stringContaining('format 3') as string, code: 'server_outdated' });
    expect(() => service.e2e.append(forge.projectId, undefined, 'person')).toThrow(/Malformed/);
  });

  it('passes on unexpected errors as such', () => {
    vi.spyOn(db.e2e, 'entryOf').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => service.e2e.append(forge.projectId, forge.sign(owner), 'person')).toThrow('disk full');
    expect(() => service.e2e.setOwner({ get x25519(): string { throw new RangeError('too large'); } })).toThrow('too large');
  });

  it('creates projects for the owner only and never reuses an id', async () => {
    const another = new SealedForge(owner);
    const creation = another.creation();
    expect((await send('post', '/projects', as(agents.hermes), creation)).status).toBe(409);
    expect((await send('post', `/projects/${another.projectId}/entries`, as(agents.hermes), creation)).status).toBe(404);
    const plain = service.createProject('Plain');
    expect((await send('post', '/projects', person, new SealedForge(owner, plain.id).creation())).status).toBe(409);
    expect((await send('post', '/projects', person, creation)).status).toBe(200);
    // The answer was lost and the client asks again
    expect((await send('post', '/projects', person, creation)).status).toBe(200);
    another.accept(creation);
    expect((await send('post', '/projects/project-unknown/entries', person, another.sign(owner))).status).toBe(404);
  });

  it('takes a new access list only with a signed key for everyone', async () => {
    const good = forge.membership(members().slice(0, 1));
    const [first, second] = good.keys;
    const other = forge.membership(members().slice(0, 1));
    for (const keys of [[], [first], [first, other.keys[1]], [first, second, other.keys[0]], [null]]) {
      expect((await send('post', entries(), person, { ...good, keys })).status).toBe(400);
    }
    const { entry, blocks } = forge.sign(owner);
    expect((await send('post', entries(), person, { entry, blocks, keys: [first] })).status).toBe(400);
    expect((await submit(good, person)).status).toBe(200);
    expect((await send('get', entries(), as(agents.iris))).status).toBe(404);
    expect((await submit(forge.sign(iris), as(agents.iris))).status).toBe(404);
  });

  it('continues after a restart', async () => {
    await write();
    expect(new BoardService(db).e2e.list('person')).toMatchObject([{ id: forge.projectId, head: forge.state.head, deleted: false, purged: false }]);
  });

  it('logs the number of an entry and what the server carries out, nothing else', async () => {
    const [head] = idsOf(await write());
    await submit(forge.sign(hermes, { admin: { project: { step: 'delete' } } }), as(agents.hermes));
    expect(service.getAuditEntriesByAgent(agents.hermes.id).filter(({ method }) => method === 'ENCRYPTED').map(({ requestBody }) => requestBody).sort()).toEqual(['entry 2', 'entry 3, project delete']);
    expect(JSON.stringify(service.getAllAuditEntries(1000))).not.toContain(head);
  });
});

describe('other formats', () => {
  it('names a newer one with its card, and one of the first version to people', async () => {
    const card = signCard('project-of-tomorrow', owner, 3);
    db.e2e.createProject(card.projectId, card);
    const raw = (db as unknown as { db: { exec: (sql: string) => void } }).db;
    raw.exec("CREATE TABLE e2e_projects (id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now'))); INSERT INTO e2e_projects (id) VALUES ('project-of-yesterday')");
    const newer = { id: card.projectId, format: 3, card };
    expect((await send('get', '/projects', as(agents.iris))).body).toEqual([expect.objectContaining({ id: forge.projectId }), newer]);
    expect((await send('get', '/projects', person)).body).toEqual([expect.objectContaining({ id: forge.projectId }), newer, { id: 'project-of-yesterday', format: 1, card: null }]);
    expect((await send('get', `/projects/${card.projectId}/entries`, person)).status).toBe(404);
    // Neither of them loses its id
    for (const id of [card.projectId, 'project-of-yesterday']) expect((await send('post', '/projects', person, new SealedForge(owner, id).creation())).status).toBe(409);
    db.close();
    db = new AgentboardDB(path.join(dir, 'board.db'));
    expect(db.e2e.unreadableIds()).toEqual(['project-of-yesterday']);
  });
});

describe('what one agent may store', () => {
  const limited = (blocksPerMinute: number, blocksPerProject: number): E2eProjectService => {
    const { audit, access, createAgent, sources } = service.e2e as unknown as { audit: never; access: never; createAgent: never; sources: never };
    return new E2eProjectService(db, audit, access, createAgent, sources, { blocksPerMinute, blocksPerProject });
  };
  const by = (e2e: E2eProjectService, author: KeyPair, actor: Agent | 'person', wish?: Wish): void => {
    const submission = forge.sign(author, wish);
    e2e.append(forge.projectId, submission, actor === 'person' ? actor : { agentId: actor.id });
    forge.accept(submission);
  };

  it('is limited in time, but not for others and not for the owner', () => {
    vi.useFakeTimers({ now: 1_900_000_000_000, toFake: ['Date'] });
    const e2e = limited(8, 1000);
    // The first one always, however large
    by(e2e, hermes, agents.hermes, { count: 16 });
    expect(() => { by(e2e, hermes, agents.hermes); }).toThrow(expect.objectContaining({ code: 'too_fast' }) as Error);
    by(e2e, iris, agents.iris, { count: 4 });
    by(e2e, iris, agents.iris, { count: 4 });
    for (let round = 0; round < 3; round++) by(e2e, owner, 'person', { count: 8 });
    vi.setSystemTime(Date.now() + 60_000);
    by(e2e, hermes, agents.hermes);
    vi.useRealTimers();
  });

  it('is limited in a project, until the owner deletes something of it for good', () => {
    const e2e = limited(1000, 6);
    by(e2e, hermes, agents.hermes, { count: 4 });
    const large = forge.sent.at(-1) as Submission;
    expect(() => { by(e2e, hermes, agents.hermes, { count: 4 }); }).toThrow(expect.objectContaining({ code: 'quota_exceeded' }) as Error);
    for (let round = 0; round < 3; round++) by(e2e, owner, 'person', { count: 8 });
    const removal = forge.removal(idsOf(large).slice(1));
    e2e.append(forge.projectId, removal, 'person');
    forge.accept(removal);
    by(e2e, hermes, agents.hermes, { count: 4 });
  });
});

describe('deleting for good', () => {
  it('removes blocks from the database file, but keeps the chain', async () => {
    const [first, second] = [await write({ count: 4 }), await write()];
    const [head, ...content] = idsOf(first);
    expect((await submit(forge.removal([head as string]), person)).body.error).toMatch(/head of an entry/);
    expect((await submit(forge.sign(hermes, { admin: { remove: { blocks: content, rejected: [] } } }), as(agents.hermes))).status).toBe(409);
    expect((await submit(forge.removal(content, [3]), person)).status).toBe(200);
    expect(first.blocks.map(onDisk)).toEqual([true, false, false, false]);
    expect(second.blocks.map(onDisk)).toEqual([true, true]);
    expect((await send('get', `${entries()}?after=1`, as(agents.iris))).body.entries[0]).toEqual({ entry: first.entry, blocks: [first.blocks[0], null, null, null] });
    // An entry that does not count can be emptied completely, also later
    expect((await submit(forge.removal(idsOf(second)), person)).status).toBe(200);
    expect(second.blocks.map(onDisk)).toEqual([false, false]);
    expect(new BoardService(db).e2e.list('person')).toMatchObject([{ head: forge.state.head }]);
    expect(service.e2e.missingParts(forge.state)).toEqual({ blocks: [], epochs: [] });
  });

  it('removes a whole project with its keys', async () => {
    const written = await write();
    await submit(forge.sign(hermes, { admin: { project: { step: 'delete' } } }), as(agents.hermes));
    expect((await submit(forge.purge(), person)).status).toBe(200);
    const { body } = await send('get', entries(), person);
    expect(body.keys).toEqual([]);
    expect(body.entries.map(({ entry }: StoredEntry) => entry)).toEqual(forge.sent.map(({ entry }) => entry));
    expect(body.entries.flatMap(({ blocks }: StoredEntry) => blocks).filter((block: unknown) => block !== null)).toEqual([]);
    expect(written.blocks.map(onDisk)).toEqual([false, false]);
    expect(db.e2e.wrappedKeys(forge.projectId)).toEqual([]);
    expect(new BoardService(db).e2e.list('person')[0]).toMatchObject({ deleted: true, purged: true });
    expect((await submit(forge.sign(hermes), as(agents.hermes))).status).toBe(409);
  });

  it('is made up for later if the file is in use', async () => {
    const written = await write();
    vi.spyOn(db, 'scrubIfPending').mockReturnValue(false);
    await submit(forge.removal(idsOf(written).slice(1)), person);
    expect(db.getSetting('scrub_pending')).toBe('1');
    vi.restoreAllMocks();
    expect(db.scrubIfPending()).toBe(true);
    expect(onDisk(written.blocks[1])).toBe(false);
  });
});

describe('answers', () => {
  it('hold as many entries as fit into one', async () => {
    for (let round = 0; round < 9; round++) await write({ count: 64 });
    const seen: number[] = [];
    let answers = 0;
    while (seen.at(-1) !== forge.state.head.seq) {
      const { body, size } = await send('get', `${entries()}?after=${String(seen.at(-1) ?? 0)}`, as(agents.iris));
      expect(size).toBeLessThan(4 * 1024 * 1024 - 1024);
      seen.push(...(body.entries as StoredEntry[]).map(({ entry }) => entry.seq));
      answers++;
    }
    expect(seen).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
    expect(answers).toBe(2);
    // Without blocks far more fit, but not without end
    const [entry] = db.e2e.signedPage(forge.projectId, 1);
    expect(db.e2e.signedPage(forge.projectId, 0)).toHaveLength(10);
    vi.spyOn(db.e2e, 'chain').mockImplementation(function* () { for (let count = 0; count < 3; count++) yield { ...(entry as Entry), operationId: 'x'.repeat(3_000_000) }; });
    expect(db.e2e.signedPage(forge.projectId, 0)).toHaveLength(1);
    vi.restoreAllMocks();
    // One that is larger comes alone
    const large = await write({ count: 512 });
    expect((await send('get', `${entries()}?after=10`, person)).body.entries).toEqual([{ entry: large.entry, blocks: large.blocks }]);
  });
});

describe('events', () => {
  interface Payload { projectId: string; head: { seq: number; hash: string }; stored: StoredEntry | null }
  const resolver = (): { subscribe: (root: unknown, args: { projectId: string }, context: object) => AsyncIterableIterator<Payload>; resolve: (payload: Payload) => { seq: number; hash: string; stored: string | null } } =>
    (createResolvers(db) as { Subscription: { encryptedEntryAdded: never } }).Subscription.encryptedEntryAdded;

  it('leave out large entries, which everybody fetches', async () => {
    const publish = vi.spyOn(pubsub, 'publish');
    await write({ count: 32 });
    await write({ count: 64 });
    const sent = publish.mock.calls.filter(([name]) => name === EVENTS.ENCRYPTED_ENTRY_ADDED).map(([, payload]) => resolver().resolve(payload as unknown as Payload));
    expect(sent.map(({ seq, stored }) => [seq, stored !== null])).toEqual([[2, true], [3, false]]);
    expect(sent[1]?.hash).toBe(forge.state.head.hash);
  });

  it('send new entries to whoever may read them', async () => {
    const encryptedEntryAdded = resolver();
    const args = { projectId: forge.projectId };
    expect(() => encryptedEntryAdded.subscribe(null, args, {})).toThrow(/not found/);
    expect(() => encryptedEntryAdded.subscribe(null, args, { canReadEncrypted: () => false })).toThrow(/not found/);
    let allowed = true;
    const events = encryptedEntryAdded.subscribe(null, args, { canReadEncrypted: () => allowed });
    const next = events.next();
    const { entry, blocks } = await write();
    const event = encryptedEntryAdded.resolve((await next).value as Payload);
    expect(event).toMatchObject({ projectId: forge.projectId, ...forge.state.head });
    expect(decodeBody(Buffer.from(event.stored as string, 'base64'))).toEqual({ entry, blocks });
    allowed = false;
    const silent = events.next();
    await write();
    expect(await Promise.race([silent.then(() => 'sent'), new Promise((resolve) => setTimeout(resolve, 30, 'silent'))])).toBe('silent');
  });
});

describe('pairing', () => {
  const secret = newPairingSecret();
  const nonce = newPairingNonce();
  const newcomer = generateKeyPair();
  let id: string;
  const asked = (keys = newcomer, pairingId = id): object => {
    const commitment = pairingCommitment(pairingId, keys.publicKeys, nonce);
    return { keys: keys.publicKeys, commitment, proof: pairingProof(secret, pairingId, keys.publicKeys, commitment), host: 'laptop' };
  };
  const claim = (keys = newcomer, time = Date.now()): object => ({ time, signature: sign('pairing-claim', { pairingId: id, time }, keys.secretKeys) });
  const approval = (agentId: string, signer = owner, values = {}): object => {
    const approved = { pairingId: id, agent: keyId(newcomer.publicKeys), agentId, name: 'New', ...values };
    return { approval: approved, signature: sign('pairing-approval', approved, signer.secretKeys) };
  };
  const step = async (route: string, body: object, headers: object = {}): Promise<number> => (await send('post', `/pairings/${id}/${route}`, headers, body)).status;

  beforeEach(() => { id = Buffer.from(newPairingNonce(), 'base64').toString('base64url'); });

  it('hands out the API key only to the approved key pair', async () => {
    const started = await send('post', '/pairings', person, { pairingId: id, name: 'New' });
    const { agentId } = started.body as { agentId: string };
    expect(await step('answer', { nonce }, person)).toBe(409);
    expect(await step('reveal', { nonce })).toBe(409);
    expect(await step('request', asked())).toBe(200);
    expect(await step('request', asked())).toBe(200);
    expect(await step('request', asked(hermes))).toBe(409);
    expect(await step('reveal', { nonce })).toBe(409);
    expect(await step('approve', approval(agentId), person)).toBe(409);
    expect(await step('claim', claim())).toBe(409);
    expect(await step('answer', { nonce: 'short' }, person)).toBe(400);
    expect(await step('answer', { nonce }, person)).toBe(200);
    expect(await step('answer', { nonce: newPairingNonce() }, person)).toBe(409);
    expect(await step('reveal', { nonce })).toBe(200);
    const status = (await send('get', `/pairings/${id}`, {})).body as { request: { proof: string; commitment: string }; approval: unknown };
    expect(isPairingProof(status.request.proof, secret, id, newcomer.publicKeys, status.request.commitment)).toBe(true);
    expect(status.approval).toBeNull();
    for (const wrong of [approval(agentId, hermes), approval(agents.iris.id), approval(agentId, owner, { agent: 'x' }), approval(agentId, owner, { pairingId: 'x' }), { approval: (approval(agentId) as { approval: object }).approval }, {}]) {
      expect(await step('approve', wrong, person)).toBe(400);
    }
    expect(await step('approve', approval(agentId), person)).toBe(200);
    for (const wrong of [claim(hermes), claim(newcomer, Date.now() - 600_000), { time: Date.now() }, {}]) expect(await step('claim', wrong)).toBe(400);
    const late = claim(newcomer, Date.now() - 1000);
    const { body } = await send('post', `/pairings/${id}/claim`, {}, claim());
    const { apiKey, access } = body as Agent & { access: string };
    // The key alone could have been copied, so it is refused everywhere
    expect(service.getAgentByApiKey(apiKey)).toBeUndefined();
    expect((await send('get', '/projects', { 'X-Api-Key': apiKey })).status).toBe(403);
    expect(() => service.replaceAgentKey(agentId)).toThrow(/new pairing code/);
    // A repeated approval does not take the access away again
    expect(await step('approve', approval(agentId), person)).toBe(200);
    const signIn = (current: string, version: number, number = 1): { version: number; token: string } => {
      const session = { id: `connection-${String(number)}`, transcript: 'a'.repeat(64) };
      const values = { agentId, apiKey, current, next: newPairingNonce(), version, unanswered: [] };
      return service.devices.signIn(session, { ...values, signature: sign('sign-in', { ...values, session: session.id, transcript: session.transcript }, newcomer.secretKeys) });
    };
    expect(service.getAgentByApiKey(signIn(access, 1).token)?.id).toBe(agentId);
    // Delivered late: refused, but neither blocked nor a new key
    expect((await send('post', `/pairings/${id}/claim`, {}, late)).body).toMatchObject({ code: 'claim_outdated' });
    // A copy with the old value: blocked, with a warning for the owner
    expect(() => signIn(access, 1, 2)).toThrow(/two copies/);
    expect(db.getBoardEvents()[0]).toMatchObject({ kind: 'agent_blocked', detail: 'New' });
    service.deactivateAgent(agentId);
    expect(service.devices.needsSignIn(agentId)).toBe(false);
    // The code is still young, but it cannot bring the agent back
    expect(await step('claim', claim())).toBe(404);
    expect(service.getAgentById(agentId).deactivatedAt).not.toBeNull();
  });

  it('cannot be finished for an agent that was removed in the meantime', async () => {
    const { agentId } = (await send('post', '/pairings', person, { pairingId: id, name: 'Short' })).body as { agentId: string };
    await step('request', asked());
    await step('answer', { nonce }, person);
    await step('reveal', { nonce });
    service.deactivateAgent(agentId);
    expect(await step('approve', approval(agentId), person)).toBe(404);
    expect(await step('claim', claim())).toBe(404);
    expect(service.getAgentById(agentId).deactivatedAt).not.toBeNull();
  });

  it('works for a known agent and ends when refused or expired', async () => {
    expect((await send('post', '/pairings', person, { pairingId: id, agentId: agents.iris.id })).body).toMatchObject({ agentId: agents.iris.id });
    expect((await send('post', '/pairings', person, { pairingId: id, agentId: agents.hermes.id })).status).toBe(409);
    expect(await step('reject', {}, person)).toBe(200);
    expect(await step('request', asked())).toBe(404);
    id = `${id.slice(1)}x`;
    await send('post', '/pairings', person, { pairingId: id, agentId: agents.iris.id });
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ['Date'] });
    expect(await step('request', asked())).toBe(404);
    vi.useRealTimers();
  });

  it('checks who starts it and what is sent', async () => {
    const start = async (body: object, headers: object = person): Promise<number> => (await send('post', '/pairings', headers, body)).status;
    expect(await start({ pairingId: id, name: 'New' }, as(agents.hermes))).toBe(403);
    expect(await start({ pairingId: 'short', name: 'New' })).toBe(400);
    expect(await start({ pairingId: id })).toBe(400);
    expect(await start({ pairingId: id, name: 'Iris' })).toBe(409);
    expect(await start({ pairingId: id, agentId: 'nobody' })).toBe(404);
    expect(await start({ pairingId: id, agentId: 5 })).toBe(404);
    service.deactivateAgent(agents.iris.id);
    expect(await start({ pairingId: id, agentId: agents.iris.id })).toBe(404);
    expect(() => service.e2e.startPairing(undefined)).toThrow(/Invalid pairing id/);
    await start({ pairingId: id, name: 'New' });
    for (const wrong of [{}, { ...asked(), commitment: 'x' }, { ...asked(), host: 'x'.repeat(101) }, { ...asked(), host: 1 }, { ...asked(), keys: {} }]) expect(await step('request', wrong)).toBe(400);
    for (const call of ['requestPairing', 'answerPairing', 'approvePairing', 'claimPairing', 'revealPairing'] as const) expect(() => service.e2e[call](id, undefined)).toThrow();
  });
});
