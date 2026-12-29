import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { applyAccess, emptyAccess, type AccessState, type OwnerLine } from '../../../src/e2e/access.js';
import { entryHash, isCardSigned, NewerFormatError, parseCard, parseEntry, signCard, signEntry, type Access, type Admin, type BlockRef, type Entry, type Member } from '../../../src/e2e/entry.js';
import { generateKeyPair, keyId, type KeyPair } from '../../../src/e2e/keys.js';

const id = (): string => randomBytes(32).toString('hex');
const PROJECT = 'project-1';
let owner: KeyPair, newOwner: KeyPair, alice: KeyPair, bob: KeyPair, stranger: KeyPair;
let hermes: Member, iris: Member;
beforeAll(() => {
  [owner, newOwner, alice, bob, stranger] = Array.from({ length: 5 }, generateKeyPair) as [KeyPair, KeyPair, KeyPair, KeyPair, KeyPair];
  hermes = { agentId: 'hermes', name: 'Hermes', keys: alice.publicKeys };
  iris = { agentId: 'iris', name: 'Iris', keys: bob.publicKeys };
});

const refs = (count = 2): BlockRef[] => Array.from({ length: count }, () => ({ id: id(), hash: id() }));
const accessFor = (members: readonly Member[], epochs: readonly number[], by = owner, removed: readonly string[] = []): Access => ({
  members, removed, keys: Object.fromEntries(epochs.flatMap((epoch) => [by.publicKeys, ...members.map(({ keys }) => keys)].map((keys) => [`${String(epoch)}/${keyId(keys)}`, id()]))),
});

/** A project whose chain grows. Every entry also passes the parser, as on its way through the network. */
class Chain {
  state: AccessState;
  readonly entries: Entry[] = [];
  constructor(private readonly line: OwnerLine = [owner.publicKeys]) { this.state = emptyAccess(PROJECT, line[0]); }

  static with(admin: Partial<Admin> = {}, members: readonly Member[] = [hermes, iris]): Chain {
    const chain = new Chain();
    chain.add({ admin: { card: signCard(PROJECT, owner), access: accessFor(members, [1]), ...admin } });
    return chain;
  }

  placeOf = (wanted: string): { seq: number; index: number } | undefined => {
    for (const { seq, blocks } of this.entries) {
      const index = blocks.findIndex((block) => block.id === wanted);
      if (index >= 0) return { seq, index };
    }
    return undefined;
  };

  entry({ admin, blocks = admin === undefined || this.entries.length === 0 ? refs() : [], epoch = this.state.epoch, by = owner }: { admin?: Admin; blocks?: readonly BlockRef[]; epoch?: number; by?: KeyPair }): Entry {
    return signEntry(this.state.head, { projectId: PROJECT, epoch, time: 1000, operationId: id(), blocks, ...(admin === undefined ? {} : { admin }) }, by);
  }

  take(entry: Entry): this {
    const parsed = parseEntry(JSON.parse(JSON.stringify(entry)));
    expect(parsed).toEqual(entry);
    this.state = applyAccess(this.state, parsed, this.line, this.placeOf);
    this.entries.push(parsed);
    return this;
  }
  add(given: Parameters<Chain['entry']>[0]): this { return this.take(this.entry(given)); }
  /** The same with another line of owners. */
  as(line: OwnerLine): Chain { return Object.assign(new Chain(line), { state: this.state, entries: [...this.entries] }); }
}

const close = (number: number, more: Partial<NonNullable<Admin['close']>> = {}): NonNullable<Admin['close']> => ({ number, set: 'data-2', dropped: [], lost: [], ...more });
const changed = (epochs: readonly number[], members: readonly Member[] = [hermes]): Admin => ({ owner: true, card: signCard(PROJECT, newOwner), access: accessFor(members, epochs, newOwner, ['hermes', 'iris'].filter((name) => !members.some(({ agentId }) => agentId === name))) });

