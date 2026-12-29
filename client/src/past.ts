import { fileHashOf } from '../../src/e2e/attachments.js';
import { applyEntry, emptyBoard, parseContents, ticketIdOf, type BoardState } from '../../src/e2e/board.js';
import { entryHash, parseEntry, type ChainChange, type ChainEntry, type ChainHead } from '../../src/e2e/chain.js';
import { openText, unwrapProjectKey, wrappedKeyHash, type WrappedKey } from '../../src/e2e/envelope.js';
import { keyId, type KeyPair } from '../../src/e2e/keys.js';
import { isOwnerChange } from '../../src/e2e/owner-change.js';
import { closingOf, purgedIn } from '../../src/e2e/restore.js';
import { type Api, ServerError } from './api.js';
import { Files } from './files.js';
import { TamperError } from './project.js';
import { route } from './route.js';
import { projectPath, type Identity, type LocalEntry, type Store } from './store.js';

/** What is known about a project besides its checked entries. */
interface Known {
  /** The server has named this entry, but it never arrived here. */
  readonly named?: ChainHead;
  /** A person has compared this entry with the display of the owner. */
  readonly confirmed?: ChainHead;
  /** What was sent last, to do it once. */
  readonly delivered?: string;
}

/** One change of a history that does not count, decrypted. */
export interface ChangeView {
  readonly seq: number; readonly time: string; readonly author: string; readonly kind: string;
  readonly objectId: string; readonly ticketId: string | null; readonly texts: Readonly<Record<string, string>>; readonly values: Readonly<Record<string, unknown>>;
}

const PART = 3 * 1024 * 1024;
const same = (a: ChainEntry | undefined, b: ChainEntry | undefined): boolean => a !== undefined && b !== undefined && entryHash(a) === entryHash(b);

