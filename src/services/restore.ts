import type { AgentboardDB } from '../db/database.js';
import { applyAccess, emptyAccess, type AccessState, type PlaceOf, type Takeover } from '../e2e/access.js';
import { blockHash } from '../e2e/block.js';
import { E2eError } from '../e2e/encoding.js';
import { entryHash, isEntrySigned, parseEntry, type ChainHead, type Entry, type ProjectCard } from '../e2e/entry.js';
import { wrappedKeyHash, type WrappedKey } from '../e2e/wrapped-key.js';
import { keyId } from '../e2e/keys.js';
import { isOutdated } from '../e2e/owner-change.js';
import type { StoredEntry } from '../e2e/wire.js';
import { checkBlocks, checked, DamagedError, fieldsOf, isListedKey, isRemoving, parseWrappedKey, QuotaError, type Actor, type E2eProjectService, type Missing } from './e2e-projects.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';

/** A state somebody says he knows. Nothing proves it. */
export interface Claim extends ChainHead { readonly id: string }
export interface RestoreProject {
  readonly id: string;
  readonly open: boolean;
  readonly head: ChainHead | null;
  /** Number of the last closing entry. */
  readonly closing: number;
  readonly aside: number;
  /** It contains deletions for good of a former owner key that the current one has not confirmed. */
  readonly disputed: boolean;
  readonly missing: Missing;
  readonly checkers: readonly string[];
}
export interface RestoreStatus {
  readonly set: string;
  readonly ownerConfirmed: boolean;
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly projects: readonly RestoreProject[];
  readonly claims: readonly (Claim & { readonly agentId: string })[];
}
/** What an agent with check access learns. */
export interface CheckStatus { readonly set: string; readonly checks: readonly { readonly id: string; readonly open: boolean }[] }

/** So many missing blocks are named in one answer. The client asks for the ones after the last of them. */
const MAX_WANTED = 10_000;
const PROJECT_ID = /^[a-z0-9-]{8,64}$/;
const MAX_CLAIMS = 1000;
/** What one agent may have put aside in one project. A client that returns brings one history, and all of it can be checked. */
const MAX_HISTORIES = 20;
const MAX_UNCHECKED = 20;
/** Checking costs time, and an honest client sends nothing that is refused. Counted until the next start. */
const MAX_REFUSED = 200;
/** What one agent may have aside in one project. What continues the history does not stay there. */
const MAX_ENTRIES = 10_000;
/** 1 GiB, as much as it may write. Missing blocks count as well, because each of them is asked for. */
const MAX_BLOCKS = 131_072;
/** So many known entries are checked again for one agent in a minute, to judge what follows them. */
const MAX_CHECKED_AGAIN = 5000;
/** Kept states of other histories, so that the next part of a long one goes on from there. */
const MAX_KNOWN = 25;
const TOO_MUCH = 'This agent has delivered too much for this project that does not belong to its history. Nothing of this was kept';

/**
 * Brings an encrypted project back after a backup was restored. Clients deliver
 * what the backup does not have. Whatever continues the history is added to it,
 * everything else is kept aside, and the owner decides with a closing entry.
 * Nothing in here can sign: a wrong history only leads to an alarm of the clients.
 */
export class RestoreService {
  private readonly claims = new Map<string, Claim[]>();
  /** By agent and project. */
  private readonly refused = new Map<string, number>();
  private checkedAgain = { minute: 0, entries: new Map<string, number>() };
  /** By owner, project and sender, then by hash of the last entry. The one used last is at the end. Nobody can push out what another one needs. */
  private readonly known = new Map<string, Map<string, AccessState>>();
  /** The same from the present request. It counts only once the request is stored. */
  private learned = new Map<string, Map<string, AccessState>>();

  constructor(
    private readonly db: AgentboardDB,
    private readonly e2e: E2eProjectService,
    private readonly audit: (agentId: string | null, action: string, resource: string, details?: string) => void,
    private readonly takeoverChanged: (takeover: Takeover) => void,
  ) {}