describe('chain', () => {
  it('starts with a card, members and content, and grows by signed entries', () => {
    const chain = Chain.with().add({ by: alice }).add({});
    expect(chain.state).toMatchObject({ epoch: 1, createdAt: 1000, head: { seq: 3 }, deleted: null, takeover: null });
    expect(chain.state.authors.get(keyId(alice.publicKeys))?.name).toBe('Hermes');
    expect(() => new Chain().add({ admin: { access: accessFor([], [1]) } })).toThrow('project card');
    expect(() => new Chain().add({ admin: { card: signCard(PROJECT, owner) } })).toThrow('starts with');
    expect(() => new Chain().add({ admin: { card: signCard(PROJECT, stranger), access: accessFor([], [1]) } })).toThrow('card is not signed');
    expect(() => new Chain().add({ admin: { card: signCard(PROJECT, owner, 3), access: accessFor([], [1]) } })).toThrow('card is not signed');
    expect(() => chain.add({ admin: { card: signCard(PROJECT, owner) } })).toThrow('project card');
    expect(() => new Chain().add({ by: stranger })).toThrow('unknown member');
  });

  it('refuses gaps, strangers, changes and other projects', () => {
    const chain = Chain.with();
    const next = chain.entry({ by: alice });
    expect(() => chain.take({ ...next, time: 1 })).toThrow('Signature');
    expect(() => chain.take({ ...next, blocks: [{ ...next.blocks[0] as BlockRef, hash: id() }, next.blocks[1] as BlockRef] })).toThrow('Signature');
    expect(() => chain.add({ by: stranger })).toThrow('unknown member');
    expect(() => chain.take({ ...next, projectId: 'project-2' })).toThrow('another project');
    expect(() => chain.add({ epoch: 2 })).toThrow('another epoch');
    const used = chain.entries[0]?.blocks as BlockRef[];
    expect(() => chain.add({ blocks: used, by: alice })).toThrow('already used');
    chain.take(next);
    expect(() => chain.take(next)).toThrow('missing or were changed');
  });

  it('never has two contents: other blocks give another hash', () => {
    const chain = Chain.with();
    const [first, second] = [chain.entry({ by: alice }), chain.entry({ by: alice })];
    expect(entryHash(first)).not.toBe(entryHash(second));
    expect(entryHash({ ...first, sig: second.sig })).not.toBe(entryHash(first));
  });
});

describe('members', () => {
  it('change only by the owner, and nobody disappears silently', () => {
    const chain = Chain.with();
    const without = accessFor([hermes], [2], owner, ['iris']);
    expect(() => chain.add({ admin: { access: accessFor([hermes, iris], [1]) }, by: alice })).toThrow('Only the owner');
    expect(() => chain.add({ admin: { access: { ...without, removed: [] } }, epoch: 2 })).toThrow('who was removed');
    expect(() => chain.add({ admin: { access: { ...without, removed: ['hermes', 'iris'] } }, epoch: 2 })).toThrow('Only former members');
    expect(() => chain.add({ admin: { access: accessFor([hermes], [1], owner, ['iris']) } })).toThrow('needs a new epoch');
    expect(() => chain.add({ admin: { access: accessFor([hermes, { ...iris, keys: hermes.keys }], [1]) } })).toThrow('listed twice');
    expect(() => chain.add({ admin: { access: { ...without, keys: {} } }, epoch: 2 })).toThrow('would not get');
    expect(() => chain.add({ admin: { access: accessFor([hermes], [2, 3], owner, ['iris']) }, epoch: 2 })).toThrow('later epoch');
    expect(() => chain.add({ admin: { access: without }, epoch: 3 })).toThrow('another epoch');
    expect(() => chain.add({ admin: { access: without }, epoch: 2, blocks: refs() })).toThrow('entry of its own');
    chain.add({ admin: { access: without }, epoch: 2 });
    expect(chain.state).toMatchObject({ epoch: 2, members: [hermes] });
    expect(() => chain.add({ by: bob })).toThrow('unknown member');
    const laptop: Member = { agentId: 'laptop', name: 'Laptop', keys: stranger.publicKeys, computer: true };
    expect(() => chain.add({ admin: { access: accessFor([hermes, laptop], [2]) } })).toThrow('earlier entries');
    chain.add({ admin: { access: accessFor([hermes, laptop], [1, 2]) } });
    expect(chain.state.authors.get(keyId(stranger.publicKeys))?.computer).toBe(true);
  });
});

