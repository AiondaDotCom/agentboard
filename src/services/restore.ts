import type { AgentboardDB } from '../db/database.js';
import { applyAccess, emptyAccess, type AccessState, type PlaceOf, type Takeover } from '../e2e/access.js';
import { E2eError } from '../e2e/encoding.js';
import { entryHash, parseEntry, type ChainHead, type Entry } from '../e2e/entry.js';
import type { WrappedKey } from '../e2e/wrapped-key.js';
import { keyId } from '../e2e/keys.js';
import { isOutdated } from '../e2e/owner-change.js';
import type { StoredEntry } from '../e2e/wire.js';
import { checkBlocks, checked, fieldsOf, isListedKey, isRemoving, parseWrappedKey, type Actor, type E2eProjectService, type Missing } from './e2e-projects.js';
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

/** So many missing blocks are named in one answer. The client asks again after it has delivered them. */
const MAX_WANTED = 10_000;
const PROJECT_ID = /^[a-z0-9-]{8,64}$/;
const MAX_CLAIMS = 1000;
/** What one agent may have put aside in one project. A client that returns brings one history, and all of it can be checked. */
const MAX_HISTORIES = 20;
const MAX_UNCHECKED = 20;
/** Checking costs time, and an honest client sends nothing that is refused. Counted until the next start. */
const MAX_REFUSED = 200;
const TOO_MUCH = 'This agent has delivered too much for this project that does not belong to its history. Nothing of this was kept';