  /** Part of the command after a restore, in its transaction. */
  begin(): void {
    const { restores, e2e } = this.db;
    restores.suspendAgents();
    this.e2e.suspendOwner();
    restores.renewDataSet();
    // Whatever was damaged in the backup is missing, or nobody would bring it again
    for (const { row, hash, data } of e2e.allBlocks()) if (blockHash(data) !== hash) e2e.dropBlock(row);
    for (const id of e2e.projectIds()) {
      restores.open(id);
      // Put aside before the backup, so it has no right to go first
      const head = this.stateOf(id)?.head.hash;
      if (head !== undefined) e2e.renewPlaces(id, restores.aside(id));
      if (head !== undefined && restores.followers(id, head).length > 0) restores.stopAt(id, head);
    }
    this.audit(null, 'RESTORE', `data ${restores.dataSet()}`);
  }

  status(actor: Actor): RestoreStatus | CheckStatus {
    const { restores, e2e } = this.db;
    const set = restores.dataSet();
    const checks = restores.checks();
    if (actor !== 'person') return { set, checks: checks.filter(({ agentId }) => agentId === actor.agentId).map(({ projectId }) => ({ id: projectId, open: restores.isOpen(projectId) })) };
    const stored = new Set(e2e.projectIds());
    // Also those the backup does not have, if nobody can say how they begin
    const projects = [...new Set([...stored, ...restores.asideProjects()])].map((id): RestoreProject => {
      const state = this.stateOf(id);
      return {
        id, open: !stored.has(id) || restores.isOpen(id), head: state?.head ?? null, closing: state?.closing?.number ?? 0, aside: restores.countAside(id), disputed: state !== undefined && this.isDisputed(state),
        missing: state === undefined ? { blocks: [], epochs: [] } : this.e2e.missingParts(state),
        checkers: checks.filter(({ projectId }) => projectId === id).map(({ agentId }) => agentId),
      };
    });
    return { set, ownerConfirmed: this.e2e.isOwnerConfirmed(), agents: restores.suspended(), projects, claims: [...this.claims].flatMap(([agentId, claims]) => claims.map((claim) => ({ ...claim, agentId }))) };
  }

  /** For the owner to see which projects an agent could help with. */
  claim(input: unknown, agentId: string): void {
    const { projects } = fieldsOf(input);
    const isClaim = (value: unknown): value is Claim => {
      const { id, seq, hash } = fieldsOf(value);
      return typeof id === 'string' && PROJECT_ID.test(id) && Number.isSafeInteger(seq) && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
    };
    if (!Array.isArray(projects) || projects.length > MAX_CLAIMS || !projects.every(isClaim)) throw new ValidationError('Invalid list of projects');
    this.claims.set(agentId, projects.map(({ id, seq, hash }) => ({ id, seq, hash })));
  }

  /** The projects an agent may compare and complete. The owner has compared the number of its pairing before. */
  setChecks(agentId: string, input: unknown): void {
    const { projects } = fieldsOf(input);
    if (this.db.getAgentById(agentId) === undefined) throw new NotFoundError('Agent not found');
    if (!Array.isArray(projects) || projects.length > MAX_CLAIMS || !projects.every((id) => typeof id === 'string' && PROJECT_ID.test(id))) throw new ValidationError('Invalid list of projects');
    this.db.transaction(() => { this.db.restores.setChecks(agentId, projects as string[]); });
    this.audit(null, 'CHECK_ACCESS', `agent ${agentId}`, projects.join(', '));
  }

  /** The signed entries without any block or project key. That is enough to compare histories and to find what is missing. */
  chain(projectId: string, after: number, actor: Actor): { entries: Entry[]; head: ChainHead; open: boolean } {
    this.requireAccess(projectId, actor);
    if (!Number.isSafeInteger(after) || after < 0) throw new ValidationError('Invalid "after" value');
    return { entries: this.db.e2e.signedPage(projectId, after), head: this.stateOf(projectId)?.head ?? { seq: 0, hash: '' }, open: this.db.restores.isOpen(projectId) };
  }

