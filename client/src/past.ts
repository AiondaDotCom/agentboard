import type { AccessState } from '../../src/e2e/access.js';
import type { BoardState } from '../../src/e2e/board.js';
import { entryHash, isEntrySigned, parseEntry, type ChainHead, type Entry } from '../../src/e2e/entry.js';
import { keyId } from '../../src/e2e/keys.js';
import { wrappedKeyHash, type WrappedKey } from '../../src/e2e/wrapped-key.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { type Api, ServerError } from './api.js';
import { Chain, parseStored } from './chain.js';
import { TamperError } from './project.js';
import { blocksOfTickets, isPurgedIn, openAny, openKeys, readHistory, type ChangeView } from './reading.js';
import { route } from './route.js';
import { OtherCopyError, projectPath, type Identity, type Store } from './store.js';

/** What is known about a project besides its checked entries. */
interface Known {
  /** The server has named these entries, but they never arrived here. */
  readonly named?: readonly ChainHead[];
  /** The closing entry for which this copy has given up its own history, until it is here. */
  readonly awaited?: ChainHead & { readonly number: number; readonly first: string };
  /** A person has compared this entry with the display of the owner. */
  readonly confirmed?: ChainHead;
  /** What was sent last, to do it once. */
  readonly delivered?: string;
}

const HOLDS_BACK = 'it holds back entries';
const PART = 3 * 1024 * 1024;
const same = (a: Entry | undefined, b: Entry | undefined): boolean => a !== undefined && b !== undefined && entryHash(a) === entryHash(b);

