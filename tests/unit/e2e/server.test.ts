import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { createResolvers } from '../../../src/graphql/resolvers.js';
import { BoardService } from '../../../src/services/board.service.js';
import type { Agent } from '../../../src/types.js';
import { generateKeyPair, keyId, sign, type KeyPair } from '../../../src/e2e/keys.js';
import { isPairingProof, newPairingNonce, newPairingSecret, pairingCommitment, pairingProof } from '../../../src/e2e/pairing.js';
import { EVENTS, pubsub } from '../../../src/graphql/pubsub.js';
import { Forge, type Submission, type Wish } from './forge.js';

const ADMIN_KEY = 'a'.repeat(40);
const owner = generateKeyPair();
const [hermes, iris] = [generateKeyPair(), generateKeyPair()];

let dir: string;
let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let person: { 'X-Admin-Key': string };
let agents: { hermes: Agent; iris: Agent };
let forge: Forge;

const send = async (method: 'get' | 'post' | 'put', route: string, headers: object, body?: object): Promise<request.Response> =>
  request(app)[method](`/api/e2e${route}`).set(headers).send(body);
const as = (agent: Agent): object => ({ 'X-Api-Key': agent.apiKey });
const members = (): { agentId: string; name: string; keys: KeyPair['publicKeys'] }[] => [
  { agentId: agents.hermes.id, name: 'Hermes', keys: hermes.publicKeys }, { agentId: agents.iris.id, name: 'Iris', keys: iris.publicKeys },
];
const entries = (): string => `/projects/${forge.projectId}/entries`;
/** Sends a submission and, if the server takes it, applies it on this side too. */
const submit = async (submission: Submission, headers: object): Promise<request.Response> => {
  const response = await send('post', entries(), headers, submission);
  if (response.status === 200) forge.accept(submission);
  return response;
};
const ticket = (id: string, text = id): Wish => ({ kind: 'ticket.create', id, texts: { title: text }, values: { column: 'todo' } });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-e2e-'));
  db = new AgentboardDB(path.join(dir, 'board.db'));
  service = new BoardService(db);
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  person = { 'X-Admin-Key': ADMIN_KEY };
  app = express();
  app.use(express.json({ limit: '12mb' }));
  app.use('/api/e2e', createE2eRoutes(service));
  agents = { hermes: service.createAgent('Hermes'), iris: service.createAgent('Iris') };
  await send('put', '/owner', person, { keys: owner.publicKeys });
  forge = new Forge(owner);
  const creation = forge.creation(members());
  expect((await send('post', '/projects', person, creation)).status).toBe(200);
  forge.accept(creation);
});