describe('new owner keys', () => {
  it('come with a project card', () => {
    const { owner: isNew, access } = changed([1, 2], [hermes, iris]) as Required<Admin>;
    const chain = Chain.with().as([newOwner.publicKeys, owner.publicKeys]);
    expect(() => chain.add({ admin: { owner: isNew, access }, epoch: 2, by: newOwner })).toThrow('project card');
  });

  it('take over with all project keys', () => {
    const old = Chain.with();
    const chain = old.as([newOwner.publicKeys, owner.publicKeys]);
    expect(() => old.add({ admin: changed([1, 2]), epoch: 2, by: newOwner })).toThrow('compared their fingerprint');
    expect(() => chain.add({ admin: { ...changed([1, 2]), card: signCard(PROJECT, owner) }, epoch: 2, by: owner })).toThrow('Only the new key');
    expect(() => chain.add({ admin: changed([1, 2]), epoch: 2, by: alice })).toThrow('Only the new key');
    expect(() => chain.add({ admin: changed([2]), epoch: 2, by: newOwner })).toThrow('all project keys');
    expect(() => chain.add({ admin: changed([1]), epoch: 1, by: newOwner })).toThrow('another epoch');
    expect(() => chain.add({ admin: { owner: true, card: signCard(PROJECT, newOwner) }, epoch: 2, by: newOwner })).toThrow('need new members');
    expect(() => chain.add({ admin: { ...changed([2]), lostEpochs: [1] }, epoch: 2, by: newOwner })).toThrow('need new members');
    chain.add({ admin: changed([1, 2]), epoch: 2, by: newOwner });
    expect(chain.state.owner).toEqual(newOwner.publicKeys);
    expect(chain.state.border).toBe(0);
    expect(() => chain.add({ by: owner })).toThrow('unknown member');
  });

  it('write the board down again if a project key is lost', () => {
    const chain = Chain.with().as([newOwner.publicKeys, owner.publicKeys]);
    expect(() => chain.add({ admin: { ...changed([2]), lostEpochs: [2] }, blocks: refs(), epoch: 2, by: newOwner })).toThrow('earlier epoch');
    chain.add({ admin: { ...changed([2]), lostEpochs: [1] }, blocks: refs(), epoch: 2, by: newOwner });
    expect(chain.state).toMatchObject({ border: 2 });
    expect([...chain.state.lostEpochs]).toEqual([1]);
    expect(() => chain.add({ admin: { access: accessFor([hermes], [2], newOwner), lostEpochs: [1] }, by: newOwner })).toThrow('give up project keys');
  });
});