  /** What is kept aside, for the owner to compare. All of it if nothing can be checked. */
  aside(projectId: string, from: number): { entries: StoredEntry[]; keys: WrappedKey[]; next: number | null } {
    const { restores, e2e } = this.db;
    if (!Number.isSafeInteger(from) || from < 0) throw new ValidationError('Invalid "from" value');
    const isDamaged = this.stateOf(projectId) === undefined;
    const chain = isDamaged ? [...e2e.chain(projectId)] : [];
    const entries = e2e.page(projectId, from < chain.length ? [...chain.slice(from), ...restores.aside(projectId)] : restores.aside(projectId, from - chain.length));
    const next = from + entries.length;
    const owners = [this.e2e.requireOwner(), ...this.e2e.formerOwners()].map(keyId);
    return { entries, keys: from === 0 ? [...restores.keys(projectId).values(), ...isDamaged ? e2e.wrappedKeys(projectId) : []].filter(({ recipient }) => owners.includes(recipient)) : [], next: next < chain.length + restores.countAside(projectId) ? next : null };
  }

  /**
   * Takes back signed entries, blocks and project keys from the copy of a client. No
   * limit of time: they are old. Can be repeated and sent in parts, also without some
   * of the blocks. `wanted` are blocks nobody has brought yet, in the order of their
   * ids. With `more`, the next ones follow if the last one comes back as `wantedAfter`.
   */
  deliver(projectId: string, input: unknown, actor: Actor): { head: ChainHead; wanted: string[]; more: boolean; refused: number } {
    const owner = this.e2e.requireOwner();
    this.requireAccess(projectId, actor);
    const { entries: given = [], keys = [], wantedAfter = '' } = fieldsOf(input);
    if (!Array.isArray(given) || !Array.isArray(keys) || typeof wantedAfter !== 'string') throw new ValidationError('Malformed encrypted data');
    const delivered = checked(() => (given as unknown[]).map((each) => parseDelivered(each, projectId)));
    const before = this.stateOf(projectId);
    const isDamaged = before === undefined && this.db.e2e.projectIds().includes(projectId);
    if (before === undefined && !isDamaged) this.e2e.requireFreeId(projectId);
    const agentId = actor === 'person' ? undefined : actor.agentId;
    let refused = 0;
    const work = (): AccessState => this.db.transaction(() => {
      let state = before ?? emptyAccess(projectId, owner);
      // What was removed for good is not stored again, not even for a moment
      const isGone = this.goneIn(state);
      const cleaned = delivered.map(({ entry, blocks }) => ({ entry, blocks: blocks.map((data, index) => (isGone(entry.blocks[index]?.id as string) ? null : data)) }));
      for (const { entry, blocks } of cleaned) blocks.forEach((data, index) => { if (data !== null) this.db.e2e.fillBlock(projectId, entry.blocks[index] as Entry['blocks'][number], data); });
      refused = this.putAside(projectId, isDamaged ? undefined : state, cleaned, agentId);
      this.storeKeys(projectId, keys);
      if (!isDamaged && (before === undefined || this.db.restores.isOpen(projectId) || this.db.restores.isResumed(projectId))) state = this.continue(state);
      if (state.head.seq > 0) {
        this.updateKeys(state);
        // Perhaps only what was just delivered says so
        this.e2e.removeForGood(state);
      }
      if (cleaned.length > 0) this.checkAgain(projectId, isDamaged ? undefined : state, agentId);
      this.finish(state);
      if (agentId !== undefined && cleaned.length > 0) this.requireLimits(projectId, state, agentId);
      return state;
    });
    this.learned = new Map();
    const after = checked(work);
    this.keepLearned();
    this.e2e.remember(projectId, after.head.seq === 0 ? undefined : after);
    this.db.scrubIfPending();
    if (delivered.length > 0) this.audit(agentId ?? null, 'DELIVER', `/e2e/projects/${projectId}`, `${String(delivered.length)} entries, now at ${String(after.head.seq)}${refused === 0 ? '' : `, ${String(refused)} against the rules refused`}`);
    if (after.takeover !== null && after.takeover.status !== before?.takeover?.status) this.takeoverChanged(after.takeover);
    const wanted = this.db.e2e.emptyBlockIds(projectId, wantedAfter, MAX_WANTED + 1, keyId(owner));
    return { head: after.head, wanted: wanted.slice(0, MAX_WANTED), more: wanted.length > MAX_WANTED, refused };
  }