afterEach(() => {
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
    expect((await submit(forge.sign(hermes, [ticket('ticket-0001')]), as(agents.hermes))).body).toEqual(forge.state.head);
    const outsider = service.createAgent('Outsider');
    const read = await send('get', `${entries()}?after=1`, as(agents.iris));
    expect(read.body).toMatchObject({ head: forge.state.head, entries: [{ entry: { seq: 2 } }], keys: [{ epoch: 1, recipient: keyId(iris.publicKeys) }, { epoch: 1, recipient: keyId(owner.publicKeys) }] });
    expect((await send('get', entries(), person)).body.keys[0].recipient).toBe(keyId(owner.publicKeys));
    expect((await send('get', entries(), as(outsider))).status).toBe(404);
    expect((await submit(forge.sign(hermes, [ticket('ticket-0002')]), as(outsider))).status).toBe(404);
    expect((await send('get', '/projects', as(outsider))).body).toEqual([]);
    expect((await send('get', '/projects', as(agents.iris))).body).toEqual([{ id: forge.projectId, head: forge.state.head, deleted: false, purged: false }]);
    expect((await send('get', `${entries()}?after=x`, person)).status).toBe(400);
    expect((await send('get', `${entries()}?after=-1`, person)).status).toBe(400);
  });

  it('refuses entries signed with the key of somebody else', async () => {
    expect((await submit(forge.sign(iris, [ticket('ticket-0001')]), as(agents.hermes))).status).toBe(409);
    expect((await submit(forge.sign(owner, [ticket('ticket-0001')]), as(agents.hermes))).status).toBe(409);
    expect((await submit(forge.sign(hermes, [ticket('ticket-0001')]), person)).status).toBe(409);
    expect((await submit(forge.sign(generateKeyPair(), [ticket('ticket-0001')]), person)).status).toBe(409);
  });

  it('executes a repeated request once and names a changed project', async () => {
    const first = forge.sign(hermes, [ticket('ticket-0001')]);
    const late = forge.sign(iris, [ticket('ticket-0002')]);
    const stolen = forge.sign(iris, [ticket('ticket-0003')], { operationId: first.entry.operationId });
    const answer = await send('post', entries(), as(agents.hermes), first);
    expect((await submit(first, as(agents.hermes))).body).toEqual(answer.body);
    expect((await submit(late, as(agents.iris))).body).toMatchObject({ code: 'version_conflict' });
    expect((await submit(stolen, as(agents.iris))).body.error).toMatch(/operation id/);
    expect(db.e2e.entries(forge.projectId, 0, 10)).toHaveLength(2);
  });

  it('stores only what belongs to a change', async () => {
    const submission = forge.sign(hermes, [ticket('ticket-0001')]);
    const [content] = submission.contents;
    const smuggled = { ...content, list: 1, note: 'plain text', plain: { column: { ...content?.plain?.['column'], note: 'plain text' } } };
    expect((await submit({ ...submission, contents: [smuggled as never] }, as(agents.hermes))).status).toBe(200);
    expect(JSON.stringify(db.e2e.entries(forge.projectId, 1, 10))).not.toMatch(/plain text|"list"/);
    for (const wrong of [{ sealed: null }, { plain: { column: null } }, 'x']) {
      expect((await send('post', entries(), as(agents.hermes), { ...forge.sign(hermes, [ticket('ticket-0002')]), contents: [wrong] })).status).toBe(400);
    }
  });

  it('keeps a damaged project away from all others', async () => {
    const healthy = new Forge(owner);
    expect((await send('post', '/projects', person, healthy.creation())).status).toBe(200);
    db.e2e.removeContents(forge.projectId, null);
    vi.spyOn(db.e2e, 'entries').mockImplementationOnce(() => { throw new Error('unreadable'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const restarted = new BoardService(db);
    expect(restarted.e2e.list('person').map(({ id }) => id)).toHaveLength(1);
    const broken = [forge.projectId, healthy.projectId].filter((id) => !restarted.e2e.list('person').some((project) => project.id === id));
    expect(() => restarted.e2e.read(broken[0] as string, 0, 'person')).toThrow(/damaged/);
    expect(errors).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('explains why a change is refused', async () => {
    const status = async (wishes: Wish[], overrides = {}): Promise<number> => (await submit(forge.sign(hermes, wishes, overrides), as(agents.hermes))).status;
    expect(await status([{ kind: 'ticket.delete', id: 'ticket-0009' }])).toBe(404);
    expect(await status([{ kind: 'members.update', members: members() }])).toBe(409);
    expect(await status([{ ...ticket('ticket-0001'), values: { column: 'nowhere' } }])).toBe(400);
    expect(await status([ticket('ticket-0001')], { time: Date.now() - 600_000 })).toBe(400);
    expect(await status([ticket('ticket-0001')], { projectId: 'another-project' })).toBe(400);
    const { entry, contents } = forge.sign(hermes, [ticket('ticket-0001')]);
    for (const body of [{ entry, contents: [null] }, { entry }, { entry, contents, keys: {} }, { entry, contents: [{ sealed: { title: 'plain text' } }] }, { entry, contents: [{ sealed: 5 }] }, {}]) {
      expect((await send('post', entries(), as(agents.hermes), body)).status).toBe(400);
    }
    expect(() => service.e2e.append(forge.projectId, undefined, 'person')).toThrow(/Malformed/);
  });

  it('passes on unexpected errors as such', () => {
    vi.spyOn(db.e2e, 'entryOf').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => service.e2e.append(forge.projectId, forge.sign(owner, [ticket('ticket-0001')]), 'person')).toThrow('disk full');
    expect(() => service.e2e.setOwner({ get x25519(): string { throw new RangeError('too large'); } })).toThrow('too large');
    vi.restoreAllMocks();
  });

  it('creates projects for the owner only and never reuses an id', async () => {
    const another = new Forge(owner);
    const creation = another.creation();
    expect((await send('post', '/projects', as(agents.hermes), creation)).status).toBe(409);
    expect((await send('post', `/projects/${another.projectId}/entries`, as(agents.hermes), creation)).status).toBe(404);
    const plain = service.createProject('Plain');
    const clash = new Forge(owner);
    Object.assign(clash, { projectId: plain.id });
    clash.state = { ...clash.state, projectId: plain.id };
    expect((await send('post', '/projects', person, clash.creation())).status).toBe(409);
    expect((await send('post', '/projects', person, creation)).status).toBe(200);
    // The answer was lost and the client asks again
    expect((await send('post', '/projects', person, creation)).status).toBe(200);
    another.accept(creation);
    expect((await send('post', '/projects/project-unknown/entries', person, another.sign(owner, [ticket('ticket-0001')]))).status).toBe(404);
  });

  it('takes a new member list only with a signed key for everyone', async () => {
    const wishes: Wish[] = [{ kind: 'members.update', members: members().slice(0, 1) }];
    const good = forge.sign(owner, wishes, { epoch: 2 });
    const [first, second] = good.keys;
    const other = forge.sign(owner, wishes, { epoch: 2 });
    for (const keys of [[], [first], [first, other.keys[1]], [first, second, forge.sign(owner, wishes, { epoch: 3 }).keys[0]], [null]]) {
      expect((await send('post', entries(), person, { ...good, keys })).status).toBe(400);
    }
    const [hermesOnly] = members();
    const forgotten = forge.sign(owner, [{ kind: 'members.update', members: [hermesOnly as never], forgotten: hermesOnly as never }], { epoch: 2 });
    expect((await send('post', entries(), person, forgotten)).body.error).toMatch(/would not get the project key/);
    const { entry, contents } = forge.sign(owner, [ticket('ticket-0001')]);
    expect((await send('post', entries(), person, { entry, contents, keys: [first] })).status).toBe(400);
    expect((await submit(good, person)).status).toBe(200);
    expect((await send('get', entries(), as(agents.iris))).status).toBe(404);
    expect((await submit(forge.sign(iris, [ticket('ticket-0001')]), as(agents.iris))).status).toBe(404);
  });

  it('continues after a restart and with more entries than one page', async () => {
    await submit(forge.sign(hermes, [ticket('ticket-0001')]), as(agents.hermes));
    const restarted = new BoardService(db);
    expect(restarted.e2e.list('person')).toEqual([{ id: forge.projectId, head: forge.state.head, deleted: false, purged: false }]);
  });
});

describe('deleting for good', () => {
  it('removes the content of a ticket from the database file, but keeps the chain', async () => {
    const written = forge.sign(hermes, [ticket('ticket-0001'), ticket('ticket-0002')]);
    await submit(written, as(agents.hermes));
    const comment = forge.sign(iris, [{ kind: 'comment.create', id: 'comment-01', parentId: 'ticket-0001', texts: { body: 'x' } }]);
    await submit(comment, as(agents.iris));
    await submit(forge.sign(hermes, [{ kind: 'ticket.delete', id: 'ticket-0001' }]), as(agents.hermes));
    expect((await submit(forge.sign(owner, [{ kind: 'ticket.purge', id: 'ticket-0001', refers: forge.state.head }]), person)).status).toBe(200);
    const raw = fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'latin1')).join('');
    expect(raw.includes(written.contents[0]?.sealed?.['title']?.ct ?? '-')).toBe(false);
    expect(raw.includes(comment.contents[0]?.sealed?.['body']?.ct ?? '-')).toBe(false);
    expect(raw.includes(written.contents[1]?.sealed?.['title']?.ct ?? '-')).toBe(true);
    const restarted = new BoardService(db);
    expect(restarted.e2e.list('person')[0]?.head).toEqual(forge.state.head);
  });

  it('removes a whole project with its keys', async () => {
    const written = forge.sign(hermes, [ticket('ticket-0001')]);
    await submit(written, as(agents.hermes));
    await submit(forge.sign(hermes, [{ kind: 'project.delete' }]), as(agents.hermes));
    await submit(forge.sign(owner, [{ kind: 'project.purge', refers: forge.state.head }]), person);
    expect((await send('get', entries(), person)).body.keys).toEqual([]);
    const contents = db.e2e.entries(forge.projectId, 0, 10).flatMap((stored) => stored.contents);
    expect(contents.filter((content) => content !== null)).toEqual([{ list: expect.anything() as unknown }]);
    expect(new BoardService(db).e2e.list('person')[0]).toMatchObject({ deleted: true, purged: true });
  });
});