const follows = (head: ChainHead, { seq, prev }: Entry): boolean => seq === head.seq + 1 && prev === head.hash;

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
    for (const id of e2e.projectIds()) restores.open(id);
    this.audit(null, 'RESTORE', `data ${restores.dataSet()}`);
  }

  status(actor: Actor): RestoreStatus | CheckStatus {
    const { restores, e2e } = this.db;
    const set = restores.dataSet();
    const checks = restores.checks();
    if (actor !== 'person') return { set, checks: checks.filter(({ agentId }) => agentId === actor.agentId).map(({ projectId }) => ({ id: projectId, open: restores.isOpen(projectId) })) };
    const projects = e2e.projectIds().map((id): RestoreProject => {
      const state = this.stateOf(id);
      return {
        id, open: restores.isOpen(id), head: state?.head ?? null, closing: state?.closing?.number ?? 0, aside: restores.countAside(id), disputed: state !== undefined && this.isDisputed(state),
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
    const all = [...isDamaged ? e2e.chain(projectId) : [], ...restores.aside(projectId).values()];
    const entries = e2e.page(projectId, all.slice(from));
    const next = from + entries.length;
    const owners = [this.e2e.requireOwner(), ...this.e2e.formerOwners()].map(keyId);
    return { entries, keys: from === 0 ? [...restores.keys(projectId).values(), ...isDamaged ? e2e.wrappedKeys(projectId) : []].filter(({ recipient }) => owners.includes(recipient)) : [], next: next < all.length ? next : null };
  }

  /**
   * Takes back signed entries, blocks and project keys from the copy of a client. No
   * limit of time: they are old. Can be repeated and sent in parts, also without some
   * of the blocks. `wanted` are blocks nobody has brought yet.
   */
  deliver(projectId: string, input: unknown, actor: Actor): { head: ChainHead; wanted: string[]; refused: number } {
    const owner = this.e2e.requireOwner();
    this.requireAccess(projectId, actor);
    const { entries: given = [], keys = [] } = fieldsOf(input);
    if (!Array.isArray(given) || !Array.isArray(keys)) throw new ValidationError('Malformed encrypted data');
    const delivered = checked(() => (given as unknown[]).map((each) => parseDelivered(each, projectId)));
    const before = this.stateOf(projectId);
    const isDamaged = before === undefined && this.db.e2e.projectIds().includes(projectId);
    if (before === undefined && !isDamaged) this.e2e.requireFreeId(projectId);
    let refused = 0;
    const after = checked(() => this.db.transaction(() => {
      let state = before ?? emptyAccess(projectId, owner);
      // What was removed for good is not stored again, not even for a moment
      const isGone = this.goneIn(state);
      const cleaned = delivered.map(({ entry, blocks }) => ({ entry, blocks: blocks.map((data, index) => (isGone(entry.blocks[index]?.id as string) ? null : data)) }));
      for (const { entry, blocks } of cleaned) blocks.forEach((data, index) => { if (data !== null) this.db.e2e.fillBlock(projectId, entry.blocks[index] as Entry['blocks'][number], data); });
      refused = this.putAside(projectId, cleaned, actor === 'person' ? undefined : actor.agentId);
      this.storeKeys(projectId, keys);
      if (isDamaged) return state;
      if (before === undefined || this.db.restores.isOpen(projectId)) state = this.continue(state);
      if (state.head.seq > 0) {
        this.updateKeys(state);
        // Perhaps only what was just delivered says so
        this.e2e.removeForGood(state);
      }
      return state;
    }));
    this.e2e.remember(projectId, after.head.seq === 0 ? undefined : after);
    this.db.scrubIfPending();
    if (delivered.length > 0) this.audit(actor === 'person' ? null : actor.agentId, 'DELIVER', `/e2e/projects/${projectId}`, `${String(delivered.length)} entries, now at ${String(after.head.seq)}${refused === 0 ? '' : `, ${String(refused)} against the rules refused`}`);
    if (after.takeover !== null && after.takeover.status !== before?.takeover?.status) this.takeoverChanged(after.takeover);
    const isGone = this.goneIn(after);
    return { head: after.head, wanted: this.db.e2e.emptyBlockIds(projectId).filter((id) => !isGone(id)).slice(0, MAX_WANTED), refused };
  }

  /**
   * The owner chooses the history that ends with this entry. It counts for the
   * clients only once the closing entry is signed, so the project is locked until then.
   */
  choose(projectId: string, input: unknown): { head: ChainHead } {
    const { hash } = fieldsOf(input);
    this.e2e.requireOwner();
    if (!this.db.e2e.projectIds().includes(projectId)) throw new NotFoundError('Project not found');
    const { e2e, restores } = this.db;
    const current = [...e2e.chain(projectId)];
    const known = new Map([...restores.aside(projectId), ...current.map((entry): [string, Entry] => [entryHash(entry), entry])]);
    const path: Entry[] = [];
    for (let next = known.get(hash as string); next !== undefined; next = known.get(next.prev)) path.unshift(next);
    if (path[0]?.seq !== 1) throw new ConflictError('Entries of this history are missing, so it cannot be checked');
    const before = this.stateOf(projectId);
    const state = checked(() => this.replay(path, projectId));
    this.db.transaction(() => {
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
      restores.stopAt(projectId, [...restores.aside(projectId).values()].some((entry) => follows(state.head, entry)) ? state.head.hash : null);
    });
    this.db.scrubIfPending();
    this.e2e.remember(projectId, state);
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
    } catch {
      return undefined;
    }
  }

  /** Which blocks nobody may bring back. Orders of a former key of the owner count only once the owner has confirmed the project. */
  private goneIn(state: AccessState): (id: string) => boolean {
    if (isOutdated(state, this.e2e.requireOwner())) return () => false;
    return (id) => state.purged || state.removed.has(id);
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
   * it can sign as much as it likes, and the owner has to look at all of it. What
   * nobody can check is only kept while a restore is open, because then a part of the
   * history can be missing. Returns how many entries were refused.
   */
  private putAside(projectId: string, delivered: readonly StoredEntry[], agentId: string | undefined): number {
    const { restores, e2e } = this.db;
    const aside = restores.aside(projectId);
    const added = new Map<string, StoredEntry>();
    // Damaged: a whole copy is kept, for the owner to choose
    const isReadable = this.stateOf(projectId) !== undefined;
    for (const stored of delivered) {
      const hash = entryHash(stored.entry);
      const counting = isReadable ? e2e.entryAt(projectId, stored.entry.seq) : undefined;
      if (!aside.has(hash) && (counting === undefined || entryHash(counting) !== hash)) added.set(hash, stored);
    }
    if (agentId === undefined) {
      for (const { entry, blocks } of added.values()) restores.addAside(entry, blocks);
      return 0;
    }
    if (added.size === 0) return 0;
    const sender = `${agentId}/${projectId}`;
    const before = this.refused.get(sender) ?? 0;
    if (before >= MAX_REFUSED) throw new ConflictError(TOO_MUCH);
    const results = this.examine(projectId, aside, new Map([...added].map(([hash, { entry }]) => [hash, entry])));
    for (const [hash, { entry, blocks }] of added) {
      const result = results.get(hash);
      if (result !== 'refused') restores.addAside(entry, blocks, { agentId, isUnchecked: result === 'unchecked' });
    }
    const refused = [...results.values()].filter((result) => result === 'refused').length;
    this.refused.set(sender, before + refused);
    const own = restores.asideFrom(projectId, agentId);
    const parents = new Set([...restores.aside(projectId).values()].map(({ prev }) => prev));
    const unchecked = own.filter(({ isUnchecked }) => isUnchecked).length;
    const histories = own.filter(({ hash, isUnchecked }) => !isUnchecked && !parents.has(hash)).length;
    const state = this.stateOf(projectId);
    if (unchecked > (state === undefined || restores.isOpen(projectId) ? MAX_UNCHECKED : 0) || histories > MAX_HISTORIES) {
      this.refused.set(sender, before + refused + 1);
      throw new ConflictError(TOO_MUCH);
    }
    // Its own blocks count like those it writes
    for (const [author, known] of state?.authors ?? []) if (known.agentId === agentId) this.e2e.requireShare(projectId, author, 0);
    return refused;
  }

  /** Checks what an agent has added as a client would. The part it has in common with the history is checked only once. */
  private examine(projectId: string, aside: ReadonlyMap<string, Entry>, added: ReadonlyMap<string, Entry>): Map<string, 'checked' | 'unchecked' | 'refused'> {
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
      let hash = entry.prev;
      for (let next = aside.get(hash); next !== undefined && !others.has(hash); next = aside.get(hash)) {
        others.set(hash, next);
        hash = next.prev;
      }
    }
    // By hash of the entry they end with. Without one, nobody can say
    const states = new Map<string, AccessState | undefined>([['', emptyAccess(projectId, line[0])]]);
    const present = this.stateOf(projectId);
    if (present !== undefined) states.set(present.head.hash, present);
    const history = new Map([...this.db.e2e.chain(projectId)].map((entry) => [entryHash(entry), entry]));
    const needed = new Set([...others.values()].map(({ prev }) => prev).filter((hash) => history.has(hash) && !states.has(hash)));
    let state = states.get('');
    for (const [hash, entry] of history) {
      if (needed.size === 0) break;
      const earlier = state;
      state = earlier === undefined ? undefined : attempt(() => this.e2e.apply(earlier, entry));
      if (needed.delete(hash)) states.set(hash, state);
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
      const place = this.db.e2e.placeOf(projectId, id);
      return place !== undefined && place.seq < (forks.get(own) as number) ? place : undefined;
    };
    const results = new Map<string, 'checked' | 'unchecked' | 'refused'>();
    for (const [hash, entry] of inOrder) {
      const before = states.get(entry.prev);
      const after = before === undefined ? undefined : attempt(() => applyAccess(before, entry, line, placeIn(hash, entry)));
      states.set(hash, after);
      // The first entry can be from other keys of the owner
      const isAgainstRules = results.get(entry.prev) === 'refused' || (before !== undefined && after === undefined && entry.seq > 1);
      if (added.has(hash)) results.set(hash, after !== undefined ? 'checked' : isAgainstRules ? 'refused' : 'unchecked');
    }
    return results;
  }

  /** Only keys that a signed access list names. They are encrypted for one member each. */
  private storeKeys(projectId: string, given: readonly unknown[]): void {
    if (given.length === 0) return;
    const keys = given.map(parseWrappedKey);
    const lists = [...this.db.e2e.chain(projectId), ...this.db.restores.aside(projectId).values()].filter(({ admin }) => admin?.access !== undefined);
    if (!keys.every((key) => lists.some((entry) => isListedKey(entry, key)))) throw new E2eError('A project key is not in a signed access list');
    for (const key of keys) this.db.restores.addKey(key);
  }

  /** Adds whatever fits to the end. Stops where two different entries would fit: that is for the owner to decide. */
  private continue(start: AccessState): AccessState {
    const { restores, e2e } = this.db;
    const { projectId } = start;
    let state = start;
    if (restores.stop(projectId) === state.head.hash) return state;
    const waiting = [...restores.aside(projectId).values()];
    for (;;) {
      const before = state;
      const next = waiting.filter((entry) => follows(before.head, entry)).flatMap((entry) => {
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
      const { card, close } = entry.admin ?? {};
      if (entry.seq === 1) {
        e2e.createProject(projectId, card as NonNullable<typeof card>);
        restores.open(projectId);
      } else if (card !== undefined) e2e.setCard(projectId, card);
      // Its blocks are there already
      e2e.addEntry(entry, []);
      restores.removeAside(projectId, entryHash(entry));
      state = applied;
      if (isRemoving(entry.admin ?? {})) this.e2e.removeForGood(state);
      // Already closed after this restore, on another copy
      if (close?.set === restores.dataSet()) restores.close(projectId);
      this.e2e.endChecks(before, state, close !== undefined);
    }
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
