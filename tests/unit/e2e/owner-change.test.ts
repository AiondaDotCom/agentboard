import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import express from 'express';
import { anyBody } from '../../../src/api/middleware/json-bodies.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { applyAccess, emptyAccess, type AccessState, type OwnerLine } from '../../../src/e2e/access.js';
import type { Encodable } from '../../../src/e2e/encoding.js';
import { signCard, signEntry, type Admin, type Entry, type Member } from '../../../src/e2e/entry.js';
import { stateChanges } from '../../../src/e2e/history.js';
import { generateKeyPair, keyId, sign, type KeyPair } from '../../../src/e2e/keys.js';
import { formerOwners, isOutdated, OwnerChangedError, signOwnerChange, signOwnerLine } from '../../../src/e2e/owner-change.js';
import { BoardService } from '../../../src/services/board.service.js';
import { exampleVault } from './example-vault.js';
import { callServer, SealedForge } from './sealed-forge.js';
import { change, World } from './world.js';

const [first, second, third, hermes, laptop, thief, renewed] = Array.from({ length: 7 }, () => generateKeyPair()) as [KeyPair, KeyPair, KeyPair, KeyPair, KeyPair, KeyPair, KeyPair];
const HERMES: Member = { agentId: 'agent-hermes', name: 'Hermes', keys: hermes.publicKeys };
const LAPTOP: Member = { agentId: 'laptop-0001', name: 'Laptop', keys: laptop.publicKeys, computer: true };
/** The same computer, as it joins after new owner keys. */
const RENEWED: Member = { ...LAPTOP, keys: renewed.publicKeys };

describe('the line of owner keys', () => {
  const former = [second.publicKeys, first.publicKeys];

  it('counts only with the signature of the newest key', () => {
    const line = signOwnerLine(third, former);
    expect(formerOwners(third.publicKeys, line)).toEqual(former);
    expect(formerOwners(third.publicKeys, undefined)).toEqual([]);
    expect(formerOwners(third.publicKeys, null)).toEqual([]);
    expect(() => formerOwners(thief.publicKeys, line)).toThrow(/not signed/);
    expect(() => formerOwners(third.publicKeys, { ...line, former: [first.publicKeys] })).toThrow(/not signed/);
    // The old key can agree to a change, but its signature is not a line
    expect(() => formerOwners(third.publicKeys, { former, sig: signOwnerChange(second, third.publicKeys, former) })).toThrow(/not signed/);
  });

  it('refuses malformed ones', () => {
    for (const wrong of [[], 'x', undefined, Array.from({ length: 100 }, () => first.publicKeys)]) expect(() => formerOwners(third.publicKeys, { former: wrong })).toThrow(/Malformed/);
    expect(() => formerOwners(third.publicKeys, signOwnerLine(third, [first.publicKeys, first.publicKeys]))).toThrow(/twice/);
    expect(() => formerOwners(third.publicKeys, signOwnerLine(third, [third.publicKeys]))).toThrow(/twice/);
  });
});

