import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import express from 'express';
import { anyBody } from '../../../src/api/middleware/json-bodies.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { applyEntry, emptyBoard } from '../../../src/e2e/board.js';
import { parseEntry } from '../../../src/e2e/chain.js';
import type { Encodable } from '../../../src/e2e/encoding.js';
import { generateKeyPair, keyId, sign, type KeyPair } from '../../../src/e2e/keys.js';
import type { Member } from '../../../src/e2e/membership.js';
import { formerOwners, isOutdated, OwnerChangedError, signOwnerChange, signOwnerLine } from '../../../src/e2e/owner-change.js';
import { BoardService } from '../../../src/services/board.service.js';
import { exampleVault } from './example-vault.js';
import { Forge, type Submission, type Wish } from './forge.js';
import { callServer, SealedForge } from './sealed-forge.js';

const [first, second, third, hermes, laptop, thief] = Array.from({ length: 6 }, () => generateKeyPair()) as [KeyPair, KeyPair, KeyPair, KeyPair, KeyPair, KeyPair];
const HERMES: Member = { agentId: 'agent-hermes', name: 'Hermes', keys: hermes.publicKeys };
const LAPTOP: Member = { agentId: 'laptop-0001', name: 'Laptop', keys: laptop.publicKeys, computer: true };
const ticket = (id: string, values: Wish['values'] = {}): Wish => ({ kind: 'ticket.create', id, texts: { title: id }, values });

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
  let forge: Forge;
  const refused = (submission: Submission, reason: RegExp): void => {
    const before = forge.state;
    expect(() => forge.accept(submission)).toThrow(reason);
    expect(forge.state).toBe(before);
  };
  beforeEach(() => {
    forge = new Forge(first);
    forge.accept(forge.creation([HERMES, LAPTOP]));
    forge.do(hermes, ticket('ticket-0001', { assignee: HERMES.agentId }));
  });

  it('ends what the old key may do, and keeps its history readable', () => {
    forge.confirm(second);
    expect(isOutdated(forge.state, forge.owner.publicKeys)).toBe(true);
    forge.accept(forge.ownerChange([HERMES]));
    expect(isOutdated(forge.state, forge.owner.publicKeys)).toBe(false);
    expect(forge.state).toMatchObject({ epoch: 2, owner: second.publicKeys });
    expect(forge.state.authors.get(keyId(first.publicKeys))).toMatchObject({ agentId: null });
    refused(forge.sign(first, [ticket('ticket-0002')]), /not a member|member/i);
    refused(forge.sign(first, [{ kind: 'members.update', members: [HERMES] }], { epoch: 3 }), /member/i);
    refused(forge.sign(laptop, [ticket('ticket-0002')]), /member/i);
    forge.do(hermes, ticket('ticket-0002'));
    forge.do(second, ticket('ticket-0003'));
  });

  it('only confirms the chain of a project that was removed for good', () => {
    forge.do(first, { kind: 'project.delete' });
    const { seq, hash } = forge.state.deleted as NonNullable<typeof forge.state.deleted>;
    forge.do(first, { kind: 'project.purge', refers: { seq, hash } });
    forge.confirm(second);
    refused(forge.ownerChange([HERMES]), /removed for good/);
    refused(forge.sign(second, [{ kind: 'owner.change' }, { kind: 'project.update' }]), /removed for good/);
    refused(forge.sign(thief, [{ kind: 'owner.change' }]), /new ones|keys of the owner/);
    forge.accept(forge.sign(second, [{ kind: 'owner.change' }]));
    expect(forge.state).toMatchObject({ purged: true, epoch: 1, owner: second.publicKeys });
    refused(forge.sign(second, [{ kind: 'project.restore' }]), /removed for good/);
    // Not a second time, and never without the new list while there is content
    refused(forge.sign(second, [{ kind: 'owner.change' }]), /./);
  });

  it('needs a person who has confirmed the new key', () => {
    forge.confirm(second);
    const change = forge.ownerChange([HERMES]);
    Object.assign(forge, { owner: first, former: [] });
    expect(() => forge.accept(change)).toThrow(OwnerChangedError);
    // Not even an agreement of the old key helps
    refused(forge.ownerChange([HERMES], [], 2, first), /Only the new key/);
    refused(forge.ownerChange([HERMES], [], 2, hermes), /Only the new key/);
    forge.confirm(second);
    forge.accept(change);
  });

  it('may skip keys, but never goes back', () => {
    forge.confirm(second);
    const skipped = forge.ownerChange([HERMES]);
    forge.confirm(third);
    const earlier = forge.state;
    forge.accept(skipped);
    forge.accept(forge.ownerChange([HERMES]));
    expect(forge.state).toMatchObject({ epoch: 3, owner: third.publicKeys });
    refused(forge.ownerChange([HERMES], [], 4, second), /Only the new key/);
    refused(forge.ownerChange([HERMES], [], 4, first), /Only the new key/);
    refused(forge.ownerChange([HERMES], [], 4, third), /Only the new key/);
    forge.state = earlier;
    forge.accept(forge.ownerChange([HERMES]));
    expect(forge.state.owner).toEqual(third.publicKeys);
  });

  it('is complete or refused', () => {
    forge.confirm(second);
    const epochs = [1];
    const list: Wish = { kind: 'members.update', members: [HERMES], allKeysFor: { keys: second.publicKeys, epochs } };
    const change: Wish = { kind: 'owner.change', bare: true };
    refused(forge.sign(second, [change]), /new member list in the same entry/);
    refused(forge.sign(second, [list, change], { epoch: 2 }), /member list/i);
    refused(forge.ownerChange([HERMES], [ticket('ticket-0002')]), /and nothing else/);
    refused(forge.ownerChange([HERMES, LAPTOP], [], 1), /new epoch/);
    refused(forge.sign(second, [change, { kind: 'members.update', members: [HERMES] }], { epoch: 2 }), /not get all project keys/);
    refused(forge.ownerChange([LAPTOP]), /assign/i);
    forge.accept(forge.ownerChange([LAPTOP], [{ kind: 'ticket.update', id: 'ticket-0001', values: { assignee: null } }]));
    expect(forge.state.tickets.get('ticket-0001')?.assignee).toBeNull();
  });

  it('goes on without a project key that is gone, if the owner names it', () => {
    forge.confirm(second);
    refused(forge.changeWithout([1], [HERMES], [2]), /Only the key of an earlier epoch/);
    refused(forge.changeWithout([1], [HERMES], [0]), /Only the key of an earlier epoch/);
    const change = forge.changeWithout([1], [HERMES]);
    expect(parseEntry(change.entry)).toEqual(change.entry);
    for (const epochs of [[], ['1'], 1]) expect(() => parseEntry({ ...change.entry, changes: [{ ...change.entry.changes[0], epochs }] })).toThrow(/Malformed/);
    expect(() => parseEntry({ ...change.entry, changes: [{ ...change.entry.changes[1], epochs: [1] }] })).toThrow(/Malformed/);
    // It is part of what is signed
    refused({ ...change, entry: { ...change.entry, changes: change.entry.changes.map(({ epochs: _, ...rest }) => rest) } }, /Signature/);
    forge.accept(change);
    expect([...forge.state.lostEpochs]).toEqual([1]);
    forge.confirm(third);
    forge.accept(forge.changeWithout([1], [HERMES], [1]));
  });

  it('reads a chain from its beginning, also one created by the new key', () => {
    forge = new Forge(first);
    const chain = [forge.creation([HERMES])];
    forge.accept(chain[0] as Submission);
    forge.confirm(second);
    const change = forge.ownerChange([HERMES]);
    let state = emptyBoard(forge.projectId, second.publicKeys);
    for (const { entry, contents } of [chain[0] as Submission, change]) state = applyEntry(state, entry, contents, second.publicKeys, [first.publicKeys]);
    expect(state.owner).toEqual(second.publicKeys);
    // Without the line, the beginning is from a stranger
    const [{ entry, contents }] = chain as [Submission];
    expect(() => applyEntry(emptyBoard(forge.projectId, second.publicKeys), entry, contents, second.publicKeys)).toThrow();
    const fresh = new Forge(second);
    fresh.former = [first.publicKeys];
    fresh.accept(fresh.creation());
    expect(fresh.state.owner).toEqual(second.publicKeys);
  });

  it('is possible for a deleted project', () => {
    forge.do(first, { kind: 'project.delete' });
    forge.confirm(second);
    forge.accept(forge.ownerChange([HERMES]));
    expect(forge.state).toMatchObject({ epoch: 2 });
    expect(forge.state.deleted).not.toBeNull();
  });
});