describe('deleting', () => {
  it('hides for everyone, comes back and goes for good only by the owner', () => {
    const chain = Chain.with();
    expect(() => chain.add({ admin: { project: { step: 'delete' }, rules: 2 }, by: alice })).toThrow('Only the owner');
    expect(() => chain.add({ admin: { project: { step: 'delete' } }, blocks: refs(), by: alice })).toThrow('entry of its own');
    expect(() => chain.add({ admin: { project: { step: 'restore' } } })).toThrow('not deleted');
    chain.add({ admin: { project: { step: 'delete' } }, by: alice });
    const first = chain.state.head;
    expect(() => chain.add({ admin: { project: { step: 'delete' } } })).toThrow('already deleted');
    expect(() => chain.add({ by: alice })).toThrow('project is deleted');
    expect(() => chain.add({ admin: { project: { step: 'restore' } }, by: alice })).toThrow('Only the owner');
    chain.add({ admin: { project: { step: 'restore' } } });
    expect(() => chain.add({ admin: { project: { step: 'purge', refers: first } } })).toThrow('Only deleted items');
    chain.add({ admin: { project: { step: 'delete' } } });
    expect(() => chain.add({ admin: { project: { step: 'purge', refers: first } } })).toThrow('in the meantime');
    expect(() => chain.add({ admin: { project: { step: 'purge', refers: { ...first, seq: chain.state.head.seq } } } })).toThrow('in the meantime');
    chain.add({ admin: { project: { step: 'purge', refers: chain.state.head } } });
    expect(chain.state.purged).toBe(true);
    expect(() => chain.add({ admin: { project: { step: 'restore' } } })).toThrow('removed for good');
    expect(() => chain.add({})).toThrow('removed for good');
    expect(() => chain.add({ admin: { takeover: { step: 'release' } } })).toThrow('removed for good');
    chain.add({ admin: { close: close(1) } });
    const after = chain.as([newOwner.publicKeys, owner.publicKeys]).add({ admin: { owner: true, card: signCard(PROJECT, newOwner) }, by: newOwner });
    expect(after.state).toMatchObject({ purged: true, epoch: 1 });
  });

  it('removes blocks and says once what counted before', () => {
    const chain = Chain.with().add({ by: alice, blocks: refs(4) }).add({ by: alice });
    const [, second, third] = chain.entries.map(({ blocks }) => blocks.map((block) => block.id)) as [string[], string[], string[]];
    const remove = (blocks: string[], rejected: number[] = []): { admin: Admin; blocks: BlockRef[] } => ({ admin: { remove: { blocks, rejected } }, blocks: refs() });
    expect(() => chain.add({ ...remove([second[1] as string]), by: alice })).toThrow('Only the owner');
    expect(() => chain.add({ ...remove([second[1] as string]), blocks: [] })).toThrow('what it removes');
    expect(() => chain.add(remove([second[0] as string]))).toThrow('head of an entry that counts');
    expect(() => chain.add(remove([second[1] as string], [4]))).toThrow('since the last decision');
    chain.add(remove([second[1] as string, ...third], [3]));
    expect(chain.state.border).toBe(3);
    expect([...chain.state.rejected]).toEqual([3]);
    expect(chain.state.removed.size).toBe(3);
    expect(() => chain.add(remove([second[1] as string]))).toThrow('already removed');
    // Judged once, never again
    expect(() => chain.add(remove([second[2] as string], [3]))).toThrow('since the last decision');
    chain.add({ by: alice, blocks: refs(4) });
    chain.add(remove([second[2] as string]));
    expect([...chain.state.rejected]).toEqual([3]);
  });

  it('accepts blocks of another history unseen, and never their use afterwards', () => {
    const chain = Chain.with();
    const [there] = refs();
    chain.add({ admin: { remove: { blocks: [there?.id as string], rejected: [] } }, blocks: refs() });
    expect(chain.state.removed.has(there?.id as string)).toBe(true);
    expect(() => chain.add({ by: alice, blocks: [there as BlockRef, ...refs().slice(1)] })).toThrow('already used');
  });

  it('can empty an entry that was rejected earlier', () => {
    const chain = Chain.with().add({ by: alice }).add({ by: alice });
    const [, second, third] = chain.entries.map(({ blocks }) => blocks.map((block) => block.id)) as [string[], string[], string[]];
    chain.add({ admin: { remove: { blocks: [third[1] as string], rejected: [2] } }, blocks: refs() });
    chain.add({ admin: { remove: { blocks: second, rejected: [] } }, blocks: refs() });
    expect(chain.state.removed.has(second[0] as string)).toBe(true);
  });
});