describe('drafts and process diagrams', () => {
  const [T, DRAFT, SHOT, DIAGRAM] = ['ticket-0001', 'draft-0001', 'shot-0001', 'diagram-0001'];
  const draft = (version = 1, content: Uint8Array = Buffer.from('<p>secret</p>')): Wish => ({ kind: 'draft.save', id: DRAFT, parentId: T, texts: { title: 'Screen' }, versions: { title: version, html: version }, file: { field: 'html', content } });
  const shot = (content: Uint8Array): Wish => ({ kind: 'draft.screenshot', id: SHOT, parentId: T, texts: { info: '{}' }, values: { draft: DRAFT }, refers: forge.state.head, file: { field: 'png', content } });
  const file = async (hash: string | undefined, headers: object): Promise<request.Response> => send('get', `/projects/${forge.projectId}/files/${String(hash)}`, headers);

  beforeEach(async () => { await submit(forge.sign(hermes, [ticket(T)]), as(agents.hermes)); });

  it('keeps large content beside the entries, for members only', async () => {
    const submission = forge.sign(hermes, [draft()]);
    expect((await submit(submission, as(agents.hermes))).status).toBe(200);
    const hash = submission.entry.changes[0]?.sealed?.['html'];
    expect((await file(hash, as(agents.iris))).body).toEqual(submission.files[0]);
    expect((await file(hash, person)).status).toBe(200);
    expect((await file('a'.repeat(64), person)).status).toBe(404);
    expect((await file(hash, as(service.createAgent('Outsider')))).status).toBe(404);
    expect((await file(hash, {})).status).toBe(401);
    // The entry itself stays small enough for a live message
    const { body } = await send('get', `${entries()}?after=2`, as(agents.iris));
    expect(Object.keys(body.entries[0].contents[0].sealed)).toEqual(['title']);
    const log = JSON.stringify(service.getAuditEntriesByAgent(agents.hermes.id));
    expect(log).toContain('draft.save draft-0001');
    expect(log).not.toContain(submission.files[0]?.ct);
  });

  it('takes a screenshot of the largest size, and nothing larger', async () => {
    await submit(forge.sign(hermes, [draft()]), as(agents.hermes));
    const limit = 6 * 1024 * 1024;
    const tooLarge = await submit(forge.sign(hermes, [shot(Buffer.alloc(limit + 1))]), as(agents.hermes));
    expect([tooLarge.status, tooLarge.body.error]).toEqual([400, '"png" is too large']);
    expect((await submit(forge.sign(hermes, [shot(Buffer.alloc(limit))]), as(agents.hermes))).status).toBe(200);
  });

  it('refuses the approval of an agent, other versions and wrong files', async () => {
    await submit(forge.sign(hermes, [draft()]), as(agents.hermes));
    const first = forge.state.head;
    const approval: Wish = { kind: 'draft.approve', id: DRAFT, parentId: T, refers: first };
    const forged = await submit(forge.sign(hermes, [approval]), as(agents.hermes));
    expect([forged.status, forged.body.error]).toEqual([409, 'Only the owner may do this']);
    // Signed by the agent, but sent with the session of the person
    expect((await submit(forge.sign(hermes, [approval]), person)).status).toBe(409);
    const outdated = await submit(forge.sign(hermes, [draft(1)]), as(agents.hermes));
    expect([outdated.status, outdated.body.code]).toEqual([409, 'version_conflict']);
    const second = forge.sign(hermes, [draft(2)]);
    for (const files of [[], 'x', undefined, [second.contents[0]?.sealed?.['title']]]) {
      expect((await send('post', entries(), as(agents.hermes), { ...second, files })).status).toBe(400);
    }
    expect((await submit(second, as(agents.hermes))).status).toBe(200);
    expect((await submit(forge.sign(owner, [approval]), person)).body.code).toBe('version_conflict');
    expect((await submit(forge.sign(owner, [{ ...approval, refers: forge.state.head }]), person)).status).toBe(200);
  });

  it('sends as many entries as fit into one answer', async () => {
    const large = (version: number): Wish => ({ kind: 'diagram.save', id: DIAGRAM, parentId: T, texts: { title: 'Flow', diagram: 'x'.repeat(256 * 1024) }, versions: { title: version, diagram: version } });
    for (let version = 1; version <= 14; version++) expect((await submit(forge.sign(hermes, [large(version)]), as(agents.hermes))).status).toBe(200);
    const seen: number[] = [];
    let answers = 0;
    while (seen.at(-1) !== forge.state.head.seq) {
      const { body, text } = await send('get', `${entries()}?after=${String(seen.at(-1) ?? 0)}`, as(agents.iris));
      expect(text.length).toBeLessThan(5 * 1024 * 1024);
      seen.push(...(body.entries as { entry: { seq: number } }[]).map(({ entry }) => entry.seq));
      answers++;
    }
    expect(seen).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    expect(answers).toBe(2);
    // The server reads its own entries the same way after a restart
    expect(new BoardService(db).e2e.read(forge.projectId, 0, 'person').head).toEqual(forge.state.head);
  });

  it('removes files for good with their ticket or project', async () => {
    const submission = forge.sign(hermes, [draft(), { kind: 'ticket.create', id: 'ticket-0002', texts: { title: 'Two' } }, { ...draft(), id: 'draft-0002', parentId: 'ticket-0002' }]);
    await submit(submission, as(agents.hermes));
    const [first, second] = [0, 2].map((index) => submission.entry.changes[index]?.sealed?.['html']);
    await submit(forge.sign(hermes, [{ kind: 'ticket.delete', id: T }]), as(agents.hermes));
    expect((await file(first, person)).status).toBe(200);
    await submit(forge.sign(owner, [{ kind: 'ticket.purge', id: T, refers: forge.state.head }]), person);
    expect((await file(first, person)).status).toBe(404);
    expect((await file(second, person)).status).toBe(200);
    const stored = fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'latin1')).join('');
    expect(stored).not.toContain(submission.files[0]?.ct);
    expect(stored).toContain(submission.files[1]?.ct);
    await submit(forge.sign(hermes, [{ kind: 'project.delete' }]), as(agents.hermes));
    await submit(forge.sign(owner, [{ kind: 'project.purge', refers: forge.state.head }]), person);
    expect((await file(second, person)).status).toBe(404);
  });
});