describe('a computer of the owner', () => {
  it('writes content, but decides nothing and gets no tickets', () => {
    const forge = new Forge(first);
    forge.accept(forge.creation([HERMES, LAPTOP]));
    forge.do(laptop, ticket('ticket-0001'));
    expect(forge.state.authors.get(keyId(laptop.publicKeys))).toMatchObject({ computer: true });
    expect(() => forge.do(laptop, { kind: 'members.update', members: [LAPTOP] })).toThrow(/Only the owner/);
    expect(() => forge.do(first, { kind: 'ticket.update', id: 'ticket-0001', values: { assignee: LAPTOP.agentId } })).toThrow(/assigned to members/);
    // The mark is signed: an agent cannot be passed off as a computer
    const { entry, contents } = forge.sign(first, [{ kind: 'members.update', members: [HERMES, LAPTOP] }]);
    const list = contents[0]?.list;
    expect(() => forge.accept({ entry, contents: [{ list: { ...list, members: list?.members.map((member) => ({ ...member, computer: true })) } as never }] })).toThrow();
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
    const change = forge.ownerChange([LAPTOP]);
    expect((await send('post', entries(), change, { 'X-Api-Key': agent.apiKey })).status).toBe(404);
    expect((await send('post', entries(), change)).status).toBe(200);
    forge.accept(change);
    expect((await send('get', `${entries()}?after=0`)).body.keys).toHaveLength(2);
    // A person writes with the key of a computer, too
    const written = forge.sign(laptop);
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