describe('takeover', () => {
  const start = (): Chain => Chain.with({ takeover: { step: 'start', source: 'readable' } });

  it('belongs to the owner until it is released, and then the old project can go', () => {
    const chain = start();
    expect(() => Chain.with({ takeover: { step: 'start', source: PROJECT } })).toThrow('names the readable project');
    expect(() => Chain.with({ takeover: { step: 'release' } })).toThrow('starts with');
    expect(() => chain.add({ by: alice })).toThrow('being taken over');
    expect(() => chain.add({ admin: { takeover: { step: 'start', source: 'readable' } } })).toThrow('together with the new project');
    expect(() => chain.add({ admin: { takeover: { step: 'delete-source', source: 'readable' } } })).toThrow('after the release');
    chain.add({}).add({ admin: { takeover: { step: 'release' } } }).add({ by: alice });
    expect(() => chain.add({ admin: { takeover: { step: 'reject' } } })).toThrow('No takeover is running');
    expect(() => chain.add({ admin: { takeover: { step: 'delete-source', source: 'other' } } })).toThrow('Only the readable project');
    chain.add({ admin: { takeover: { step: 'delete-source', source: 'readable' } } });
    expect(() => chain.add({ admin: { takeover: { step: 'delete-source', source: 'readable' } } })).toThrow('already deleted');
    expect(chain.state.takeover).toEqual({ source: 'readable', status: 'released', sourceDeleted: true });
  });

  it('hides the new project for good if it is rejected', () => {
    const chain = start().add({ admin: { takeover: { step: 'reject' } } });
    expect(chain.state).toMatchObject({ takeover: { status: 'rejected' }, deleted: { seq: 2 } });
    expect(() => chain.add({ admin: { project: { step: 'restore' } } })).toThrow('cannot be restored');
    const removed = start().add({ admin: { project: { step: 'delete' } } });
    removed.add({ admin: { project: { step: 'purge', refers: removed.state.head } } }).add({ admin: { takeover: { step: 'reject' } } });
    expect(removed.state).toMatchObject({ takeover: { status: 'rejected' }, deleted: { seq: 2 } });
    // Removed for good while it was running: the end of a restore ends it as well
    const closed = start().add({ admin: { project: { step: 'delete' } } });
    closed.add({ admin: { project: { step: 'purge', refers: closed.state.head } } }).add({ admin: { close: close(1) } });
    expect(closed.state.takeover?.status).toBe('rejected');
    const both = start();
    both.add({ admin: { close: close(1), access: accessFor([], [2]), project: { step: 'purge', refers: both.state.head } }, epoch: 2 });
    expect(both.state).toMatchObject({ takeover: { status: 'rejected' }, purged: true });
  });

  it('is interrupted or ended by a restore', () => {
    const chain = start();
    expect(() => chain.add({ admin: { close: close(1), access: accessFor([], [2]) }, blocks: refs(), epoch: 2 })).toThrow('needs the state');
    const interrupted = start().add({ admin: { close: close(1), access: accessFor([], [2]) }, epoch: 2 });
    expect(interrupted.state.takeover?.interrupted).toBe(true);
    expect(() => interrupted.add({ admin: { takeover: { step: 'release' } } })).toThrow('only be rejected');
    interrupted.add({ admin: { takeover: { step: 'reject' } } });
    const dropped = [{ number: 1, hash: id(), common: { seq: 1, hash: chain.state.head.hash } }];
    chain.add({ admin: { close: close(2, { dropped }), access: accessFor([], [2]) }, epoch: 2 });
    expect(chain.state).toMatchObject({ takeover: { status: 'rejected' }, deleted: { seq: 2 } });
  });
});

describe('end of a restore', () => {
  it('sets a border, and whoever is not back yet keeps the tickets', () => {
    const chain = Chain.with().add({ by: alice });
    const lost = chain.entries[1]?.blocks[1]?.id as string;
    const order = (number: number, more: Partial<Admin> = {}): Parameters<Chain['add']>[0] => ({ admin: { close: close(number, { lost: [lost] }), access: accessFor([hermes], [chain.state.epoch + 1]), ...more }, blocks: refs(), epoch: chain.state.epoch + 1 });
    expect(() => chain.add({ admin: { close: close(1) }, epoch: 2 })).toThrow('new members');
    expect(() => chain.add({ ...order(1), blocks: [] })).toThrow('state of the board');
    expect(() => chain.add(order(1, { project: { step: 'restore' } }))).toThrow('new members');
    expect(() => chain.add(order(0))).toThrow('must be higher');
    const common = { seq: 9, hash: id() };
    expect(() => chain.add(order(4, { close: close(4, { dropped: [{ number: 3, hash: id(), common }] }) }))).toThrow('earlier one');
    // A head can go as well here: the state of the board follows
    chain.add(order(1, { remove: { blocks: [chain.entries[1]?.blocks[0]?.id as string], rejected: [2] }, lostEpochs: [1] }));
    expect(chain.state).toMatchObject({ border: 3, closing: { number: 1, seq: 3 }, epoch: 2 });
    expect([chain.state.away, chain.state.rejected, chain.state.lost]).toEqual([new Set(['iris']), new Set([2]), new Set([lost])]);
    expect(() => chain.add(order(1))).toThrow('must be higher');
    chain.add({ admin: { access: accessFor([hermes, iris], [2]) } });
    expect(chain.state.away.size).toBe(0);
    chain.add(order(2)).add({ admin: { access: accessFor([hermes], [3], owner, ['iris']) } });
    expect(chain.state.away.size).toBe(0);
  });

  it('can carry out that the project was deleted for good', () => {
    const chain = Chain.with();
    chain.add({ admin: { close: close(1), access: accessFor([], [2]), project: { step: 'purge', refers: chain.state.head } }, epoch: 2 });
    expect(chain.state).toMatchObject({ purged: true, deleted: { seq: 2 }, border: 0 });
  });
});

