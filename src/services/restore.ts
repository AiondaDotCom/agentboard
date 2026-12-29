import type { AgentboardDB } from '../db/database.js';
import type { StoredEntry } from '../db/e2e-store.js';
import { fileHashOf } from '../e2e/attachments.js';
import { applyEntry, emptyBoard, parseContents, type BoardState, type EntryContents } from '../e2e/board.js';
import { entryHash, parseEntry, type ChainChange, type ChainEntry, type ChainHead } from '../e2e/chain.js';
import { isContentOf } from '../e2e/content.js';
import { E2eError } from '../e2e/encoding.js';
import { envelopeHash, parseEnvelope, type WrappedKey } from '../e2e/envelope.js';
import { keyId } from '../e2e/keys.js';
import { isOutdated } from '../e2e/owner-change.js';
import { isListedKey } from '../e2e/membership.js';
import { closingOf, purgedIn, type MissingPart } from '../e2e/restore.js';
import type { Takeover } from '../e2e/takeover.js';
import { checked, fieldsOf, withoutPurged, type Actor, type E2eProjectService } from './e2e-projects.js';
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
  readonly missing: { readonly contents: readonly MissingPart[]; readonly files: readonly { readonly hash: string; readonly ticketId: string }[]; readonly epochs: readonly number[] };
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

const PAGE = 200;
/** An answer has to fit into one encrypted message, see `src/e2e/transport.ts`. */
const PAGE_SIZE = 4 * 1024 * 1024;
const PROJECT_ID = /^[a-z0-9-]{8,64}$/;
const MAX_CLAIMS = 1000;
/** What one agent may have put aside in one project. A client that returns brings one history, and all of it can be checked. */
const MAX_HISTORIES = 20;
const MAX_UNCHECKED = 20;
/** Checking costs time, and an honest client sends nothing that is refused. Counted until the next start. */
const MAX_REFUSED = 200;
const TOO_MUCH = 'This agent has delivered too much for this project that does not belong to its history. Nothing of this was kept';

