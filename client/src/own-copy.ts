import { entryHash, isEntrySigned, type Entry } from '../../src/e2e/entry.js';
import { wrappedKeyHash, type WrappedKey } from '../../src/e2e/wrapped-key.js';
import { keyId } from '../../src/e2e/keys.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { RestoreProject } from '../../src/services/restore.js';
import { Chain } from './chain.js';
import { isRemoving } from './disputed.js';
import { Past } from './past.js';
import type { Workspace } from './project.js';
import { keysOf, openKeys } from './reading.js';

/** What the server says about a project, together with what this computer has. */
export interface Combined {
  readonly others: readonly StoredEntry[];
  /** Without anything that is here. */
  readonly missing: RestoreProject['missing'];
  /** The server lacks something that is here, although it was delivered. */
  readonly withheld: boolean;
}

const hashOf = ({ entry }: StoredEntry): string => entryHash(entry);
const byHash = (stored: readonly StoredEntry[]): Map<string, StoredEntry> => new Map(stored.map((each) => [hashOf(each), each]));

/** What an entry has here that `given` lacks, apart from what was deleted for good. */
const isLacking = (own: StoredEntry, given: StoredEntry | undefined, isGone: (id: string) => boolean): boolean => given === undefined
  || own.blocks.some((data, index) => data !== null && (given.blocks[index] ?? null) === null && !isGone(own.entry.blocks[index]?.id as string));

/**
 * The copy of this computer, checked entry by entry when it was made. A server
 * can confirm a delivery and still keep something back, and without a look at
 * the own copy, the owner would sign that it is gone.
 */
export class OwnCopy {
  private readonly entries: readonly Entry[];
  private readonly own: ReadonlyMap<string, StoredEntry>;
  /** Only for reading: a server that keeps one back must not hide what it belongs to. */
  readonly keys: readonly WrappedKey[];

  constructor(private readonly workspace: Workspace, private readonly id: string) {
    const { api, store, identity } = workspace;
    const past = new Past(id, api, store, identity);
    this.entries = store.entries(id);
    this.own = byHash([...this.entries, ...past.aside()].map((entry) => ({ entry, blocks: store.blocks(id, { entry }) })));
    this.keys = past.keys();
  }

  /** A damaged copy proves nothing against the server. */
  get isWhole(): boolean {
    const { chain, problem } = Chain.start(this.id, this.workspace.identity).extended(this.entries);
    return problem === undefined && chain.head.seq > 0;
  }

  /** Adds what the server does not show, also blocks and keys. For reading only: nothing is decided with it. */
  fill(counted: readonly StoredEntry[], others: readonly StoredEntry[], keys: readonly WrappedKey[]): { counted: StoredEntry[]; others: StoredEntry[]; keys: WrappedKey[] } {
    const known = new Set([...counted, ...others].map(hashOf));
    return { counted: counted.map((stored) => this.filled(stored)), others: [...others.map((stored) => this.filled(stored)), ...[...this.own].filter(([hash]) => !known.has(hash)).map(([, stored]) => stored)], keys: [...keys, ...this.keys] };
  }

  private filled(stored: StoredEntry): StoredEntry {
    if (!stored.blocks.includes(null)) return stored;
    const here = this.own.get(hashOf(stored));
    return here === undefined ? stored : { ...stored, blocks: stored.blocks.map((data, index) => data ?? here.blocks[index] ?? null) };
  }

  /** For a project the server cannot check. `given` is everything it has of it. */
  isWithheld(given: readonly StoredEntry[]): boolean {
    const { owner, former = [] } = this.workspace.identity;
    const known = byHash(given);
    const orders = given.filter(({ entry: { admin } }) => admin?.remove !== undefined || admin?.project?.step === 'purge').filter(({ entry }) => [owner, ...former].some((keys) => isEntrySigned(entry, keys)));
    const removed = new Set(orders.flatMap(({ entry }) => entry.admin?.remove?.blocks ?? []));
    const isPurged = orders.some(({ entry }) => entry.admin?.project?.step === 'purge');
    return [...this.own].some(([hash, own]) => isLacking(own, known.get(hash), (id) => isPurged || removed.has(id))) && this.isWhole;
  }

  /** Whether a key for one of these checked histories is here and opens something that nothing in `given` does. */
  isKeyLacking(others: readonly Chain[], given: readonly WrappedKey[]): boolean {
    if (!this.isWhole) return false;
    const { identity } = this.workspace;
    const there = openKeys(this.id, given, identity);
    // Only these are handed over, see `Past.deliver`
    const listed = new Set([...this.own.values()].flatMap(({ entry }) => Object.values(entry.admin?.access?.keys ?? {})));
    const own = this.keys.filter((key) => listed.has(wrappedKeyHash(key)));
    return others.some((chain) => !chain.access.purged && [...keysOf(chain, own, identity)].some(([epoch, keys]) => keys.some((key) => !(there.get(epoch) ?? []).some((other) => Buffer.from(other).equals(key)))));
  }

  /** `main` is checked, `others` is what the server keeps aside. */
  combine(chain: Chain, main: readonly StoredEntry[], others: readonly StoredEntry[], missing: RestoreProject['missing']): Combined {
    const { access, isOutdated } = chain;
    const given = byHash([...others, ...main]);
    const recipient = keyId(access.owner);
    const listed = new Set(this.keys.filter((key) => key.recipient === recipient && access.wrappedKeys.get(`${String(key.epoch)}/${recipient}`) === wrappedKeyHash(key)).map(({ epoch }) => epoch));
    const here = new Set([...this.own.values()].flatMap(({ entry, blocks }) => entry.blocks.flatMap(({ id }, index) => ((blocks[index] ?? null) === null ? [] : [id]))));
    // Another history of the current key may have removed it for good
    const orders = [...given.values()].filter(({ entry }) => isRemoving(entry) && isEntrySigned(entry, this.workspace.identity.owner));
    const removed = new Set(orders.flatMap(({ entry }) => entry.admin?.remove?.blocks ?? []));
    const isPurged = orders.some(({ entry }) => entry.admin?.project?.step === 'purge');
    if (isPurged) return { others, missing, withheld: false };
    const left = { blocks: missing.blocks.filter(({ id }) => removed.has(id) || !here.has(id)), epochs: missing.epochs.filter((epoch) => !listed.has(epoch)) };
    const lacking = [...this.own].filter(([hash, own]) => isLacking(own, given.get(hash), (id) => removed.has(id) || (!isOutdated && (access.purged || access.removed.has(id)))));
    const isLess = left.blocks.length < missing.blocks.length || left.epochs.length < missing.epochs.length;
    if ((lacking.length === 0 && !isLess) || !this.isWhole) return { others, missing, withheld: false };
    const mainHashes = new Set(main.map(hashOf));
    const added = new Map(lacking);
    return { others: [...others.filter((each) => !added.has(hashOf(each))), ...[...added].filter(([hash]) => !mainHashes.has(hash)).map(([, own]) => own)], missing: left, withheld: true };
  }
}