describe('versions', () => {
  it('of the board rules only rise', () => {
    const chain = Chain.with().add({ admin: { rules: 2 } });
    expect(chain.state.rules).toBe(2);
    expect(() => chain.add({ admin: { rules: 2 } })).toThrow('only rise');
    expect(() => chain.add({ admin: { rules: 3 }, by: alice })).toThrow('Only the owner');
  });

  it('newer than this one are named, never taken for manipulation', () => {
    const entry = Chain.with().entries[0] as Entry;
    expect(() => parseEntry({ ...entry, format: 3 })).toThrow(NewerFormatError);
    expect(() => parseEntry({ ...entry, format: 'x' })).toThrow('Malformed');
    expect(new NewerFormatError(3, true).message).toContain('Update agentboard-client');
    const card = parseCard(JSON.parse(JSON.stringify(signCard(PROJECT, owner, 3))));
    expect([isCardSigned(card, PROJECT, owner.publicKeys), isCardSigned(card, 'project-2', owner.publicKeys), isCardSigned(card, PROJECT, stranger.publicKeys), isCardSigned({ ...card, format: 4 }, PROJECT, owner.publicKeys)]).toEqual([true, false, false, false]);
  });
});

describe('structure', () => {
  it('is checked completely', () => {
    const chain = Chain.with();
    const entry = chain.entry({ by: alice });
    const [block] = entry.blocks as [BlockRef];
    const wrong: object[] = [
      { seq: -1 }, { prev: 'x' }, { projectId: '' }, { operationId: 'x'.repeat(201) }, { author: 'x' }, { blocks: 1 }, { blocks: [block] }, { blocks: [block, block] }, { blocks: [block, { ...block, id: 'x' }] }, { blocks: [] },
      { admin: null }, { admin: [] }, { admin: {} }, { admin: { unknown: 1 } }, { admin: { owner: false } }, { admin: { rules: 1.5 } }, { admin: { lostEpochs: [2, 1] } },
      { admin: { remove: { blocks: [block.id, block.id], rejected: [] } } }, { admin: { remove: { blocks: ['x'], rejected: [] } } },
      { admin: { project: { step: 'x' } } }, { admin: { takeover: { step: 'x' } } },
      { admin: { access: { members: [{ ...hermes, computer: false }], keys: {}, removed: [] } } }, { admin: { access: { members: [], keys: { 'x/1': id() }, removed: [] } } },
    ];
    for (const change of wrong) expect(() => parseEntry({ ...entry, ...change }), JSON.stringify(change)).toThrow('Malformed');
    expect(() => parseEntry(null)).toThrow('Malformed');
    // What nobody has signed is not dropped without a word
    for (const change of [
      { note: 'x' }, { admin: { lostEpochs: [] } }, { admin: { project: { step: 'delete', refers: { seq: 1, hash: 'a'.repeat(64) } } } }, { admin: { takeover: { step: 'release', source: 'x' } } },
      { admin: { remove: { blocks: [], rejected: [], note: 'x' } } },
    ]) expect(() => parseEntry({ ...entry, ...change }), JSON.stringify(change)).toThrow('Malformed');
  });
});