/** Number of entries both histories start with. */
export function commonOf(a: readonly ChainEntry[], b: readonly ChainEntry[]): number {
  let low = 0;
  let high = Math.min(a.length, b.length);
  // Each entry names the hash of the one before
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (same(a[middle - 1], b[middle - 1])) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * Whether the owner has decided that the history of the server goes on instead of
 * the own one. Both have to be checked already. Without a newer closing entry, or
 * if it does not name one that is known here, the server could be going back.
 */
export function isDecided(own: readonly ChainEntry[], server: readonly ChainEntry[]): boolean {
  const common = commonOf(own, server);
  const surplus = own.slice(common);
  const next = server.slice(common);
  const highest = Math.max(0, ...own.map((entry) => closingOf(entry)?.number ?? 0));
  const closings = next.flatMap((entry) => closingOf(entry) ?? []);
  if (surplus.length === 0 || !closings.some(({ number }) => number > highest)) return false;
  const known = surplus.filter((entry) => closingOf(entry) !== undefined);
  if (known.length === 0) {
    // The owner may have had to confirm the project with new keys first
    const first = next.find((entry) => !isOwnerChange(entry));
    return first !== undefined && closingOf(first) !== undefined;
  }
  const last = own[common - 1];
  return known.every((entry) => closings.some(({ dropped }) => dropped.some(({ hash, common: head }) => hash === entryHash(entry) && head.seq === common && last !== undefined && head.hash === entryHash(last))));
}

/** Checks entries as a client does and decrypts what can be decrypted with these keys. */
export function readHistory(projectId: string, entries: readonly LocalEntry[], keys: readonly WrappedKey[], identity: Identity): { state: BoardState; changes: ChangeView[] } {
  const state = entries.reduce((before, { entry, contents }) => applyEntry(before, entry, contents, identity.owner, identity.former), emptyBoard(projectId, identity.owner));
  return { state, changes: readChanges(projectId, entries, state, keys, identity) };
}

const pairsOf = (identity: Identity): Map<string, KeyPair> => new Map([identity.keys, ...identity.formerKeys ?? []].map((pair) => [keyId(pair.publicKeys), pair]));

/** A damaged key in another history must not hide the rest of it. */
export function opens(projectId: string, key: WrappedKey, identity: Identity): boolean {
  const pair = pairsOf(identity).get(key.recipient);
  try {
    return pair !== undefined && unwrapProjectKey(key, projectId, key.epoch, pair).length > 0;
  } catch {
    return false;
  }
}

/** `state` is the one after the last of these entries. */
export function readChanges(projectId: string, entries: readonly LocalEntry[], state: BoardState, keys: readonly WrappedKey[], identity: Identity): ChangeView[] {
  const pairs = new Map([identity.keys, ...identity.formerKeys ?? []].map((pair) => [keyId(pair.publicKeys), pair]));
  const listed = new Set(state.wrappedKeys.values());
  const opened = new Map(keys.flatMap((key): [number, Uint8Array][] => {
    const pair = pairs.get(key.recipient);
    return pair === undefined || !listed.has(wrappedKeyHash(key)) ? [] : [[key.epoch, unwrapProjectKey(key, projectId, key.epoch, pair)]];
  }));
  return entries.flatMap(({ entry, contents }) => entry.changes.map((change, index): ChangeView => {
    const objectType = change.kind === 'draft.screenshot' ? 'screenshot' : change.kind.split('.')[0] as string;
    const texts = Object.entries(contents[index]?.sealed ?? {}).map(([field, envelope]) => {
      const key = opened.get(envelope.epoch);
      const author = state.authors.get(envelope.author);
      try {
        return [field, openText(envelope, { projectId, objectType, objectId: change.objectId, field }, key as Uint8Array, (author as { keys: Identity['owner'] }).keys)];
      } catch {
        return [field, '⚠'];
      }
    });
    return {
      seq: entry.seq, time: new Date(entry.time).toISOString(), author: state.authors.get(entry.author)?.name ?? '', kind: change.kind, objectId: change.objectId, ticketId: ticketIdOf(change),
      texts: Object.fromEntries(texts) as Record<string, string>, values: Object.fromEntries(Object.entries(contents[index]?.plain ?? {}).map(([field, { value }]) => [field, value])),
    };
  }));
}

/** `length` entries of a history can be checked, and `state` is the one after them. */
interface Reached { readonly state: BoardState; readonly length: number; readonly isWhole: boolean }

/**
 * Checks each entry once, however many histories share it. `main` is checked
 * already. The result says how far a history from its first entry on is valid.
 */
export function checkTips(projectId: string, all: readonly LocalEntry[], main: readonly LocalEntry[], identity: Identity): (entries: readonly LocalEntry[]) => Reached {
  const children = new Map<string, number>();
  for (const { entry } of all) children.set(entry.prev, (children.get(entry.prev) ?? 0) + 1);
  // Only where histories part: a state for every entry would need too much memory
  const forks = new Map<string, Reached>();
  const tip = main.at(-1);
  const last = tip === undefined ? undefined : entryHash(tip.entry);
  const start: Reached = { state: emptyBoard(projectId, identity.owner), length: 0, isWhole: true };
  const go = (from: Reached, { entry, contents }: LocalEntry): Reached => {
    let next: Reached = { ...from, isWhole: false };
    if (from.isWhole) {
      try {
        next = { state: applyEntry(from.state, entry, contents, identity.owner, identity.former), length: from.length + 1, isWhole: true };
      } catch {
        // Everything after it is invalid as well
      }
    }
    const hash = entryHash(entry);
    if (hash === last || (children.get(hash) ?? 0) > 1) forks.set(hash, next);
    return next;
  };
  main.reduce(go, start);
  return (entries) => {
    if (entries[0]?.entry.seq !== 1) return start;
    let at = entries.length;
    while (at > 0 && !forks.has(entries[at]?.entry.prev ?? '')) at--;
    return entries.slice(at).reduce(go, at === 0 ? start : forks.get((entries[at] as LocalEntry).entry.prev) as Reached);
  };
}

/**
 * What a client keeps of a project besides the history that counts: project keys,
 * entries the owner has decided against, and a state it was only told about.
 */
export class Past {
  constructor(private readonly id: string, private readonly api: Api, private readonly store: Store, private readonly identity: Identity) {}

  private name(kind: 'known' | 'keys' | 'aside'): string { return projectPath(this.id, `${kind}.json`); }
  private get known(): Known { return (this.store.read(this.name('known')) ?? {}) as Known; }
  private note(change: Known): void { this.store.write(this.name('known'), { ...this.known, ...change }); }

  keys(): WrappedKey[] { return (this.store.read(this.name('keys')) ?? []) as WrappedKey[]; }
  aside(): LocalEntry[] { return (this.store.read(this.name('aside')) ?? []) as LocalEntry[]; }

  /** Keys that signed member lists name. After a restore of the server, only clients may have them. */
  addKeys(state: BoardState, given: readonly WrappedKey[]): void {
    const known = this.keys();
    const hashes = new Set(known.map(wrappedKeyHash));
    const listed = new Set(state.wrappedKeys.values());
    const added = given.filter((key) => { const hash = wrappedKeyHash(key); return listed.has(hash) && !hashes.has(hash); });
    if (added.length > 0 && !state.purged) this.store.write(this.name('keys'), [...known, ...added]);
  }

  /** With `isKeeping`, the project still belongs to earlier keys of the owner, and nobody has confirmed the deletion yet. */
  removePurged(tickets: ReadonlySet<string>, isAll: boolean, isKeeping: boolean): void {
    if (isAll && !isKeeping) this.store.remove(this.name('keys'));
    const aside = this.aside();
    if (aside.length === 0) return;
    this.store.write(this.name('aside'), aside.map(({ entry, contents }) => ({ entry, contents: contents.map((content, index) => {
      const change = entry.changes[index] as ChainChange;
      return (isAll && change.kind !== 'members.update') || tickets.has(ticketIdOf(change) ?? '') ? null : content;
    }) })));
  }

  // ---- A state that was only named ----

  get isNamed(): boolean { return this.known.named !== undefined; }

  /** Loading ended before this entry arrived. */
  named(head: ChainHead): void {
    if (head.seq > (this.known.named?.seq ?? 0)) this.note({ named: { seq: head.seq, hash: head.hash } });
  }

  /** The person has read number and hash from the display of the owner. */
  confirm(head: ChainHead): void { this.note({ confirmed: head }); }

  /** Throws if a history does not have what the server has named before. */
  checkNamed(chain: readonly ChainEntry[]): void {
    const { named, confirmed } = this.known;
    if (named === undefined) return;
    const entry = chain[named.seq - 1];
    const isThere = entry !== undefined && entryHash(entry) === named.hash;
    const last = chain.filter((each) => closingOf(each) !== undefined).at(-1);
    if (!isThere && !(last !== undefined && confirmed?.seq === last.seq - 1 && confirmed.hash === last.prev)) {
      throw new TamperError(`it named entry ${String(named.seq)} of project ${this.id} before and does not have it any more. If the owner has restored a backup, a person runs "agentboard-client confirm-restore ${this.id}" in a terminal and compares the accepted entry with the owner`);
    }
    this.note({ named: undefined, confirmed: undefined } as unknown as Known);
  }

  // ---- Another history on the server ----

  /** The signed entries of the server, without contents. For this, check access is enough. */
  async serverChain(): Promise<ChainEntry[]> {
    let state = emptyBoard(this.id, this.identity.owner);
    const chain: ChainEntry[] = [];
    for (;;) {
      const { entries, head } = await this.api.call<{ entries: LocalEntry[]; head: ChainHead }>('GET', route`/restore/projects/${this.id}/chain?after=${state.head.seq}`);
      for (const { entry: given, contents } of entries) {
        const entry = parseEntry(given);
        state = applyEntry(state, entry, parseContents(entry, contents), this.identity.owner, this.identity.former);
        chain.push(entry);
      }
      if (entries.length === 0 || state.head.seq >= head.seq) break;
    }
    // Entries of a former key count only up to the transition to the current one
    if (keyId(state.owner) !== keyId(this.identity.owner)) throw new TamperError('it shows a history that still belongs to earlier keys of the owner');
    return chain;
  }

  /**
   * How many of the own entries still count, or null if the difference is not
   * explained. Then the owner gets the own history and can decide about both.
   * `server` are its checked entries, also if this copy is only shorter: whatever
   * they delete for good has to go here as well.
   */
  async explain(own: readonly ChainEntry[]): Promise<{ kept: number | null; server: readonly ChainEntry[] } | null> {
    let server: ChainEntry[];
    try {
      server = await this.serverChain();
    } catch {
      // Perhaps the history of the server still belongs to former keys. The owner has to see both all the same
      await this.deliver('unchecked').catch(() => undefined);
      return null;
    }
    const isExplained = isDecided(own, server);
    const surplus = own.slice(commonOf(own, server));
    const { tickets, project } = purgedIn(surplus);
    const last = server.at(-1);
    if (surplus.length > 0 && (!isExplained || project || tickets.size > 0)) await this.deliver(last === undefined ? '' : entryHash(last)).catch(() => undefined);
    if (isExplained) return { kept: own.length - surplus.length, server };
    return surplus.length === 0 ? { kept: null, server } : null;
  }

  /** Puts everything after `seq` aside. Nothing is lost, and nothing of it is sent again by itself. */
  putAside(seq: number): LocalEntry[] {
    const removed = this.store.shorten(this.id, seq, (surplus) => { this.store.write(this.name('aside'), [...this.aside(), ...surplus]); });
    const named = this.known.named?.hash;
    if (removed.some(({ entry }) => entryHash(entry) === named)) this.note({ named: undefined } as unknown as Known);
    return removed;
  }

  /** Changes the owner has decided against. Who still needs one makes it again, under the own name. */
  lostChanges(): ChangeView[] {
    const aside = this.aside();
    const known = new Map([...aside, ...this.store.entries(this.id)].map((local) => [entryHash(local.entry), local]));
    const parents = new Set(aside.map(({ entry }) => entry.prev));
    const hashes = new Set(aside.map(({ entry }) => entryHash(entry)));
    const lost = new Map<string, ChangeView[]>();
    for (const tip of aside.filter(({ entry }) => !parents.has(entryHash(entry)))) {
      const history: LocalEntry[] = [];
      for (let next: LocalEntry | undefined = tip; next !== undefined; next = known.get(next.entry.prev)) history.unshift(next);
      const { changes } = readHistory(this.id, history, this.keys(), this.identity);
      for (const { entry } of history) if (hashes.has(entryHash(entry))) lost.set(entryHash(entry), changes.filter(({ seq }) => seq === entry.seq));
    }
    return [...lost.values()].flat().filter(({ kind }) => kind !== 'members.update' && kind !== 'restore.close').sort((a, b) => a.seq - b.seq);
  }

  // ---- For the server ----

  /** Sends the whole copy with everything put aside. The server keeps what it does not know. */
  async deliver(to = ''): Promise<void> {
    const all = [...this.store.entries(this.id), ...this.aside()];
    const last = all.at(-1);
    if (last === undefined) return;
    const delivered = `${String(all.length)}/${entryHash(last.entry)}/${to}`;
    if (to !== '' && this.known.delivered === delivered) return;
    const send = async (body: object): Promise<string[]> => (await this.api.call<{ wanted: string[] }>('POST', route`/restore/projects/${this.id}/entries`, body)).wanted;
    let part: LocalEntry[] = [];
    let size = 0;
    for (const local of all) {
      const { length } = JSON.stringify(local);
      if (part.length > 0 && size + length > PART) {
        await send({ entries: part });
        [part, size] = [[], 0];
      }
      part.push(local);
      size += length;
    }
    // The keys come with the last entries, when all lists that name them are there
    const listed = new Set(all.flatMap(({ contents }) => contents.flatMap((content) => Object.values(content?.list?.keys ?? {}))));
    const wanted = new Set(await send({ entries: part, keys: this.keys().filter((key) => listed.has(wrappedKeyHash(key))) }));
    const files = all.flatMap(({ entry }) => entry.changes).flatMap((change) => { const hash = fileHashOf(change); return hash === undefined || !wanted.has(hash) ? [] : [[change.parentId as string, hash] as const]; });
    const local = new Files(this.id, this.api, this.store);
    for (const [ticketId, hash] of new Map(files.map((file) => [file.join('/'), file])).values()) {
      const envelope = local.find(ticketId, hash);
      if (envelope !== undefined) await send({ files: [envelope] });
    }
    this.note({ delivered });
  }
}

/** An agent whose projects are gone: perhaps the server was restored, and the owner wants to know what is known here. */
export async function reportBack(api: Api, projects: readonly string[], copyOf: (id: string) => { readonly past: Past; readonly entries: readonly ChainEntry[]; adopt: () => Promise<void> }): Promise<void> {
  const claims = projects.flatMap((id) => {
    try {
      const last = copyOf(id).entries.at(-1);
      return last === undefined ? [] : [{ id, seq: last.seq, hash: entryHash(last) }];
    } catch {
      // A damaged copy is reported on its own, and must not stop the others
      return [];
    }
  });
  try {
    await api.call('PUT', '/restore/claims', { projects: claims });
    const { set, checks } = await api.call<{ set: string; checks: { id: string; open: boolean }[] }>('GET', '/restore');
    for (const { id } of checks.filter((check) => claims.some((claim) => claim.id === check.id))) {
      const copy = copyOf(id);
      await copy.past.deliver(set);
      await copy.adopt();
    }
  } catch (error) {
    if (!(error instanceof ServerError)) throw error;
  }
}