describe('events', () => {
  it('leave out large texts, which everybody fetches', async () => {
    const publish = vi.spyOn(pubsub, 'publish');
    const contents = (): unknown => publish.mock.calls.filter(([name]) => name === EVENTS.ENCRYPTED_ENTRY_ADDED).map(([, payload]) => (payload as { stored: { contents: unknown[] } }).stored.contents.map((content) => content !== null));
    await submit(forge.sign(hermes, [ticket('ticket-0001'), ticket('ticket-0002')]), as(agents.hermes));
    await submit(forge.sign(hermes, [ticket('ticket-0003'), ticket('ticket-0004', 'x'.repeat(1024 * 1024))]), as(agents.hermes));
    expect(contents()).toEqual([[true, true], [false, false]]);
    publish.mockRestore();
  });

  it('sends new entries to whoever may read them', async () => {
    const { Subscription: { encryptedEntryAdded } } = createResolvers(db) as { Subscription: { encryptedEntryAdded: {
      subscribe: (root: unknown, args: { projectId: string }, context: object) => AsyncIterableIterator<{ projectId: string; stored: never }>;
      resolve: (payload: { projectId: string; stored: never }) => { seq: number; entry: string; contents: string };
    } } };
    const args = { projectId: forge.projectId };
    expect(() => encryptedEntryAdded.subscribe(null, args, {})).toThrow(/not found/);
    expect(() => encryptedEntryAdded.subscribe(null, args, { canReadEncrypted: () => false })).toThrow(/not found/);
    let allowed = true;
    const events = encryptedEntryAdded.subscribe(null, args, { canReadEncrypted: () => allowed });
    const next = events.next();
    const submission = forge.sign(hermes, [ticket('ticket-0001')]);
    await submit(submission, as(agents.hermes));
    const event = encryptedEntryAdded.resolve((await next).value as { projectId: string; stored: never });
    expect(event).toMatchObject({ projectId: forge.projectId, seq: 2 });
    expect(JSON.parse(event.entry)).toEqual(submission.entry);
    allowed = false;
    const silent = events.next();
    await submit(forge.sign(hermes, [ticket('ticket-0002')]), as(agents.hermes));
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