  /**
   * The owner chooses the history that ends with this entry. It counts for the
   * clients only once the closing entry is signed, so the project is locked until then.
   * `set` and `head` say what the owner has looked at. A request that arrives late must
   * not undo what was decided since.
   */
  choose(projectId: string, input: unknown): { head: ChainHead } {
    const { hash, set, head } = fieldsOf(input);
    this.e2e.requireOwner();
    const { e2e, restores } = this.db;
    const isStored = e2e.projectIds().includes(projectId);
    if (!isStored && !restores.asideProjects().includes(projectId)) throw new NotFoundError('Project not found');
    if (typeof set !== 'string' || typeof head !== 'string') throw new ValidationError('The choice does not say what was looked at');
    if (set !== restores.dataSet()) throw new ConflictError('A backup was restored in the meantime. Look at the project again');
    const before = this.stateOf(projectId);
    if (head !== (before?.head.hash ?? '')) {
      // Repeated after a lost answer
      if (before !== undefined && before.head.hash === hash && restores.isOpen(projectId)) return { head: before.head };
      throw new ConflictError('The project was changed in the meantime. Look at it again');
    }
    if (!isStored) this.e2e.requireFreeId(projectId);
    const current = [...e2e.chain(projectId)];
    const known = new Map([...restores.aside(projectId), ...current].map((entry) => [entryHash(entry), entry]));
    const path: Entry[] = [];
    for (let next = known.get(hash as string); next !== undefined; next = known.get(next.prev)) path.push(next);
    path.reverse();
    const [first] = path;
    if (first?.seq !== 1) throw new ConflictError('Entries of this history are missing, so it cannot be checked');
    if (new Set(path.map(({ operationId }) => operationId)).size < path.length) throw new ConflictError('This history contains the same operation twice, so it cannot go on');
    const state = checked(() => this.replay(path, projectId));
    this.db.transaction(() => {
      if (!isStored) e2e.createProject(projectId, first.admin?.card as ProjectCard);
      let common = 0;
      while (common < current.length && common < path.length && entryHash(current[common] as Entry) === entryHash(path[common] as Entry)) common++;
      for (const entry of current.slice(common)) restores.addAside(entry, []);
      for (const key of e2e.wrappedKeys(projectId)) restores.addKey(key);
      e2e.shorten(projectId, common);
      for (const entry of path.slice(common)) {
        e2e.addEntry(entry, []);
        restores.removeAside(projectId, entryHash(entry));
      }
      for (const { admin } of path) if (admin?.card !== undefined) e2e.setCard(projectId, admin.card);
      e2e.removeWrappedKeys(projectId);
      this.updateKeys(state);
      this.e2e.removeForGood(state);
      restores.open(projectId);
      restores.stopAt(projectId, restores.followers(projectId, state.head.hash).length > 0 ? state.head.hash : null);
    });
    this.e2e.remember(projectId, state);
    this.db.scrubIfPending();
    this.audit(null, 'CHOOSE', `/e2e/projects/${projectId}`, `history up to ${String(state.head.seq)}`);
    if (state.takeover !== null && state.takeover.status !== before?.takeover?.status) this.takeoverChanged(state.takeover);
    return { head: state.head };
  }

  // ---- Inside ----

  private requireAccess(projectId: string, actor: Actor): void {
    // Check access first: who the members are cannot be said if the data is damaged, and an agent may bring what is missing
    const isAllowed = actor === 'person' || this.db.restores.checks().some((check) => check.agentId === actor.agentId && check.projectId === projectId)
      || this.e2e.canRead(projectId, actor);
    if (!isAllowed || !PROJECT_ID.test(projectId)) throw new NotFoundError('Project not found');
  }