describe('the change in a project', () => {
  let world: World;
  const line = (...pairs: KeyPair[]): OwnerLine => pairs.map(({ publicKeys }) => publicKeys) as unknown as OwnerLine;
  const refused = (act: () => void, reason: RegExp): void => {
    const { access } = world;
    expect(act).toThrow(reason);
    expect(world.access).toBe(access);
  };
  const changeTo = (next: KeyPair, members: readonly Member[] = [HERMES], more: Partial<Admin> = {}): Entry => {
    const epoch = world.access.epoch + 1;
    const removed = world.access.members.map(({ agentId }) => agentId).filter((id) => !members.some(({ agentId }) => agentId === id));
    return world.write(next, { epoch, admin: { owner: true, card: signCard(world.projectId, next), access: world.members(members, epoch, removed, next), ...more } });
  };
  const ticket = (id: string, content: Record<string, unknown> = {}): { changes: ReturnType<typeof change>[] } => ({ changes: [change('ticket.create', id, { title: id, ...content })] });
  beforeEach(() => {
    world = new World(first).start([HERMES, LAPTOP]);
    world.write(hermes, ticket('ticket-0001', { assignee: HERMES.agentId }));
  });

  it('ends what the old key may do, and keeps its history readable', () => {
    world.line = line(second, first);
    expect(isOutdated(world.access, second.publicKeys)).toBe(true);
    changeTo(second);
    expect(isOutdated(world.access, second.publicKeys)).toBe(false);
    expect(world.access).toMatchObject({ epoch: 2, owner: second.publicKeys });
    expect(world.access.authors.get(keyId(first.publicKeys))).toMatchObject({ agentId: null });
    refused(() => world.write(first, ticket('ticket-0002')), /unknown member/);
    refused(() => world.write(first, { admin: { access: world.members([HERMES]) } }), /unknown member/);
    refused(() => world.write(laptop, ticket('ticket-0002')), /unknown member/);
    world.write(hermes, ticket('ticket-0002'));
    world.write(second, ticket('ticket-0003'));
    expect([...world.board.tickets.keys()]).toEqual(['ticket-0001', 'ticket-0002', 'ticket-0003']);
    expect(world.board.refused.size).toBe(0);
  });

  it('only confirms the chain of a project that was removed for good', () => {
    world.write(first, { admin: { project: { step: 'delete' } } });
    const { seq, hash } = world.access.deleted as NonNullable<AccessState['deleted']>;
    world.write(first, { admin: { project: { step: 'purge', refers: { seq, hash } } } });
    world.line = line(second, first);
    const card = signCard(world.projectId, second);
    refused(() => changeTo(second), /removed for good/);
    refused(() => world.write(second, { admin: { owner: true, card }, changes: [change('project.update', world.projectId, { name: 'x' })] }), /removed for good/);
    refused(() => world.write(thief, { admin: { owner: true, card } }), /keys of the owner/);
    world.write(second, { admin: { owner: true, card } });
    expect(world.access).toMatchObject({ purged: true, epoch: 1, owner: second.publicKeys });
    refused(() => world.write(second, { admin: { project: { step: 'restore' } } }), /removed for good/);
    refused(() => world.write(second, { admin: { owner: true, card } }), /Only the new key/);
  });

  it('needs a person who has confirmed the new key', () => {
    expect(() => changeTo(second)).toThrow(OwnerChangedError);
    // Not even an agreement of the old key helps
    refused(() => changeTo(first), /Only the new key/);
    refused(() => changeTo(hermes), /Only the new key/);
    world.line = line(second, first);
    changeTo(second);
  });

  it('may skip keys, but never goes back', () => {
    world.line = line(third, second, first);
    changeTo(second);
    changeTo(third);
    expect(world.access).toMatchObject({ epoch: 3, owner: third.publicKeys });
    for (const pair of [second, first, third]) refused(() => changeTo(pair), /Only the new key/);
    world = new World(first).start([HERMES]);
    world.line = line(third, second, first);
    changeTo(third);
    expect(world.access.owner).toEqual(third.publicKeys);
  });

  it('ends the assignments of whoever is left out', () => {
    world.line = line(second, first);
    refused(() => changeTo(second, [LAPTOP]), /need new keys as well/);
    changeTo(second, [RENEWED]);
    expect(world.ticket('ticket-0001').assignee).toBeNull();
  });

  it('goes on without a project key that is gone, if the owner names it', () => {
    world.line = line(second, first);
    const lost = (next: KeyPair, lostEpochs: readonly number[]): Entry => {
      const epoch = world.access.epoch + 1;
      const access = world.members([HERMES], epoch, world.access.members.some(({ agentId }) => agentId === LAPTOP.agentId) ? [LAPTOP.agentId] : [], next);
      const keys = Object.fromEntries(Object.entries(access.keys).filter(([place]) => !place.startsWith('1/')));
      return world.write(next, { epoch, changes: stateChanges(world.board), admin: { owner: true, card: signCard(world.projectId, next), access: { ...access, keys }, lostEpochs } });
    };
    refused(() => lost(second, [2]), /Only the key of an earlier epoch/);
    refused(() => lost(second, [0]), /Only the key of an earlier epoch/);
    lost(second, [1]);
    expect([...world.access.lostEpochs]).toEqual([1]);
    world.line = line(third, second, first);
    const epoch = 3;
    const access = world.members([HERMES], epoch, [], third);
    // Named once is enough
    world.write(third, { epoch, admin: { owner: true, card: signCard(world.projectId, third), access: { ...access, keys: Object.fromEntries(Object.entries(access.keys).filter(([place]) => !place.startsWith('1/'))) } } });
    expect(world.ticket('ticket-0001').texts['title']).toBe('ticket-0001');
  });

  it('reads a chain from its beginning, also one created by the new key', () => {
    world.line = line(second, first);
    changeTo(second);
    const read = (trusted: OwnerLine): AccessState => {
      const places = world.placeOf;
      let state = emptyAccess(world.projectId, trusted[0]);
      for (const { entry } of world.stored) state = applyAccess(state, entry, trusted, (id) => { const place = places(id); return place !== undefined && place.seq < entry.seq ? place : undefined; });
      return state;
    };
    expect(read(line(second, first)).owner).toEqual(second.publicKeys);
    // Without the line, the beginning is from a stranger
    expect(() => read(line(second))).toThrow(/unknown member/);
    const fresh = new World(second, line(second, first)).start();
    expect(fresh.access.owner).toEqual(second.publicKeys);
  });

  it('is possible for a deleted project', () => {
    world.write(first, { admin: { project: { step: 'delete' } } });
    world.line = line(second, first);
    changeTo(second);
    expect(world.access).toMatchObject({ epoch: 2 });
    expect(world.access.deleted).not.toBeNull();
  });
});

