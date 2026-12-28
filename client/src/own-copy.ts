import { parseContents, ticketIdOf, type BoardState } from '../../src/e2e/board.js';
import { entryHash, isEntrySigned } from '../../src/e2e/chain.js';
import { isContentOf } from '../../src/e2e/content.js';
import { wrappedKeyHash, type WrappedKey } from '../../src/e2e/envelope.js';
import { keyId } from '../../src/e2e/keys.js';
import { isOutdated } from '../../src/e2e/owner-change.js';
import { purgedIn } from '../../src/e2e/restore.js';
import type { RestoreProject } from '../../src/services/restore.js';
import { Files } from './files.js';
import { Past, readHistory } from './past.js';
import type { Workspace } from './project.js';
import type { LocalEntry } from './store.js';

/** What the server says about a project, together with what this computer has. */
export interface Combined {
  readonly others: readonly LocalEntry[];
  /** Without anything that is here. */
  readonly missing: RestoreProject['missing'];
  /** The server lacks something that is here, although it was delivered. */
  readonly withheld: boolean;
}

const hashOf = ({ entry }: LocalEntry): string => entryHash(entry);

/** Whether the content of a change is there and is what was signed, whatever form it was sent in. */
function isThere({ entry, contents }: LocalEntry, index: number): boolean {
  try {
    const content = parseContents(entry, contents)[index];
    return content !== null && content !== undefined && isContentOf(entry, index, content);
  } catch {
    return false;
  }
}

/** What an entry has here that `given` lacks, apart from what was deleted for good. */
function isLacking(own: LocalEntry, given: LocalEntry | undefined, purged: ReturnType<typeof purgedIn>): boolean {
  return given === undefined || own.entry.changes.some((change, index) => {
    const isPurged = change.kind !== 'members.update' && (purged.project || purged.tickets.has(ticketIdOf(change) ?? ''));
    const isEmpty = Object.keys({ ...change.sealed, ...change.plain }).length === 0;
    return !isPurged && !isEmpty && !isThere(given, index) && isThere(own, index);
  });
}

/**
 * The copy of this computer, checked entry by entry when it was made. A server
 * can confirm a delivery and still keep something back, and without a look at
 * the own copy, the owner would sign that it is gone.
 */
export class OwnCopy {
  private readonly entries: readonly LocalEntry[];
  private readonly aside: readonly LocalEntry[];
  /** Only for reading: a server that keeps one back must not hide what it belongs to. */
  readonly keys: readonly WrappedKey[];

  constructor(private readonly workspace: Workspace, private readonly id: string) {
    const { api, store, identity } = workspace;
    const past = new Past(id, api, store, identity);
    this.entries = store.entries(id);
    this.aside = past.aside();
    this.keys = past.keys();
  }

  /** A damaged copy proves nothing against the server. */
  get isWhole(): boolean {
    try {
      return readHistory(this.id, this.entries, [], this.workspace.identity).state.head.seq > 0;
    } catch {
      return false;
    }
  }

  /** Adds what the server does not show, also contents and keys. For reading only: nothing is decided with it. */
  fill(counted: readonly LocalEntry[], others: readonly LocalEntry[], keys: readonly WrappedKey[]): { counted: LocalEntry[]; others: LocalEntry[]; keys: WrappedKey[] } {
    const own = new Map([...this.entries, ...this.aside].map((local) => [hashOf(local), local]));
    const known = new Set([...counted, ...others].map(hashOf));
    const filled = (local: LocalEntry): LocalEntry => {
      const here = own.get(hashOf(local));
      return here === undefined ? local : { ...local, contents: local.contents.map((content, index) => content ?? here.contents[index] ?? null) };
    };
    return { counted: counted.map(filled), others: [...others.map(filled), ...[...own.values()].filter((local) => !known.has(hashOf(local)))], keys: [...keys, ...this.keys] };
  }

  /** For a project the server cannot check. `given` is everything it has of it. */
  isWithheld(given: readonly LocalEntry[]): boolean {
    const { owner, former = [] } = this.workspace.identity;
    const known = new Map(given.map((local) => [hashOf(local), local]));
    const purged = purgedIn(given.map(({ entry }) => entry).filter((entry) => [owner, ...former].some((keys) => isEntrySigned(entry, keys))));
    return [...this.entries, ...this.aside].some((own) => isLacking(own, known.get(hashOf(own)), purged)) && this.isWhole;
  }

  /** `main` is checked and belongs to `state`, `others` is what the server keeps aside. */
  combine(main: readonly LocalEntry[], state: BoardState, others: readonly LocalEntry[], missing: RestoreProject['missing']): Combined {
    const { api, store, identity } = this.workspace;
    const purged = purgedIn(isOutdated(state, identity.owner) ? [] : main.map(({ entry }) => entry));
    const given = new Map([...others, ...main].map((local) => [hashOf(local), local]));
    const files = new Files(this.id, api, store);
    const recipient = keyId(state.owner);
    const listed = new Set(this.keys.filter((key) => key.recipient === recipient && state.wrappedKeys.get(`${String(key.epoch)}/${recipient}`) === wrappedKeyHash(key)).map(({ epoch }) => epoch));
    const own = new Map([...this.entries, ...this.aside].map((local) => [hashOf(local), local]));
    const left = {
      contents: missing.contents.filter(({ seq, index }) => (main[seq - 1]?.contents[index] ?? own.get(main[seq - 1] === undefined ? '' : hashOf(main[seq - 1] as LocalEntry))?.contents[index] ?? null) === null),
      files: missing.files.filter(({ ticketId, hash }) => files.find(ticketId, hash) === undefined),
      epochs: missing.epochs.filter((epoch) => !listed.has(epoch)),
    };
    const lacking = [...own.values()].filter((local) => isLacking(local, given.get(hashOf(local)), purged));
    const isLess = left.contents.length < missing.contents.length || left.files.length < missing.files.length || left.epochs.length < missing.epochs.length;
    if ((lacking.length === 0 && !isLess) || !this.isWhole) return { others, missing, withheld: false };
    const mainHashes = new Set(main.map(hashOf));
    const added = new Map(lacking.map((local) => [hashOf(local), local]));
    return {
      others: [...others.filter((local) => !added.has(hashOf(local))), ...[...added.values()].filter((local) => !mainHashes.has(hashOf(local)))],
      missing: left, withheld: true,
    };
  }
}