  /** A project that cannot be read must not hide the others. */
  private stateOf(projectId: string): AccessState | undefined {
    try {
      return this.e2e.stateOf(projectId);
    } catch (error) {
      if (error instanceof DamagedError) return undefined;
      throw error;
    }
  }

  /** Which blocks nobody may bring back. Orders of a former key of the owner count only once the owner has confirmed the project. */
  private goneIn(state: AccessState): (id: string) => boolean {
    const isGone = this.e2e.goneIn(state.projectId);
    if (isOutdated(state, this.e2e.requireOwner())) return isGone;
    return (id) => state.purged || state.removed.has(id) || isGone(id);
  }

  private isDisputed(state: AccessState): boolean {
    return this.e2e.isOwnerConfirmed() && isOutdated(state, this.e2e.requireOwner()) && (state.purged || state.removed.size > 0);
  }

  /** A history from its beginning, whether it counts or not. */
  private replay(entries: readonly Entry[], projectId: string): AccessState {
    const owner = this.e2e.requireOwner();
    const places = new Map<string, { seq: number; index: number }>();
    let state = emptyAccess(projectId, owner);
    for (const entry of entries) {
      state = applyAccess(state, entry, [owner, ...this.e2e.formerOwners()], (id) => places.get(id));
      entry.blocks.forEach(({ id }, index) => { places.set(id, { seq: entry.seq, index }); });
    }
    return state;
  }

  /**
   * Keeps every entry that is new. From an agent only what fits the rules: with its key
   * it can sign as much as it likes, and the owner has to look at all of it. Returns
   * how many entries were refused.
   */
  private putAside(projectId: string, present: AccessState | undefined, delivered: readonly StoredEntry[], agentId: string | undefined): number {
    const { restores, e2e } = this.db;
    const added = new Map<string, StoredEntry>();
    for (const { entry, blocks } of delivered) {
      const hash = entryHash(entry);
      // Damaged: a whole copy is kept, for the owner to choose
      const counting = present === undefined ? undefined : e2e.entryAt(projectId, entry.seq);
      if (restores.asideAt(projectId, hash) !== undefined || (counting !== undefined && entryHash(counting) === hash)) continue;
      const twin = added.get(hash)?.blocks;
      added.set(hash, { entry, blocks: blocks.map((data, index) => data ?? twin?.[index] ?? null) });
    }
    if (agentId === undefined) {
      for (const { entry, blocks } of added.values()) restores.addAside(entry, blocks);
      return 0;
    }
    if (added.size === 0) return 0;
    if (this.countRefused(projectId, agentId, 0) >= MAX_REFUSED) throw new ConflictError(TOO_MUCH);
    const results = this.examine(projectId, present, new Map([...added].map(([hash, { entry }]) => [hash, entry])), agentId);
    for (const [hash, { entry, blocks }] of added) {
      const result = results.get(hash);
      if (result !== 'refused') restores.addAside(entry, blocks, { agentId, isUnchecked: result === 'unchecked' });
    }
    const refused = [...results.values()].filter((result) => result === 'refused').length;
    this.countRefused(projectId, agentId, refused);
    return refused;
  }

  private countRefused(projectId: string, agentId: string, more: number): number {
    const sender = `${agentId}/${projectId}`;
    const count = (this.refused.get(sender) ?? 0) + more;
    this.refused.set(sender, count);
    return count;
  }

  /** What came before may be there now. */
  private checkAgain(projectId: string, present: AccessState | undefined, agentId: string | undefined): void {
    const { restores } = this.db;
    const unchecked = restores.unchecked(projectId);
    for (const [sender, hashes] of restores.uncheckedBy(projectId)) {
      const own = new Map(hashes.map((hash) => [hash, unchecked.get(hash) as Entry]));
      let results: ReturnType<RestoreService['examine']>;
      try {
        results = this.examine(projectId, present, own, sender, agentId === undefined);
      } catch (error) {
        // Whoever has sent them has caused enough for now. The present request must not suffer from it
        if (error instanceof QuotaError) continue;
        throw error;
      }
      for (const [hash, result] of results) if (result === 'checked') restores.setChecked(projectId, hash);
      restores.dropAside(projectId, [...own].filter(([hash]) => results.get(hash) === 'refused'));
    }
  }