describe('a computer of the owner', () => {
  it('writes content, but decides nothing', () => {
    const world = new World(first).start([HERMES, LAPTOP]);
    world.write(laptop, { changes: [change('ticket.create', 'ticket-0001', { title: 'x' })] });
    expect(world.access.authors.get(keyId(laptop.publicKeys))).toMatchObject({ computer: true });
    expect(() => world.write(laptop, { admin: { access: world.members([LAPTOP]) } })).toThrow(/Only the owner/);
    // The mark is signed: an agent cannot be passed off as a computer
    const access = world.members([HERMES, LAPTOP]);
    const entry = signEntry(world.head, { projectId: world.projectId, epoch: 1, time: 1, operationId: 'operation', blocks: [], admin: { access } }, first);
    const forged = { ...entry, admin: { access: { ...access, members: access.members.map((member) => ({ ...member, computer: true as const })) } } };
    expect(() => applyAccess(world.access, forged, world.line, world.placeOf)).toThrow(/Signature/);
  });
});

describe('the server', () => {
  const ADMIN_KEY = 'a'.repeat(40);
  const admin = { 'X-Admin-Key': ADMIN_KEY };
  let db: AgentboardDB;
  let service: BoardService;
  let app: express.Express;
  let forge: SealedForge;
  const send = async (method: 'get' | 'post' | 'put', route: string, body?: object, headers: object = admin): ReturnType<typeof callServer> => callServer(app, method, route, headers, body);
  const changeTo = (next: KeyPair, before: KeyPair[], number: number): Record<string, unknown> => {
    const former = before.map(({ publicKeys }) => publicKeys);
    const vault = exampleVault(number);
    return { keys: next.publicKeys, line: signOwnerLine(next, former), approval: signOwnerChange(before[0] as KeyPair, next.publicKeys, former), vault, signature: sign('owner-vault', vault as unknown as Encodable, next.secretKeys) };
  };
  const entries = (): string => `/projects/${forge.projectId}/entries`;

  beforeEach(async () => {
    db = new AgentboardDB(':memory:');
    service = new BoardService(db);
    service.applyEnvironmentKeys({ admin: ADMIN_KEY });
    app = express();
    app.use(anyBody({ limit: 72 * 1024 * 1024 }));
    app.use('/api/e2e', createE2eRoutes(service));
    await send('put', '/owner', { keys: first.publicKeys });
    const vault = exampleVault(1);
    await send('put', '/owner/vault', { vault, signature: sign('owner-vault', vault as unknown as Encodable, first.secretKeys) });
    forge = new SealedForge(first);
    const creation = forge.creation([LAPTOP]);
    expect((await send('post', '/projects', creation)).status).toBe(200);
    forge.accept(creation);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it('exchanges owner, line and protected keys together', async () => {
    const change = changeTo(second, [first], 2);
    expect((await send('put', '/owner/change', change)).status).toBe(200);
    expect((await send('get', '/owner')).body).toEqual({ keys: second.publicKeys, line: change['line'] });
    expect((await send('get', '/owner/vault')).body).toEqual({ vault: change['vault'], signature: change['signature'] });
    expect(db.getBoardEvents().filter(({ kind }) => kind === 'owner_keys_changed')).toHaveLength(1);
    // The answer was lost
    expect((await send('put', '/owner/change', change)).status).toBe(200);
    expect(db.getBoardEvents().filter(({ kind }) => kind === 'owner_keys_changed')).toHaveLength(1);
    expect((await send('put', '/owner/change', changeTo(third, [second, first], 3))).status).toBe(200);
  });

  it('Zwei Aufteilungen mit verschiedenen Eigentümerschlüsseln: takes a longer line for the same key, but none that leaves out a known one', async () => {
    await send('put', '/owner/change', changeTo(second, [first], 2));
    expect((await send('put', '/owner/change', changeTo(second, [first, third], 3))).status).toBe(409);
    expect((await send('get', '/owner/vault')).body.vault.number).toBe(2);
    expect((await send('put', '/owner/change', changeTo(second, [third, first], 3))).status).toBe(200);
    expect(service.e2e.formerOwners().map(keyId)).toEqual([third, first].map(({ publicKeys }) => keyId(publicKeys)));
    // A project of the third key counts now
    const theirs = new SealedForge(third).creation([LAPTOP]);
    expect((await send('post', '/projects', theirs)).body.code).toBe('owner_changed');
  });

  it('changes nothing if anything is wrong', async () => {
    const good = changeTo(second, [first], 2);
    const [before, stored] = [(await send('get', '/owner')).body, service.ownerVault.read()];
    for (const [change, status] of [
      [{ ...good, approval: changeTo(second, [thief], 2)['approval'] }, 400],
      [{ ...good, line: null }, 400], [{ ...good, keys: third.publicKeys }, 400], [{ ...good, vault: null }, 400],
      [{ ...good, signature: changeTo(third, [first], 2)['signature'] }, 400], [{}, 400],
      [{ ...changeTo(second, [thief], 2), approval: signOwnerChange(first, second.publicKeys, [thief.publicKeys]) }, 409],
      [changeTo(second, [first], 1), 409],
    ] as const) expect((await send('put', '/owner/change', change)).status).toBe(status);
    expect((await send('put', '/owner/change', good, {})).status).toBe(401);
    vi.spyOn(db, 'setSetting').mockImplementation(() => { throw new Error('disk full'); });
    expect((await send('put', '/owner/change', good)).status).toBe(500);
    vi.restoreAllMocks();
    expect([(await send('get', '/owner')).body, service.ownerVault.read()]).toEqual([before, stored]);
  });

  it('takes only the change in projects of the old key', async () => {
    const early = forge.sign(first);
    await send('put', '/owner/change', changeTo(second, [first], 2));
    const answer = await send('post', entries(), early);
    expect([answer.status, answer.body.code]).toEqual([409, 'owner_changed']);
    expect((await send('post', entries(), forge.sign(laptop))).status).toBe(409);
    // The former key opens the project until then
    expect((await send('get', `${entries()}?after=0`)).body.keys).toMatchObject([{ recipient: keyId(first.publicKeys) }]);
    const trap = new SealedForge(first).creation([LAPTOP]);
    expect((await send('post', '/projects', trap)).body.code).toBe('owner_changed');
    forge.confirm(second);
    const agent = service.createAgent('Hermes');
    const change = forge.ownerChange([RENEWED]);
    expect((await send('post', entries(), change, { 'X-Api-Key': agent.apiKey })).status).toBe(404);
    expect((await send('post', entries(), change)).status).toBe(200);
    forge.accept(change);
    expect((await send('get', `${entries()}?after=0`)).body.keys).toHaveLength(2);
    // A person writes with the key of a computer, too
    const written = forge.sign(renewed);
    expect((await send('post', entries(), written)).status).toBe(200);
    forge.accept(written);
    expect((await send('post', entries(), forge.sign(first))).body.error).toMatch(/member/i);
    expect(new BoardService(db).e2e.list('person')).toHaveLength(1);
  });

  it('forgets keys that somebody else has stored', async () => {
    await send('put', '/owner/change', changeTo(second, [first], 2));
    const { ownerKeys, e2e, ownerVault } = service;
    ownerKeys.forget();
    expect([e2e.getOwner(), e2e.getOwnerLine(), ownerVault.read()]).toEqual([null, null, { vault: null }]);
    expect((await send('put', '/owner/change', changeTo(second, [first], 2))).status).toBe(409);
    expect((await send('put', '/owner', { keys: first.publicKeys })).status).toBe(200);
  });

  it('deletes a project directory nobody can follow any more, once there is an owner again', async () => {
    const stored = (keys: KeyPair): string => {
      const directory = { v: 1, owner: keyId(keys.publicKeys), version: 1, projects: {} };
      return JSON.stringify({ directory, signature: sign('project-directory', directory, keys.secretKeys) });
    };
    const { ownerKeys, e2e, directory } = service;
    for (const [keys, isKept] of [[third, false], [first, true], [second, true]] as const) {
      ownerKeys.forget();
      db.setSetting('e2e_project_directory', stored(keys));
      e2e.setOwner(second.publicKeys, signOwnerLine(second, [first.publicKeys]));
      expect(directory.read().directory !== null).toBe(isKept);
    }
    // Without a new owner nothing is touched
    db.setSetting('e2e_project_directory', stored(third));
    e2e.setOwner(second.publicKeys);
    expect(directory.read().directory).not.toBeNull();
    expect((await send('put', '/owner', { keys: second.publicKeys })).status).toBe(200);
  });

  it('takes a line together with the first owner, as after a loss of its data', () => {
    const fresh = new AgentboardDB(':memory:');
    const { e2e } = new BoardService(fresh);
    const line = signOwnerLine(second, [first.publicKeys]);
    expect(() => e2e.setOwner(third.publicKeys, line)).toThrow(/not signed/);
    e2e.setOwner(second.publicKeys, line);
    expect(e2e.formerOwners()).toEqual([first.publicKeys]);
    expect(e2e.setOwner(second.publicKeys)).toEqual(second.publicKeys);
    expect(e2e.formerOwners()).toEqual([first.publicKeys]);
    fresh.close();
  });
});