/** Number of entries both histories start with. */
export function commonOf(a: readonly Entry[], b: readonly Entry[]): number {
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
 * `earlier` are entries the owner has decided against before: a closing number never comes back.
 */
export function isDecided(own: readonly Entry[], server: readonly Entry[], earlier: readonly Entry[] = []): boolean {
  const common = commonOf(own, server);
  const surplus = own.slice(common);
  const next = server.slice(common);
  const highest = [...own, ...earlier].reduce((most, { admin }) => Math.max(most, admin?.close?.number ?? 0), 0);
  const closings = next.flatMap(({ admin }) => admin?.close ?? []);
  if (surplus.length === 0 || !closings.some(({ number }) => number > highest)) return false;
  const known = surplus.filter(({ admin }) => admin?.close !== undefined);
  if (known.length === 0) {
    // The owner may have had to confirm the project with new keys first
    const first = next.find(({ admin }) => admin?.owner !== true);
    return first?.admin?.close !== undefined;
  }
  const last = own[common - 1];
  return known.every((entry) => closings.some(({ dropped }) => dropped.some(({ number, hash, common: head }) => hash === entryHash(entry) && number === entry.admin?.close?.number && head.seq === common && last !== undefined && head.hash === entryHash(last))));
}

/**
 * Checks each entry once, however many histories share it. `main` is checked
 * already. The result says how far a history from its first entry on is valid.
 */
export function checkTips(all: readonly Entry[], main: Chain): (entries: readonly Entry[]) => Chain {
  const children = new Map<string, number>();
  for (const { prev } of all) children.set(prev, (children.get(prev) ?? 0) + 1);
  // Only where histories part: a state for every entry would need too much memory
  const forks = new Map<string, { readonly chain: Chain; readonly isWhole: boolean }>([['', { chain: main.until(0), isWhole: true }]]);
  main.states.forEach(({ head: { seq, hash } }, index) => {
    if (index === main.states.length - 1 || (children.get(hash) ?? 0) > 1) forks.set(hash, { chain: main.until(seq), isWhole: true });
  });
  return (entries) => {
    let at = entries.length;
    while (at > 0 && !forks.has(entries[at]?.prev ?? '-')) at--;
    let reached = forks.get(entries[at]?.prev ?? '-');
    // Its beginning is not there
    if (reached === undefined || entries.length === 0) return main.until(0);
    let part: Entry[] = [];
    const go = (): void => {
      const before = reached as NonNullable<typeof reached>;
      const { chain, problem } = before.isWhole ? before.chain.extended(part) : { ...before, problem: undefined };
      reached = { chain, isWhole: before.isWhole && problem === undefined };
      part = [];
    };
    for (const entry of entries.slice(at)) {
      part.push(entry);
      const hash = entryHash(entry);
      if ((children.get(hash) ?? 0) <= 1) continue;
      go();
      forks.set(hash, reached);
    }
    go();
    return reached.chain;
  };
}

/** Everything the server has of the history that goes on there, also while the project is locked. */
export async function serverEntries(api: Api, id: string): Promise<{ entries: StoredEntry[]; keys: WrappedKey[] }> {
  const entries: StoredEntry[] = [];
  const keys: WrappedKey[] = [];
  const heads: ChainHead[] = [];
  for (;;) {
    const { entries: given, keys: more, head } = await api.call<{ entries: unknown[]; keys: WrappedKey[]; head: ChainHead }>('GET', route`/projects/${id}/entries?after=${entries.length}`);
    keys.push(...more);
    entries.push(...given.map(parseStored));
    heads.push(head);
    const last = entries.at(-1);
    if (entries.length === head.seq && (last === undefined ? '' : entryHash(last.entry)) === head.hash) {
      // Every page counts: a later one must not name less
      if (heads.every(({ seq, hash }) => seq === 0 || (seq <= entries.length && entryHash((entries[seq - 1] as StoredEntry).entry) === hash))) return { entries, keys };
      throw new TamperError(HOLDS_BACK);
    }
    if (given.length === 0 || entries.length >= head.seq) throw new TamperError(HOLDS_BACK);
  }
}

/** What the server keeps aside, and everything of a project it cannot check. */
export async function serverAside(api: Api, id: string): Promise<{ entries: StoredEntry[]; keys: WrappedKey[] }> {
  const [entries, keys]: [StoredEntry[], WrappedKey[]] = [[], []];
  for (let from: number | null = 0; from !== null;) {
    const answer: { entries: unknown[]; keys: WrappedKey[]; next: number | null } = await api.call('GET', route`/restore/projects/${id}/aside?from=${from}`);
    entries.push(...answer.entries.map(parseStored));
    keys.push(...answer.keys);
    from = answer.next;
  }
  return { entries, keys };
}

/** Requests of a sensible size. */
function* inParts(entries: Iterable<StoredEntry>): Generator<StoredEntry[]> {
  let part: StoredEntry[] = [];
  let size = 0;
  for (const stored of entries) {
    const length = JSON.stringify(stored.entry).length + stored.blocks.reduce((sum, data) => sum + (data?.length ?? 0), 0);
    if (part.length > 0 && size + length > PART) {
      yield part;
      [part, size] = [[], 0];
    }
    part.push(stored);
    size += length;
  }
  if (part.length > 0) yield part;
}

/**
 * What a client keeps of a project besides the history that counts: project keys,
 * entries the owner has decided against, and a state it was only told about.
 */
export class Past {
  constructor(private readonly id: string, private readonly api: Api, private readonly store: Store, private readonly identity: Identity) {}

  private name(kind: 'known' | 'keys' | 'aside'): string { return projectPath(this.id, `${kind}.json`); }
  private get known(): Known { return (this.store.read(this.name('known')) ?? {}) as Known; }
  /** Undefined removes. */
  private note(change: (known: Known) => { readonly [K in keyof Known]: Known[K] | undefined }, isDurable = true): void { this.store.update(this.id, this.name('known'), (known) => ({ ...known as Known | undefined, ...change((known ?? {}) as Known) }), isDurable); }

  keys(): WrappedKey[] { return (this.store.read(this.name('keys')) ?? []) as WrappedKey[]; }
  /** Their blocks are where those of all entries are. */
  aside(): Entry[] { return (this.store.read(this.name('aside')) ?? []) as Entry[]; }

  /** Keys that signed member lists name. After a restore of the server, only clients may have them. */
  addKeys(state: AccessState, given: readonly WrappedKey[]): void {
    if (given.length === 0) return;
    if (state.purged) return;
    const listed = new Set(state.wrappedKeys.values());
    const missingIn = (known: readonly WrappedKey[]): WrappedKey[] => {
      const hashes = new Set(known.map(wrappedKeyHash));
      return given.filter((key) => { const hash = wrappedKeyHash(key); return listed.has(hash) && !hashes.has(hash); });
    };
    if (missingIn(this.keys()).length === 0) return;
    this.store.update(this.id, this.name('keys'), (before) => { const known = (before ?? []) as WrappedKey[]; return [...known, ...missingIn(known)]; });
  }

  /** The project was deleted for good. */
  removeAll(): void {
    this.store.remove(this.name('keys'));
    this.store.removeAllBlocks(this.id);
  }

  /** Content of tickets that are deleted for good goes from the other histories as well: no order there names it. */
  removeTickets(board: BoardState): void {
    const aside = this.aside().filter(({ blocks }) => blocks.length > 0);
    if (aside.length === 0) return;
    const keys = openKeys(this.id, this.keys(), this.identity);
    const gone = new Set(aside.flatMap((entry) => blocksOfTickets(openAny({ entry, blocks: this.store.blocks(this.id, { entry }) }, keys))
      .flatMap(([block, ticket]) => (isPurgedIn(board, ticket) ? [block] : []))));
    if (gone.size > 0) this.store.removeBlocks(this.id, aside, (id) => gone.has(id));
  }

  /**
   * The blocks with content of one ticket in other histories, `given` by the server. Only entries of the
   * owner or of somebody the owner has made a member there: anybody can write one that names foreign blocks.
   * A member can do that as well, so what another entry has for anything else stays.
   */
  blocksOfTicket(id: string, given: readonly StoredEntry[], keys: readonly WrappedKey[], { authors }: Pick<AccessState, 'authors'>): string[] {
    const owners = [this.identity.owner, ...[...authors.values()].filter(({ agentId }) => agentId === null).map((author) => author.keys)];
    const listed = given.filter(({ entry }) => owners.some((owner) => isEntrySigned(entry, owner))).flatMap(({ entry }) => entry.admin?.access?.members ?? []);
    const writers = new Map([...owners, ...[...authors.values(), ...listed].map((author) => author.keys)].map((each) => [keyId(each), each]));
    const isGenuine = ({ entry }: StoredEntry): boolean => { const writer = writers.get(entry.author); return writer !== undefined && isEntrySigned(entry, writer); };
    const every = openKeys(this.id, [...keys, ...this.keys()], this.identity);
    const there = new Set(given.map(({ entry }) => entryHash(entry)));
    const own = this.aside().map((entry) => ({ entry, blocks: this.store.blocks(this.id, { entry }) }));
    // The server and this copy can each have other parts of the same entry
    const blocksIn = new Map<string, { readonly all: readonly string[]; readonly ofTicket: Set<string> }>();
    for (const stored of [...given, ...own].filter(isGenuine)) {
      const hash = entryHash(stored.entry);
      const { ofTicket } = blocksIn.get(hash) ?? { ofTicket: new Set<string>() };
      for (const [block, ticket] of blocksOfTickets(openAny(stored, every))) if (ticket === id) ofTicket.add(block);
      blocksIn.set(hash, { all: stored.entry.blocks.map((block) => block.id), ofTicket });
    }
    const needed = new Set([...blocksIn.values()].flatMap(({ all, ofTicket }) => all.filter((block) => !ofTicket.has(block))));
    return [...blocksIn].flatMap(([hash, { ofTicket }]) => (there.has(hash) ? [...ofTicket].filter((block) => !needed.has(block)) : []));
  }

  // ---- A state that was only named ----

  get isNamed(): boolean { return (this.known.named ?? []).length > 0; }
  /** Every entry a history has to have. Taken before a request, see `checkNamed`. */
  expected(): ReadonlySet<string> { const { named = [], awaited } = this.known; return new Set([...named, ...awaited === undefined ? [] : [awaited]].map(({ hash }) => hash)); }

  /** Said before the entry is here, whatever happens then. Without waiting for the disk: only if the whole computer stops, it can be forgotten. */
  named(head: ChainHead): void {
    const isIn = ({ named = [] }: Known): boolean => named.some(({ seq, hash }) => seq === head.seq && hash === head.hash);
    if (!isIn(this.known)) this.note((known) => ({ named: isIn(known) ? known.named : [...known.named ?? [], { seq: head.seq, hash: head.hash }] }), false);
  }

  /** The person has read number and hash from the display of the owner. */
  confirm(head: ChainHead): void { this.note(() => ({ confirmed: head })); }

  /**
   * Throws if a history does not have what the server has named before. Returns what was looked for, see `settleNamed`.
   * `before` is what was expected when it was asked for: another program can have heard of more since, and an
   * answer that was on its way already cannot have that. Then it has to be asked for again.
   */
  checkNamed({ states, entries }: Pick<Chain, 'states' | 'entries'>, before: ReadonlySet<string> = this.expected()): Known {
    const { known } = this;
    const { named = [], awaited, confirmed } = known;
    const closings = entries.filter(({ admin }) => admin?.close !== undefined);
    const last = closings.at(-1);
    const isHere = ({ seq, hash }: ChainHead): boolean => states[seq - 1]?.head.hash === hash;
    // The owner may have decided again since. A history with another beginning cannot name this one
    const isReplaced = ({ hash, number, first }: NonNullable<typeof awaited>): boolean => closings.some(({ admin }) => {
      const close = admin?.close;
      return close !== undefined && close.number > number && (first !== entryHash(entries[0] as Entry) || close.dropped.some((other) => other.hash === hash && other.number === number));
    });
    const absent: ChainHead[] = [...named.filter((head) => !isHere(head)), ...awaited === undefined || isHere(awaited) || isReplaced(awaited) ? [] : [awaited]];
    const missing = absent.find(({ hash }) => before.has(hash)) ?? absent[0];
    if (missing !== undefined && !(last !== undefined && confirmed?.seq === last.seq - 1 && confirmed.hash === last.prev)) {
      if (!before.has(missing.hash)) throw new OtherCopyError(this.id);
      throw new TamperError(`it named entry ${String(missing.seq)} of project ${this.id} before and does not have it any more. If the owner has restored a backup, a person runs "agentboard-client confirm-restore ${this.id}" in a terminal and compares the accepted entry with the owner`);
    }
    return known;
  }

  /** Everything `checkNamed` has looked for is in the copy now. What another program has added since stays. */
  settleNamed(checked: Known): void {
    const { named = [], awaited, confirmed } = checked;
    if (named.length === 0 && awaited === undefined && confirmed === undefined) return;
    const left = <T extends ChainHead>(head: T | undefined, done: ChainHead | undefined): T | undefined => (head?.hash === done?.hash ? undefined : head);
    this.note((known) => {
      const others = (known.named ?? []).filter(({ hash }) => !named.some((head) => head.hash === hash));
      return { named: others.length === 0 ? undefined : others, awaited: left(known.awaited, awaited), confirmed: left(known.confirmed, confirmed) };
    }, false);
  }

  /** This copy is about to give up its own history for the one of the server. If that never arrives, it still knows why. */
  awaitDecision({ entries }: Chain): void {
    const closing = entries.filter(({ admin }) => admin?.close !== undefined).at(-1);
    if (closing !== undefined) this.note(() => ({ awaited: { seq: closing.seq, hash: entryHash(closing), number: closing.admin?.close?.number as number, first: entryHash(entries[0] as Entry) } }));
  }

  // ---- Another history on the server ----

  /** The signed entries of the server, without their blocks. For this, check access is enough. */
  async serverChain(): Promise<Chain> {
    let chain = Chain.start(this.id, this.identity);
    const heads: ChainHead[] = [];
    for (;;) {
      const { entries, head } = await this.api.call<{ entries: unknown[]; head: ChainHead }>('GET', route`/restore/projects/${this.id}/chain?after=${chain.head.seq}`);
      chain = chain.with(entries.map(parseEntry));
      heads.push(head);
      if (chain.head.seq === head.seq && chain.head.hash === head.hash) break;
      if (entries.length === 0 || chain.head.seq >= head.seq) throw new TamperError(HOLDS_BACK);
    }
    // Not remembered: until the owner has decided, this history can still be given up
    if (heads.some(({ seq, hash }) => seq > 0 && chain.states[seq - 1]?.head.hash !== hash)) throw new TamperError(HOLDS_BACK);
    // Entries of a former key count only up to the transition to the current one
    if (chain.isOutdated) throw new TamperError('it shows a history that still belongs to earlier keys of the owner');
    return chain;
  }

  /**
   * How many of the own entries still count, or null if the difference is not
   * explained. Then the owner gets the own history and can decide about both.
   * `server` are its checked entries, also if this copy is only shorter: whatever
   * they delete for good has to go here as well.
   */
  async explain(own: Chain): Promise<{ kept: number | null; server: Chain } | null> {
    let server: Chain;
    try {
      server = await this.serverChain();
    } catch {
      // Perhaps the history of the server still belongs to former keys. The owner has to see both all the same
      await this.deliver('unchecked').catch(() => undefined);
      return null;
    }
    const isExplained = isDecided(own.entries, server.entries, this.aside());
    const surplus = own.entries.slice(commonOf(own.entries, server.entries));
    const isRemoving = surplus.some(({ admin }) => admin?.remove !== undefined || admin?.project?.step === 'purge');
    if (surplus.length > 0 && (!isExplained || isRemoving)) await this.deliver(server.head.hash).catch(() => undefined);
    if (isExplained) return { kept: own.entries.length - surplus.length, server };
    return surplus.length === 0 ? { kept: null, server } : null;
  }

  /** Puts everything after `seq` aside. Nothing is lost, and nothing of it is sent again by itself. `head` is the end of the own history as it was looked at. */
  putAside(seq: number, head?: ChainHead): Entry[] {
    const removed = this.store.shorten(this.id, seq, (surplus) => { this.store.write(this.name('aside'), [...this.aside(), ...surplus]); }, head);
    const hashes = new Set(removed.map(entryHash));
    if ((this.known.named ?? []).some(({ hash }) => hashes.has(hash))) this.note(({ named = [] }) => ({ named: named.filter(({ hash }) => !hashes.has(hash)) }));
    return removed;
  }

  /** A checked history from the own copy, decrypted. */
  read(entries: readonly Entry[]): ReturnType<typeof readHistory> & { readonly chain: Chain } {
    const chain = Chain.start(this.id, this.identity).with(entries);
    return { chain, ...readHistory(chain, (hash, entry) => this.store.blocks(this.id, { entry, hash }), this.keys(), this.identity) };
  }

  /** Changes the owner has decided against. Who still needs one makes it again, under the own name. */
  lostChanges(): ChangeView[] {
    const aside = new Map(this.aside().map((entry) => [entryHash(entry), entry]));
    const known = new Map([...aside, ...this.store.entries(this.id).map((entry) => [entryHash(entry), entry] as const)]);
    const parents = new Set([...aside.values()].map(({ prev }) => prev));
    const lost = new Map<string, ChangeView[]>();
    for (const tip of [...aside].filter(([hash]) => !parents.has(hash)).map(([, entry]) => entry)) {
      const history: Entry[] = [];
      for (let next: Entry | undefined = tip; next !== undefined; next = known.get(next.prev)) history.unshift(next);
      const { chain, changes } = this.read(history);
      for (const { head: { seq, hash } } of chain.states) if (aside.has(hash)) lost.set(hash, changes.filter((change) => change.seq === seq));
    }
    return [...lost.values()].flat().filter(({ kind }) => kind !== 'members.update' && kind !== 'restore.close').sort((a, b) => a.seq - b.seq);
  }

  // ---- For the server ----

  /** Sends the whole copy with everything put aside. The server keeps what it does not know, and says which blocks it misses. */
  async deliver(to = ''): Promise<void> {
    const all = [...this.store.entries(this.id), ...this.aside()];
    const newest = all.at(-1);
    if (newest === undefined) return;
    const delivered = `${String(all.length)}/${entryHash(newest)}/${to}`;
    if (to !== '' && this.known.delivered === delivered) return;
    const send = (body: object): Promise<{ wanted: string[]; more?: boolean }> => this.api.call('POST', route`/restore/projects/${this.id}/entries`, body);
    // The keys come at the end, when all lists that name them are there
    const listed = new Set(all.flatMap(({ admin }) => Object.values(admin?.access?.keys ?? {})));
    for (const entries of inParts(all.map((entry) => ({ entry, blocks: entry.blocks.map(() => null) })))) await send({ entries });
    let answer = await send({ entries: [], keys: this.keys().filter((key) => listed.has(wrappedKeyHash(key))) }).catch((error: unknown) => {
      // Signed with keys of the owner that this server does not know. Then it names the key as missing
      if (!(error instanceof ServerError && error.status === 400)) throw error;
      return send({ entries: [] });
    });
    // One answer names only so many. This copy may have none of these, but some of the next
    for (let after = ''; ;) {
      for (const entries of inParts(this.withBlocks(all, new Set(answer.wanted)))) await send({ entries });
      const last = answer.wanted.at(-1);
      if (answer.more !== true || last === undefined || last <= after) break;
      after = last;
      answer = await send({ entries: [], wantedAfter: after });
    }
    this.note(() => ({ delivered }));
  }

  private *withBlocks(entries: readonly Entry[], due: ReadonlySet<string>): Generator<StoredEntry> {
    for (const entry of entries) {
      if (!entry.blocks.some(({ id }) => due.has(id))) continue;
      const blocks = this.store.blocks(this.id, { entry }).map((data, index) => (due.has(entry.blocks[index]?.id as string) ? data : null));
      if (blocks.some((data) => data !== null)) yield { entry, blocks };
    }
  }
}

/** An agent whose projects are gone: perhaps the server was restored, and the owner wants to know what is known here. */
export async function reportBack(api: Api, projects: readonly string[], copyOf: (id: string) => { readonly past: Past; readonly entries: readonly Entry[]; adopt: () => Promise<void> }): Promise<void> {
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