  /**
   * What an agent has aside at the end of a request. What nobody can check is only kept
   * while a restore is open, because then a part of the history can be missing.
   */
  private requireLimits(projectId: string, state: AccessState, agentId: string): void {
    const { restores } = this.db;
    const { entries, blocks, histories, unchecked } = restores.asideFrom(projectId, agentId);
    if (unchecked > (state.head.seq === 0 || restores.isOpen(projectId) ? MAX_UNCHECKED : 0) || histories > MAX_HISTORIES || entries > MAX_ENTRIES || blocks > MAX_BLOCKS) {
      throw new ConflictError(TOO_MUCH);
    }
    // Its blocks in the history that counts are like those it writes
    for (const [author, known] of state.authors) if (known.agentId === agentId) this.e2e.requireShare(projectId, author, 0);
  }

  /** The largest history could keep the server busy with every request, so an agent can only cause so much. */
  private countChecks(agentId: string, count: number): void {
    if (count === 0) return;
    const minute = Math.floor(Date.now() / 60_000);
    if (this.checkedAgain.minute !== minute) this.checkedAgain = { minute, entries: new Map() };
    const before = this.checkedAgain.entries.get(agentId) ?? 0;
    // The first time always, or a long history could never be delivered
    if (before > 0 && before + count > MAX_CHECKED_AGAIN) throw new QuotaError('too_fast', 'This agent has delivered too many different histories in the last minute. Nothing was changed, try again in a minute');
    this.checkedAgain.entries.set(agentId, before + count);
  }

