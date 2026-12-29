import { applyAccess, emptyAccess, type AccessState, type PlaceOf } from '../../src/e2e/access.js';
import { blockHash, SEALED_BLOCK_SIZE } from '../../src/e2e/block.js';
import { E2eError } from '../../src/e2e/encoding.js';
import { parseEntry, type ChainHead, type Entry } from '../../src/e2e/entry.js';
import { openEntry, type Step } from '../../src/e2e/history.js';
import { keyId } from '../../src/e2e/keys.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { Identity } from './store.js';

/** An entry as it comes from outside, without a look at its blocks. */
export const entryIn = (given: unknown): Entry => parseEntry((given as { entry?: unknown } | null | undefined)?.entry);

/** Every block has to be the one that was signed. */
export function withBlocks(entry: Entry, given: unknown): StoredEntry {
  const { blocks } = given as { blocks?: unknown };
  const isWhole = Array.isArray(blocks) && blocks.length === entry.blocks.length
    && blocks.every((data: unknown, index) => data === null || (data instanceof Uint8Array && data.length === SEALED_BLOCK_SIZE && blockHash(data) === entry.blocks[index]?.hash));
  if (!isWhole) throw new E2eError('Its blocks are not the ones that were signed');
  return { entry, blocks: blocks as (Buffer | null)[] };
}
export const parseStored = (given: unknown): StoredEntry => withBlocks(entryIn(given), given);

/** Entries that were checked one by one, with the access state after each. Never changes: `with` returns a longer one. */
export class Chain {
  private constructor(
    readonly projectId: string, private readonly identity: Identity,
    readonly entries: readonly Entry[], readonly states: readonly AccessState[], private readonly places: ReadonlyMap<string, { readonly seq: number; readonly index: number }>, private readonly operations: ReadonlySet<string>,
  ) {}

  static start(projectId: string, identity: Identity): Chain { return new Chain(projectId, identity, [], [], new Map(), new Set()); }

  get access(): AccessState { return this.states.at(-1) ?? emptyAccess(this.projectId, this.identity.owner); }
  get head(): ChainHead { return this.access.head; }
  readonly placeOf: PlaceOf = (id) => this.places.get(id);

  /** `refuse` gets the first entry that is not valid. */
  with(added: readonly Entry[], refuse: (entry: Entry, error: unknown) => never = (_, error) => { throw error; }): Chain {
    const { chain, problem } = this.extended(added);
    if (problem !== undefined) refuse(problem.entry, problem.error);
    return chain;
  }

  /** As far as these entries are valid. `problem` is the first one that is not. */
  extended(added: readonly Entry[]): { readonly chain: Chain; readonly problem?: { readonly entry: Entry; readonly error: unknown } } {
    const { owner, former = [] } = this.identity;
    const places = new Map(this.places);
    const operations = new Set(this.operations);
    const states = [...this.states];
    let { access } = this;
    const ended = (): Chain => new Chain(this.projectId, this.identity, [...this.entries, ...added.slice(0, states.length - this.states.length)], states, places, operations);
    for (const entry of added) {
      try {
        // The server refuses it as well, so such a history could never go on
        if (operations.has(entry.operationId)) throw new E2eError('An operation is there twice');
        access = applyAccess(access, entry, [owner, ...former], (id) => places.get(id));
      } catch (error) {
        return { chain: ended(), problem: { entry, error } };
      }
      states.push(access);
      operations.add(entry.operationId);
      entry.blocks.forEach(({ id }, index) => { places.set(id, { seq: entry.seq, index }); });
    }
    return { chain: ended() };
  }

  /** The same history, only up to this entry. */
  until(seq: number): Chain {
    if (seq >= this.entries.length) return this;
    const entries = this.entries.slice(0, seq);
    return new Chain(this.projectId, this.identity, entries, this.states.slice(0, seq), new Map([...this.places].filter(([, place]) => place.seq <= seq)), new Set(entries.map(({ operationId }) => operationId)));
  }

  /** Entries of a former key count only up to the change to the current one. */
  get isOutdated(): boolean { return keyId(this.access.owner) !== keyId(this.identity.owner); }

  /** Blocks that may be missing: nobody has to explain them any more. */
  isExplained(id: string): boolean {
    const { purged, removed, lost } = this.access;
    return purged || removed.has(id) || lost.has(id);
  }

  steps(blocksOf: (entry: Entry, hash: string) => readonly (Buffer | null)[], keys: ReadonlyMap<number, Uint8Array>, from = 0): Step[] {
    return this.entries.slice(from).map((entry, index) => {
      const access = this.states[from + index] as AccessState;
      return { ...openEntry({ entry, blocks: blocksOf(entry, access.head.hash) }, keys.get(entry.epoch)), access };
    });
  }
}