const follows = (head: ChainHead, { seq, prev }: ChainEntry): boolean => seq === head.seq + 1 && prev === head.hash;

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
        id, open: restores.isOpen(id), head: state?.head ?? null, closing: state?.closing?.number ?? 0, aside: restores.aside(id).size, disputed: state !== undefined && this.isDisputed(id, state),
        missing: state === undefined ? { contents: [], files: [], epochs: [] } : this.e2e.missingParts(id, state),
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

  /** The signed entries with their member lists. No other content, and no project keys. */
  chain(projectId: string, after: number, actor: Actor): { entries: StoredEntry[]; head: ChainHead; open: boolean } {
    this.requireAccess(projectId, actor);
    if (!Number.isSafeInteger(after) || after < 0) throw new ValidationError('Invalid "after" value');
    const entries = this.db.e2e.entries(projectId, after, PAGE).map(({ entry, contents }) => ({
      entry, contents: contents.map((content, index) => (entry.changes[index]?.kind === 'members.update' ? content : null)),
    }));
    return { entries, head: this.stateOf(projectId)?.head ?? { seq: 0, hash: '' }, open: this.db.restores.isOpen(projectId) };
  }

  /** What is kept aside, for the owner to compare. All of it if nothing can be checked. */
  aside(projectId: string, from: number): { entries: StoredEntry[]; keys: WrappedKey[]; next: number | null } {
    const { restores } = this.db;
    const isDamaged = this.stateOf(projectId) === undefined;
    const all = [...isDamaged ? this.entriesOf(projectId) : [], ...restores.aside(projectId).values()];
    const entries: StoredEntry[] = [];
    let size = 0;
    for (const stored of all.slice(from)) {
      size += JSON.stringify(stored).length;
      if (entries.length > 0 && size > PAGE_SIZE) break;
      entries.push(stored);
    }
    const next = from + entries.length;
    const owners = [this.e2e.requireOwner(), ...this.e2e.formerOwners()].map(keyId);
    return { entries, keys: from === 0 ? [...restores.keys(projectId).values(), ...isDamaged ? restores.currentKeys(projectId) : []].filter(({ recipient }) => owners.includes(recipient)) : [], next: next < all.length ? next : null };
  }

  /**
   * Takes back signed entries, contents, files and project keys from the copy of
   * a client. No limit of time: they are old. Can be repeated and sent in parts.
   */
  deliver(projectId: string, input: unknown, actor: Actor): { head: ChainHead; wanted: string[]; refused: number } {
    const owner = this.e2e.requireOwner();
    this.requireAccess(projectId, actor);
    const { entries: given = [], keys = [], files = [] } = fieldsOf(input);
    if (![given, keys, files].every(Array.isArray)) throw new ValidationError('Malformed encrypted data');
    const delivered = checked(() => (given as unknown[]).map((each) => parseDelivered(each, projectId)));
    const before = this.stateOf(projectId);
    const isDamaged = before === undefined && this.db.e2e.projectIds().includes(projectId);
    if (before === undefined && !isDamaged) this.e2e.requireFreeId(projectId);
    let refused = 0;
    const after = checked(() => this.db.transaction(() => {
      const purged = this.purgesOf(projectId, before);
      const cleaned = delivered.map(({ entry, contents }) => ({ entry, contents: withoutPurged(entry, contents, purged) }));
      const isFilled = this.fill(projectId, cleaned);
      refused = this.putAside(projectId, cleaned, actor === 'person' ? undefined : actor.agentId);
      this.storeKeys(projectId, keys as WrappedKey[]);
      const nothing = emptyBoard(projectId, owner);
      let state = before ?? nothing;
      if (isFilled) {
        try {
          state = this.replay(this.entriesOf(projectId), projectId);
        } catch (error) {
          if (!isDamaged) throw error;
        }
      }
      // Still without a beginning that can be checked. What was delivered is kept
      if (isDamaged && state === nothing) { this.storeFiles(projectId, files as unknown[], purged); return state; }
      if (before === undefined || this.db.restores.isOpen(projectId)) state = this.continue(state);
      if (state.head.seq > 0) {
        this.updateKeys(projectId, state);
        // Perhaps only what was just delivered says so
        this.storeFiles(projectId, files as unknown[], this.purgesOf(projectId, state));
      }
      return state;
    }));
    this.e2e.remember(projectId, after.head.seq === 0 ? undefined : after);
    this.db.scrubIfPending();
    if (delivered.length > 0) this.audit(actor === 'person' ? null : actor.agentId, 'DELIVER', `/e2e/projects/${projectId}`, `${String(delivered.length)} entries, now at ${String(after.head.seq)}${refused === 0 ? '' : `, ${String(refused)} against the rules refused`}`);
    if (after.takeover !== null && after.takeover.status !== before?.takeover?.status) this.takeoverChanged(after.takeover);
    const wanted = [...this.namedFiles(projectId)].filter(([hash, ticketIds]) => ticketIds.every((ticketId) => isWanted(after, ticketId)) && this.db.e2e.file(projectId, hash) === undefined);
    return { head: after.head, wanted: wanted.map(([hash]) => hash), refused };
  }

  /**
   * The owner chooses the history that ends with this entry. It counts for the
   * clients only once the closing entry is signed, so the project is locked until then.
   */
  choose(projectId: string, input: unknown): { head: ChainHead } {
    const { hash } = fieldsOf(input);
    this.e2e.requireOwner();
    if (!this.db.e2e.projectIds().includes(projectId)) throw new NotFoundError('Project not found');
    const current = this.entriesOf(projectId);
    const known = new Map([...this.db.restores.aside(projectId), ...current.map((stored): [string, StoredEntry] => [entryHash(stored.entry), stored])]);
    const path: StoredEntry[] = [];
    for (let next = known.get(hash as string); next !== undefined; next = known.get(next.entry.prev)) path.unshift(next);
    if (path[0]?.entry.seq !== 1) throw new ConflictError('Entries of this history are missing, so it cannot be checked');
    const before = this.stateOf(projectId);
    const state = checked(() => this.replay(path, projectId));
    this.db.transaction(() => {
      const { e2e, restores } = this.db;
      const isSame = (index: number): boolean => current[index]?.entry.prev === path[index]?.entry.prev && index < current.length && index < path.length && entryHash((current[index] as StoredEntry).entry) === entryHash((path[index] as StoredEntry).entry);
      let common = 0;
      while (isSame(common)) common++;
      for (const { entry, contents } of current.slice(common)) restores.addAside(entry, contents);
      for (const key of restores.currentKeys(projectId)) restores.addKey(key);
      restores.shorten(projectId, common);
      for (const { entry, contents } of path.slice(common)) {
        e2e.addEntry(entry, contents);
        restores.removeAside(projectId, entryHash(entry));
      }
      restores.removeCurrentKeys(projectId);
      this.updateKeys(projectId, state);
      this.e2e.removePurged(projectId, this.purgesOf(projectId, state));
      restores.open(projectId);
      restores.stopAt(projectId, [...restores.aside(projectId).values()].some(({ entry }) => follows(state.head, entry)) ? state.head.hash : null);
    });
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
  private stateOf(projectId: string): BoardState | undefined {
    try {
      return this.e2e.stateOf(projectId);
    } catch {
      return undefined;
    }
  }

  private entriesOf(projectId: string): StoredEntry[] {
    const all: StoredEntry[] = [];
    for (let page = this.db.e2e.entries(projectId, 0, PAGE); page.length > 0; page = this.db.e2e.entries(projectId, all.length, PAGE)) all.push(...page);
    return all;
  }

  /** Deletions signed with a former key of the owner may be forged. They count only once the owner has confirmed the project. */
  private purgesOf(projectId: string, state: BoardState | undefined): ReturnType<typeof purgedIn> {
    return purgedIn(state !== undefined && isOutdated(state, this.e2e.requireOwner()) ? [] : this.entriesOf(projectId).map(({ entry }) => entry));
  }

  private isDisputed(projectId: string, state: BoardState): boolean {
    if (!this.e2e.isOwnerConfirmed() || !isOutdated(state, this.e2e.requireOwner())) return false;
    const { tickets, project } = purgedIn(this.entriesOf(projectId).map(({ entry }) => entry));
    return project || tickets.size > 0;
  }

  private replay(entries: readonly StoredEntry[], projectId: string): BoardState {
    const owner = this.e2e.requireOwner();
    const former = this.e2e.formerOwners();
    return entries.reduce((state, { entry, contents }) => applyEntry(state, entry, contents, owner, former), emptyBoard(projectId, owner));
  }

  /** Adds contents that were missing. Returns whether the history got more complete. */
  private fill(projectId: string, delivered: readonly StoredEntry[]): boolean {
    const current = new Map(this.entriesOf(projectId).map((stored) => [entryHash(stored.entry), stored]));
    let isFilled = false;
    for (const { entry, contents } of delivered) {
      const known = current.get(entryHash(entry));
      contents.forEach((content, index) => {
        if (content === null || known?.contents[index] !== null) return;
        this.db.restores.setContent(projectId, entry.seq, index, content);
        isFilled = true;
      });
    }
    return isFilled;
  }

  /**
   * Keeps every entry that is new. From an agent only what fits the rules: with its key
   * it can sign as much as it likes, and the owner has to look at all of it. What
   * nobody can check is only kept while a restore is open, because then a part of the
   * history can be missing. Returns how many entries were refused.
   */
  private putAside(projectId: string, delivered: readonly StoredEntry[], agentId: string | undefined): number {
    const { restores } = this.db;
    const current = this.entriesOf(projectId);
    const inHistory = new Set(current.map(({ entry }) => entryHash(entry)));
    const aside = restores.aside(projectId);
    const added = new Map<string, StoredEntry>();
    for (const stored of delivered) {
      const hash = entryHash(stored.entry);
      if (inHistory.has(hash)) continue;
      const earlier = aside.get(hash)?.contents;
      if (earlier === undefined) {
        added.set(hash, stored);
        continue;
      }
      const contents = stored.contents.map((content, index) => content ?? earlier[index] ?? null);
      restores.addAside(stored.entry, contents);
      // What comes next is checked with it, a member list for example
      aside.set(hash, { entry: stored.entry, contents });
    }
    if (agentId === undefined) {
      for (const { entry, contents } of added.values()) restores.addAside(entry, contents);
      return 0;
    }
    if (added.size === 0) return 0;
    const sender = `${agentId}/${projectId}`;
    const before = this.refused.get(sender) ?? 0;
    if (before >= MAX_REFUSED) throw new ConflictError(TOO_MUCH);
    const results = this.examine(projectId, current, aside, added);
    for (const [hash, { entry, contents }] of added) {
      const result = results.get(hash);
      if (result !== 'refused') restores.addAside(entry, contents, { agentId, isUnchecked: result === 'unchecked' });
    }
    const refused = [...results.values()].filter((result) => result === 'refused').length;
    this.refused.set(sender, before + refused);
    const own = restores.asideFrom(projectId, agentId);
    const parents = new Set([...restores.aside(projectId).values()].map(({ entry }) => entry.prev));
    const unchecked = own.filter(({ isUnchecked }) => isUnchecked).length;
    const histories = own.filter(({ hash, isUnchecked }) => !isUnchecked && !parents.has(hash)).length;
    if (unchecked > (current.length === 0 || restores.isOpen(projectId) ? MAX_UNCHECKED : 0) || histories > MAX_HISTORIES) {
      this.refused.set(sender, before + refused + 1);
      throw new ConflictError(TOO_MUCH);
    }
    return refused;
  }

  /** Checks what an agent has added as a client would. The part it has in common with the history is checked only once. */
  private examine(projectId: string, current: readonly StoredEntry[], aside: ReadonlyMap<string, StoredEntry>, added: ReadonlyMap<string, StoredEntry>): Map<string, 'checked' | 'unchecked' | 'refused'> {
    const owner = this.e2e.requireOwner();
    const former = this.e2e.formerOwners();
    const apply = (state: BoardState, { entry, contents }: StoredEntry): BoardState | undefined => {
      try {
        return applyEntry(state, entry, contents, owner, former);
      } catch {
        return undefined;
      }
    };
    // With what is aside already, as far as something of it comes before
    const others = new Map(added);
    for (const { entry } of added.values()) {
      let hash = entry.prev;
      for (let next = aside.get(hash); next !== undefined && !others.has(hash); next = aside.get(hash)) {
        others.set(hash, next);
        hash = next.entry.prev;
      }
    }
    const needed = new Set([...others.values()].map(({ entry }) => entry.prev));
    const last = current.reduce((found, { entry }, index) => (needed.has(entryHash(entry)) ? index : found), -1);
    // By hash of the entry they end with. Without one, nobody can say
    const states = new Map<string, BoardState | undefined>([['', emptyBoard(projectId, owner)]]);
    let state = states.get('');
    for (const stored of current.slice(0, last + 1)) {
      state = state === undefined ? undefined : apply(state, stored);
      const hash = entryHash(stored.entry);
      if (needed.has(hash)) states.set(hash, state);
    }
    const results = new Map<string, 'checked' | 'unchecked' | 'refused'>();
    for (const [hash, stored] of [...others].sort(([, a], [, b]) => a.entry.seq - b.entry.seq)) {
      const { entry, contents } = stored;
      const before = states.get(entry.prev);
      const after = before === undefined ? undefined : apply(before, stored);
      states.set(hash, after);
      // The first entry can be from other keys of the owner, and a missing member list makes the rest uncertain
      const isAgainstRules = results.get(entry.prev) === 'refused' || (before !== undefined && after === undefined && entry.seq > 1 && !contents.includes(null));
      if (added.has(hash)) results.set(hash, after !== undefined ? 'checked' : isAgainstRules ? 'refused' : 'unchecked');
    }
    return results;
  }

  /** Only keys that a signed member list names. They are encrypted for one member each. */
  private storeKeys(projectId: string, keys: readonly WrappedKey[]): void {
    if (keys.length === 0) return;
    const lists = [...this.entriesOf(projectId), ...this.db.restores.aside(projectId).values()].flatMap(({ contents }) => contents.flatMap((content) => content?.list ?? []));
    if (!keys.every((key) => key.projectId === projectId && lists.some((list) => isListedKey(list, key)))) throw new E2eError('A project key is not in a signed member list');
    for (const key of keys) this.db.restores.addKey(key);
  }

  /**
   * Hash of each large content, with every ticket that names it. The first one is where it came from.
   * What is aside only counts for hashes the history does not name: any member could have put them there.
   */
  private namedFiles(projectId: string): Map<string, string[]> {
    const namedIn = (stored: Iterable<StoredEntry>): Map<string, string[]> => {
      const named = new Map<string, string[]>();
      for (const change of [...stored].flatMap(({ entry }) => entry.changes)) {
        const hash = fileHashOf(change);
        if (hash !== undefined) named.set(hash, [...named.get(hash) ?? [], change.parentId as string]);
      }
      return named;
    };
    return new Map([...namedIn(this.db.restores.aside(projectId).values()), ...namedIn(this.entriesOf(projectId))]);
  }

  /** Large contents belong to the entry that names their hash. If one of the tickets was deleted for good, they are gone. */
  private storeFiles(projectId: string, files: readonly unknown[], purged: ReturnType<typeof purgedIn>): void {
    if (files.length === 0) return;
    const named = this.namedFiles(projectId);
    for (const given of files) {
      const envelope = parseEnvelope(given);
      const hash = envelopeHash(envelope);
      const [ticketId, ...others] = named.get(hash) ?? [];
      if (ticketId === undefined) throw new E2eError('A file does not belong to this project');
      if (!purged.project && ![ticketId, ...others].some((id) => purged.tickets.has(id))) this.db.restores.addFile(projectId, hash, ticketId, envelope);
    }
  }

  /** Adds whatever fits to the end. Stops where two different entries would fit: that is for the owner to decide. */
  private continue(start: BoardState): BoardState {
    const { restores, e2e } = this.db;
    const { projectId } = start;
    const owner = this.e2e.requireOwner();
    const former = this.e2e.formerOwners();
    let state = start;
    if (restores.stop(projectId) === state.head.hash) return state;
    const waiting = [...restores.aside(projectId).values()];
    for (;;) {
      const next = waiting.filter(({ entry }) => follows(state.head, entry)).flatMap((stored) => {
        try {
          const applied = applyEntry(state, stored.entry, stored.contents, owner, former);
          return [{ stored, applied }];
        } catch {
          // Not signed by a member, against the rules, or a member list is gone
          return [];
        }
      });
      const [only] = next;
      if (only === undefined || next.length > 1) return state;
      const { entry, contents } = only.stored;
      if (entry.seq === 1) {
        e2e.createProject(projectId);
        restores.open(projectId);
      }
      e2e.addEntry(entry, contents);
      restores.removeAside(projectId, entryHash(entry));
      const wasOutdated = isOutdated(state, owner);
      const before = state;
      state = only.applied;
      this.e2e.removePurged(projectId, wasOutdated ? this.purgesOf(projectId, state) : purgedIn([entry]));
      // Already closed after this restore, on another copy
      if (closingOf(entry)?.set === restores.dataSet()) restores.close(projectId);
      this.e2e.endChecks(before, state, closingOf(entry) !== undefined);
    }
  }

  /** The epochs of two histories can have the same number, so only the keys this one names count. */
  private updateKeys(projectId: string, state: BoardState): void {
    if (state.purged && !isOutdated(state, this.e2e.requireOwner())) { this.db.restores.removeKeys(projectId); this.db.restores.removeCurrentKeys(projectId); return; }
    const named = new Set(state.wrappedKeys.values());
    for (const [hash, key] of this.db.restores.keys(projectId)) if (named.has(hash)) this.db.e2e.addWrappedKey(key);
  }
}

/** Not what was deleted for good, but also what only another history has. */
const isWanted = ({ purged, tickets, usedIds }: BoardState, ticketId: string): boolean => !purged && (tickets.has(ticketId) || !usedIds.has(ticketId));



function parseDelivered(given: unknown, projectId: string): StoredEntry {
  const { entry: raw, contents: rawContents } = fieldsOf(given);
  const entry = parseEntry(raw);
  if (entry.projectId !== projectId) throw new E2eError('Entry belongs to another project');
  const contents: EntryContents = parseContents(entry, rawContents).map((content, index) => {
    const { sealed, plain } = entry.changes[index] as ChainChange;
    // Nothing to lose there
    if (Object.keys({ ...sealed, ...plain }).length === 0) return {};
    if (content !== null && !isContentOf(entry, index, content)) throw new E2eError('Content does not match the signed changes');
    return content;
  });
  return { entry, contents };
}