  /** Checks what an agent has added as a client would. The part it has in common with the history is checked only once. */
  private examine(projectId: string, present: AccessState | undefined, added: ReadonlyMap<string, Entry>, agentId: string, isUnlimited = false): Map<string, 'checked' | 'unchecked' | 'refused'> {
    const { e2e, restores } = this.db;
    const line: Parameters<typeof applyAccess>[2] = [this.e2e.requireOwner(), ...this.e2e.formerOwners()];
    const attempt = (work: () => AccessState): AccessState | undefined => {
      try {
        return work();
      } catch {
        return undefined;
      }
    };
    // With what is aside already, as far as something of it comes before
    const others = new Map(added);
    for (const entry of added.values()) {
      for (let hash = entry.prev; hash !== '' && !others.has(hash);) {
        const next = restores.asideAt(projectId, hash);
        if (next === undefined) break;
        others.set(hash, next);
        hash = next.prev;
      }
    }
    // By hash of the entry they end with. Without one, nobody can say
    const states = new Map<string, AccessState | undefined>([['', emptyAccess(projectId, line[0])]]);
    const sender = `${keyId(line[0])}/${projectId}/${agentId}`;
    const recall = (hash: string): void => {
      const known = this.learned.get(sender)?.get(hash) ?? this.known.get(sender)?.get(hash);
      if (known !== undefined) states.set(hash, known);
    };
    if (present !== undefined) states.set(present.head.hash, present);
    for (const hash of others.keys()) if (!added.has(hash)) recall(hash);
    // Only what comes after the last known state
    const needed = new Set<string>();
    for (const entry of added.values()) {
      for (let hash = entry.prev; others.has(hash) && !added.has(hash) && !states.has(hash) && !needed.has(hash); hash = (others.get(hash) as Entry).prev) needed.add(hash);
    }
    // Where they leave the history that counts
    const forksAt = new Map<number, string>();
    for (const [hash, { seq, prev }] of others) {
      if (others.has(prev) || states.has(prev) || !(added.has(hash) || needed.has(hash))) continue;
      recall(prev);
      const counting = states.has(prev) ? undefined : e2e.entryAt(projectId, seq - 1);
      if (counting !== undefined && entryHash(counting) === prev) forksAt.set(seq - 1, prev);
    }
    const last = Math.max(0, ...forksAt.keys());
    if (!isUnlimited) this.countChecks(agentId, last + needed.size);
    let state = states.get('');
    if (last > 0) {
      for (const entry of e2e.chain(projectId)) {
        const earlier = state;
        state = earlier === undefined ? undefined : attempt(() => this.e2e.apply(earlier, entry, line[0], present !== undefined));
        const hash = forksAt.get(entry.seq);
        if (hash !== undefined) states.set(hash, state);
        if (entry.seq === last) break;
      }
    }

    const inOrder = [...others].sort(([, a], [, b]) => a.seq - b.seq);
    const placed = new Map<string, { hash: string; seq: number; index: number }[]>();
    /** Number of the first entry that is not in the history that counts. */
    const forks = new Map<string, number>();
    for (const [hash, { seq, prev, blocks }] of inOrder) {
      forks.set(hash, forks.get(prev) ?? seq);
      blocks.forEach(({ id }, index) => { placed.set(id, [...placed.get(id) ?? [], { hash, seq, index }]); });
    }
    /** In the history that ends before this entry, and in no other. */
    const placeIn = (own: string, { prev }: Entry): PlaceOf => (id) => {
      const candidates = (placed.get(id) ?? []).filter(({ hash }) => hash !== own);
      for (let hash = prev; candidates.length > 0 && others.has(hash); hash = (others.get(hash) as Entry).prev) {
        const found = candidates.find((each) => each.hash === hash);
        if (found !== undefined) return found;
      }
      const found = e2e.placeOf(projectId, id);
      return found !== undefined && found.seq < (forks.get(own) as number) ? found : undefined;
    };
    const writers = new Map([...present?.authors ?? []].map(([id, { keys }]) => [id, keys]));
    const isForged = (entry: Entry): boolean => { const keys = writers.get(entry.author); return keys !== undefined && !isEntrySigned(entry, keys); };
    const results = new Map<string, 'checked' | 'unchecked' | 'refused'>();
    for (const [hash, entry] of inOrder) {
      if (!added.has(hash) && !needed.has(hash)) continue;
      const before = states.get(entry.prev);
      const after = before === undefined ? undefined : attempt(() => applyAccess(before, entry, line, placeIn(hash, entry)));
      states.set(hash, after);
      // The first entry can be from other keys of the owner
      const isAgainstRules = results.get(entry.prev) === 'refused' || (before !== undefined && after === undefined && entry.seq > 1) || (before === undefined && isForged(entry));
      if (added.has(hash)) results.set(hash, after !== undefined ? 'checked' : isAgainstRules ? 'refused' : 'unchecked');
    }
    const ends = new Set(others.keys());
    for (const { prev } of others.values()) ends.delete(prev);
    for (const hash of [...forksAt.values(), ...ends]) {
      const known = states.get(hash);
      if (known !== undefined) this.learned.set(sender, (this.learned.get(sender) ?? new Map<string, AccessState>()).set(hash, known));
    }
    return results;
  }

  private keepLearned(): void {
    for (const [sender, learned] of this.learned) {
      const known = this.known.get(sender) ?? new Map<string, AccessState>();
      this.known.set(sender, known);
      for (const [hash, state] of learned) {
        known.delete(hash);
        known.set(hash, state);
      }
      for (const oldest of [...known.keys()].slice(0, Math.max(0, known.size - MAX_KNOWN))) known.delete(oldest);
    }
  }

  /** Only keys that an access list names which the owner has signed. They are encrypted for one member each. */
  private storeKeys(projectId: string, given: readonly unknown[]): void {
    if (given.length === 0) return;
    const keys = given.map(parseWrappedKey);
    const line = [this.e2e.requireOwner(), ...this.e2e.formerOwners()];
    const open = new Set(keys);
    for (const entries of [this.db.e2e.chain(projectId), this.db.restores.aside(projectId)]) {
      for (const entry of entries) {
        const listed = [...open].filter((key) => isListedKey(entry, key));
        if (listed.length > 0 && line.some((owner) => isEntrySigned(entry, owner))) for (const key of listed) open.delete(key);
      }
    }
    if (open.size > 0) throw new E2eError('A project key is not in a signed access list');
    // Removed for good together with the project
    if (this.e2e.goneIn(projectId)('')) return;
    for (const key of keys) this.db.restores.addKey(key);
  }

  /** Adds whatever fits to the end. Stops where two different entries would fit: that is for the owner to decide. */
  private continue(start: AccessState): AccessState {
    const { restores, e2e } = this.db;
    const { projectId } = start;
    let state = start;
    if (restores.stop(projectId) === state.head.hash) return state;
    for (;;) {
      const before = state;
      const next = restores.followers(projectId, before.head.hash).filter(({ operationId }) => e2e.entryOf(projectId, operationId) === undefined).flatMap((entry) => {
        try {
          return [{ entry, applied: this.e2e.apply(before, entry) }];
        } catch {
          // Not signed by a member, or against the rules
          return [];
        }
      });
      const [only] = next;
      if (only === undefined || next.length > 1) return state;
      const { entry, applied } = only;
      // After a closing entry that came back, a gap would lock the project again or stay open for good
      if ((restores.isClosing(projectId) || restores.isResumed(projectId)) && !this.isComplete(entry, applied)) return state;
      const { card, close } = entry.admin ?? {};
      if (entry.seq === 1) {
        e2e.createProject(projectId, card as ProjectCard);
        restores.open(projectId);
      } else if (card !== undefined) e2e.setCard(projectId, card);
      // Its blocks are there already
      e2e.addEntry(entry, []);
      restores.removeAside(projectId, entryHash(entry));
      state = applied;
      if (isRemoving(entry.admin ?? {})) this.e2e.removeForGood(state);
      // Already closed after this restore, on another copy
      if (close?.set === restores.dataSet()) restores.setClosing(projectId, state.head.hash);
      this.e2e.endChecks(before, state, close !== undefined);
    }
  }

  /** With every block and every key of the owner. Those of the members come from their own copies. */
  private isComplete(entry: Entry, state: AccessState): boolean {
    const { projectId, owner } = state;
    const { restores, e2e } = this.db;
    const isGone = this.goneIn(state);
    const own = `/${keyId(owner)}`;
    const keys = Object.entries(entry.admin?.access?.keys ?? {}).filter(([place]) => place.endsWith(own));
    const known = new Set([...restores.keys(projectId).keys(), ...e2e.wrappedKeys(projectId, keyId(owner)).map(wrappedKeyHash)]);
    return keys.every(([, hash]) => known.has(hash)) && e2e.blocksOf(projectId, entry.blocks).every((data, index) => data !== null || isGone(entry.blocks[index]?.id as string));
  }

  /** A closing entry that came back ends the restore once everything is there that the owner has not given up. */
  private finish(state: AccessState): void {
    const { projectId, closing, members } = state;
    const { restores, e2e } = this.db;
    if (closing === null || !restores.isClosing(projectId)) return;
    const { blocks, epochs } = this.e2e.missingParts(state);
    if (blocks.length > 0 || epochs.length > 0) return;
    restores.resumeProject(projectId);
    restores.dropAside(projectId, restores.unchecked(projectId));
    // Lists of members after it, which could not end any check access before
    if ([...e2e.chain(projectId, closing.seq)].some(({ admin }) => admin?.access !== undefined)) restores.keepChecks(projectId, members.map(({ agentId }) => agentId));
  }

  /** The epochs of two histories can have the same number, so only the keys this one names count. */
  private updateKeys({ projectId, wrappedKeys }: AccessState): void {
    const named = new Set(wrappedKeys.values());
    for (const [hash, key] of this.db.restores.keys(projectId)) if (named.has(hash)) this.db.e2e.addWrappedKey(key);
  }
}

function parseDelivered(given: unknown, projectId: string): StoredEntry {
  const { entry: raw, blocks } = fieldsOf(given);
  const entry = parseEntry(raw);
  if (entry.projectId !== projectId) throw new E2eError('Entry belongs to another project');
  if (!Array.isArray(blocks) || !blocks.every((block) => block === null || Buffer.isBuffer(block))) throw new E2eError('Malformed encrypted data');
  checkBlocks(entry, blocks);
  return { entry, blocks };
}
