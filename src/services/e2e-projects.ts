import type { AgentboardDB } from '../db/database.js';
import type { PairingRow, StoredProject } from '../db/e2e-store.js';
import { AccessError, applyAccess, emptyAccess, type AccessState, type OwnerLine as OwnerKeys, type Takeover } from '../e2e/access.js';
import { blockHash, FORMAT, SEALED_BLOCK_SIZE } from '../e2e/block.js';
import type { Decided } from '../e2e/directory.js';
import { E2eError, fromBase64 } from '../e2e/encoding.js';
import { entryHash, isEntrySigned, NewerFormatError, parseEntry, type Admin, type ChainHead, type Closing, type Entry, type ProjectCard } from '../e2e/entry.js';
import { wrappedKeyHash, type WrappedKey } from '../e2e/wrapped-key.js';
import { generateKeyPair, isSigned, keyId, keyPairFromSecret, parsePublicKeys, type KeyPair, type PublicKeys, type SecretKeys, type Signature } from '../e2e/keys.js';
import { continuesLine, formerOwners, isOutdated, isOwnerChangeSigned, type OwnerLine } from '../e2e/owner-change.js';
import type { StoredEntry, Submission } from '../e2e/wire.js';
import { pubsub, EVENTS } from '../graphql/pubsub.js';
import type { Agent } from '../types.js';
import type { StoredDirectory } from './project-directory.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from './errors.js';
import type { TakenOver } from './takeover-source.js';

/** Who asks: an agent, or a signed-in person who acts with the key of the owner. */
export type Actor = { readonly agentId: string } | 'person';

/** Somebody else was faster. The client reads the new entries and tries again. */
export class VersionConflictError extends ConflictError {
  override readonly code = 'version_conflict';
}

/** What was saved before the deletion of a readable project has to be checked again. */
export class SavedCopyChangedError extends ConflictError {
  override readonly code = 'saved_copy_changed';
}

/** The project still belongs to an earlier key of the owner. */
export class OwnerChangedConflict extends ConflictError {
  override readonly code = 'owner_changed';
}

/** A backup was restored. Only the owner can go on, first with the keys and then in each project. */
export class RestoreOpenError extends ConflictError {
  constructor(override readonly code: 'owner_unconfirmed' | 'restore_open', message: string) { super(message); }
}

/** The client signs again with the current time. */
export class OutdatedClaimError extends ConflictError {
  override readonly code = 'claim_outdated';
}

/** The client uses a newer format than this server knows. */
export class ServerOutdatedError extends ConflictError {
  override readonly code = 'server_outdated';
}

/** Too much from one agent. The owner is never limited, so that deleting and removing members always works. */
export class QuotaError extends ConflictError {
  constructor(override readonly code: 'too_fast' | 'quota_exceeded', message: string) { super(message); }
}

/** What is stored of the project does not add up. Unlike an error of the database, that stays so. */
export class DamagedError extends ConflictError {}

/** What one agent may store. */
export interface Quota {
  readonly blocksPerMinute: number;
  /** In one project, counting only what is still there. */
  readonly blocksPerProject: number;
}
/** 128 MiB in a minute, 1 GiB in a project. */
export const QUOTA: Quota = { blocksPerMinute: 16_384, blocksPerProject: 131_072 };

/** A project this version can read. */
export interface ProjectSummary { readonly id: string; readonly format: typeof FORMAT; readonly card: ProjectCard; readonly head: ChainHead; readonly deleted: boolean; readonly purged: boolean }
/** One of another format. Only a newer one has a card that says so, signed by the owner. */
export interface UnknownProject { readonly id: string; readonly format: number; readonly card: ProjectCard | null }

/** What is gone everywhere. */
export interface Missing { readonly blocks: readonly { readonly id: string; readonly seq: number; readonly index: number }[]; readonly epochs: readonly number[] }

export const DIRECTORY_SETTING = 'e2e_project_directory';
const OWNER_SETTING = 'e2e_owner_keys';
const OWNER_CHANGED = 'The owner has new keys. Nothing can be written with the earlier ones, nor in a project that was not changed to the new ones yet';
const LINE_SETTING = 'e2e_owner_line';
const SERVER_SETTING = 'e2e_server_secret_keys';
const UNCONFIRMED_SETTING = 'e2e_owner_unconfirmed';
const RESTORE_OPEN = 'The server was restored from a backup, and the owner has not decided yet which state of this project counts. Until then nothing can be changed. The owner opens "After a restore" in the local board';
const MAX_CLOCK_DIFFERENCE = 5 * 60_000;
const PAIRING_LIFETIME = 10 * 60_000;
const DAMAGED = 'The stored data of this project is damaged. Restore it from a backup';

export const fieldsOf = (input: unknown): Record<string, unknown> => (input ?? {}) as Record<string, unknown>;

/** Runs a check of untrusted input; anything malformed becomes one clear error. */
export function checked<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof NewerFormatError) throw new ServerOutdatedError(`This server does not know format ${String(error.format)} yet. Update the server`);
    if (error instanceof E2eError || error instanceof TypeError) throw new ValidationError(error instanceof E2eError ? error.message : 'Malformed encrypted data');
    if (error instanceof AccessError) throw error.code === 'invalid' ? new ValidationError(error.message) : new ConflictError(error.message);
    throw error;
  }
}

/**
 * End-to-end encrypted projects: checks signatures, members, order and blocks, and
 * carries out what the owner decides. What happens on the board is only in the
 * blocks, so the rules of the board are checked by the clients.
 */
export class E2eProjectService {
  private readonly states = new Map<string, AccessState>();
  /** Stored data that does not add up. Must not affect other projects. */
  private readonly damaged = new Set<string>();
  /** Blocks each agent has written in the current minute. */
  private written = { minute: 0, blocks: new Map<string, number>() };

  constructor(
    private readonly db: AgentboardDB,
    private readonly audit: (agentId: string | null, action: string, resource: string, details?: string) => void,
    private readonly access: { approve: (agentId: string, keys: PublicKeys) => void; issue: (agentId: string, keys: PublicKeys) => Agent & { access: string } },
    private readonly createAgent: (name: string, id?: string) => Agent,
    /** The readable projects: `check` may refuse a start, `changed` follows once it is stored. */
    private readonly sources: { check: (sourceId: string) => void; changed: (takeover: Takeover) => void },
    private readonly quota = QUOTA,
  ) {}

  // ---- Owner ----

  getOwner(): PublicKeys | null {
    const stored = this.db.getSetting(OWNER_SETTING);
    return stored === undefined ? null : JSON.parse(stored) as PublicKeys;
  }

  /** Signed by the current owner, for clients that have confirmed it. */
  getOwnerLine(): OwnerLine | null {
    const stored = this.db.getSetting(LINE_SETTING);
    return stored === undefined ? null : JSON.parse(stored) as OwnerLine;
  }

  /** Newest first. */
  formerOwners(): readonly PublicKeys[] {
    return this.getOwnerLine()?.former ?? [];
  }

  forgetOwner(): void {
    for (const setting of [OWNER_SETTING, LINE_SETTING, UNCONFIRMED_SETTING]) this.db.deleteSetting(setting);
  }

  /** The stored key can be an old one. It counts again once the admin has confirmed it with `setOwner`. */
  suspendOwner(): void {
    if (this.getOwner() !== null) this.db.setSetting(UNCONFIRMED_SETTING, '1');
  }

  isOwnerConfirmed(): boolean {
    return this.db.getSetting(UNCONFIRMED_SETTING) === undefined;
  }

  /** Without any check. The caller has compared signatures. */
  storeOwner(owner: PublicKeys, line: OwnerLine | null): void {
    this.db.setSetting(OWNER_SETTING, JSON.stringify(owner));
    if (line === null) this.db.deleteSetting(LINE_SETTING);
    else this.db.setSetting(LINE_SETTING, JSON.stringify({ former: line.former, sig: { ed25519: line.sig.ed25519, mldsa65: line.sig.mldsa65 } }));
  }

  /** What clients recognise this server by. Created once and kept with the data. */
  serverKeys(): KeyPair {
    const stored = this.db.getSetting(SERVER_SETTING);
    if (stored !== undefined) return keyPairFromSecret(JSON.parse(stored) as SecretKeys);
    const created = generateKeyPair();
    this.db.setSetting(SERVER_SETTING, JSON.stringify(created.secretKeys));
    this.audit(null, 'CREATE', `server key ${keyId(created.publicKeys)}`);
    return created;
  }

  /** Only the first one. Another one needs a signed change, see `owner-keys.ts`. After a restore, `approval` is that signature. */
  setOwner(input: unknown, line?: unknown, approval?: unknown): PublicKeys {
    const keys = checked(() => parsePublicKeys(input));
    const former = checked(() => formerOwners(keys, line));
    const current = this.getOwner();
    if (current !== null && !this.isOwnerConfirmed()) return this.confirmOwner(keys, former, current, line, approval);
    if (current !== null && keyId(current) !== keyId(keys)) throw new ConflictError('This server already has an owner with another key');
    if (current !== null) return keys;
    this.db.transaction(() => {
      this.storeOwner(keys, former.length === 0 ? null : line as OwnerLine);
      // Left by somebody whose keys were forgotten: no client of this owner could ever follow it
      const directory = this.db.getSetting(DIRECTORY_SETTING);
      if (directory !== undefined && ![keys, ...former].some((known) => keyId(known) === (JSON.parse(directory) as StoredDirectory).directory.owner)) this.db.deleteSetting(DIRECTORY_SETTING);
    });
    this.audit(null, 'CREATE', `owner key ${keyId(keys)}`);
    return keys;
  }

  /** After a restore: the same key, or a newer one the stored one agrees to. The admin key alone must not exchange the owner. */
  private confirmOwner(keys: PublicKeys, former: readonly PublicKeys[], current: PublicKeys, line: unknown, approval: unknown): PublicKeys {
    const isSame = keyId(keys) === keyId(current);
    if (!isSame && !continuesLine(former, current, this.formerOwners())) throw new ConflictError('The owner key in the backup is not one of the earlier keys of this owner');
    if (!isSame && !checked(() => isOwnerChangeSigned(approval as Signature, current, keys, former))) throw new ValidationError('The change is not signed by the owner key in the backup');
    this.db.transaction(() => {
      if (!isSame) this.storeOwner(keys, line as OwnerLine);
      this.db.deleteSetting(UNCONFIRMED_SETTING);
    });
    this.checkAgain();
    this.audit(null, 'CONFIRM', `owner key ${keyId(keys)}`);
    return keys;
  }

  /** The projects were checked with other keys of the owner. */
  checkAgain(): void {
    this.states.clear();
    this.damaged.clear();
  }

  requireOwner(): PublicKeys {
    const owner = this.getOwner();
    if (owner === null) throw new ConflictError('Encrypted projects are not set up on this server yet');
    if (!this.isOwnerConfirmed()) throw new RestoreOpenError('owner_unconfirmed', 'The server was restored from a backup. The owner opens the local board and confirms the keys with the admin key first');
    return owner;
  }

  // ---- Reading ----

  canRead(projectId: string, actor: Actor): boolean {
    const state = this.stateOf(projectId);
    if (state === undefined) return false;
    // The list may be older than the removal of a member
    return actor === 'person' || (!this.db.restores.isOpen(projectId) && state.members.some((member) => member.agentId === actor.agentId));
  }

  /** Also what this version cannot open: it must not look as if it was gone. */
  list(actor: Actor): (ProjectSummary | UnknownProject)[] {
    const isUsable = (id: string): boolean => {
      try {
        return this.canRead(id, actor);
      } catch (error) {
        if (error instanceof DamagedError) return false;
        throw error;
      }
    };
    const known = this.db.e2e.projects().flatMap(({ id, format, card }: StoredProject): (ProjectSummary | UnknownProject)[] => {
      if (format !== FORMAT) return [{ id, format, card }];
      if (!isUsable(id)) return [];
      const { head, deleted, purged } = this.stateOf(id) as AccessState;
      return [{ id, format: FORMAT, card, head, deleted: deleted !== null, purged }];
    });
    return [...known, ...(actor === 'person' ? this.db.e2e.unreadableIds().map((id) => ({ id, format: 1, card: null })) : [])];
  }

  /** Whole entries in their order. Which blocks belong together inside of one stays unknown, so there is no way to ask for a part. */
  read(projectId: string, after: number, actor: Actor): { entries: StoredEntry[]; keys: WrappedKey[]; head: ChainHead } {
    const state = this.requireReadable(projectId, actor);
    if (!Number.isSafeInteger(after) || after < 0) throw new ValidationError('Invalid "after" value');
    // Everyone keeps those of the owner as well: after a restore, nobody else could bring them back
    const own = [...(actor === 'person' ? [] : state.members.filter((member) => member.agentId === actor.agentId).map((member) => keyId(member.keys))), keyId(state.owner)];
    // One that was replaced since would only look forged
    return { entries: this.db.e2e.entries(projectId, after), keys: own.flatMap((id) => this.db.e2e.wrappedKeys(projectId, id)).filter(isExpectedIn(state)), head: state.head };
  }

  /** Read from the chain of the new project only. A rejected takeover leaves no trace on the old one. */
  takeoverOf(sourceId: string): TakenOver | undefined {
    let running: TakenOver | undefined;
    const released: TakenOver[] = [];
    const owner = this.getOwner();
    const decisionOn = (id: string): Decided | undefined => (owner === null ? undefined : this.db.restores.decided(id, keyId(owner)));
    // All of them together: rejecting one ends only its own protection. The released one is where work goes on
    for (const projectId of this.db.e2e.takeoversOf(sourceId)) {
      const decided = decisionOn(projectId);
      if (decided?.as === 'givenUp' && decided.of === sourceId) continue;
      let status: Takeover['status'] = 'running';
      let sourceDeleted: true | undefined;
      try {
        ({ status, sourceDeleted } = this.stateOf(projectId)?.takeover as Takeover);
      } catch {
        // Damaged: nobody knows how it ended, so the old project stays locked
      }
      if (status === 'rejected') continue;
      const found = { projectId, status, ...(sourceDeleted === undefined ? {} : { sourceDeleted }) };
      if (status === 'released') released.push(found);
      else running ??= found;
    }
    const chosen = decisionOn(sourceId);
    const target = released.length < 2 ? released[0] : released.find(({ projectId }) => chosen?.as === 'target' && chosen.of === projectId);
    // Two of them after a restore: the owner says in the directory which one it is
    return target ?? (released[0] === undefined ? running : { projectId: released[0].projectId, status: 'released', candidates: released.map(({ projectId }) => projectId) });
  }

  /** Whether its history can be read and checked from the beginning. */
  isCheckable(projectId: string): boolean {
    try {
      return this.stateOf(projectId) !== undefined;
    } catch (error) {
      if (error instanceof DamagedError) return false;
      throw error;
    }
  }

  // ---- Writing ----

  create(input: unknown, actor: Actor): ChainHead {
    if (actor !== 'person') throw new ConflictError('Only the owner can create encrypted projects');
    const { entry } = checked(() => parseSubmission(input));
    if (this.stateOf(entry.projectId) === undefined) this.requireFreeId(entry.projectId);
    return this.append(entry.projectId, input, actor);
  }

  /**
   * Somebody can have made a readable project with the id of an encrypted one that
   * this server lost. The signed directory says whose id it is, but only a person
   * removes the other one.
   */
  requireFreeId(id: string): void {
    if (!this.db.e2e.isIdUsed(id)) return;
    if (!this.db.restores.isEncrypted(id)) throw new ConflictError('This project id is already used');
    if (!this.db.e2e.isPurged(id)) throw new ConflictError('A project without encryption has the id of this encrypted project. Look at it, delete it, and remove it for good in the trash. Then this project can come back');
  }

  /**
   * Adds one entry, completely or not at all. A repeated request changes nothing.
   * `deleteSource` belongs to the entry that deletes the readable project, and to no other.
   */
  append(projectId: string, input: unknown, actor: Actor, deleteSource?: () => void): ChainHead {
    const owner = this.requireOwner();
    const { entry, blocks, keys } = checked(() => parseSubmission(input));
    const { admin = {}, author } = entry;
    const known = this.stateOf(projectId);
    const state = known ?? emptyAccess(projectId, owner);
    // Perhaps the owner has removed it since the backup, but that is not known yet
    if (actor !== 'person' && this.db.restores.isOpen(projectId) && state.members.some(({ agentId }) => agentId === actor.agentId)) throw new RestoreOpenError('restore_open', RESTORE_OPEN);
    if (known !== undefined) this.requireReadable(projectId, actor);
    else if (actor !== 'person' || entry.seq !== 1) throw new NotFoundError('Project not found');

    const isChange = admin.owner === true;
    const writer = state.authors.get(author) ?? (isChange && author === keyId(owner) ? { agentId: null } : undefined);
    if (writer === undefined && this.formerOwners().some((each) => keyId(each) === author)) throw new OwnerChangedConflict(OWNER_CHANGED);
    // A person writes with the key of the owner or of one of the owner's computers
    if (writer === undefined || (actor === 'person' ? writer.agentId !== null && !('computer' in writer) : writer.agentId !== actor.agentId)) throw new ConflictError('The change is signed with a key that does not belong to you');
    const earlier = this.db.e2e.entryOf(projectId, entry.operationId);
    if (earlier !== undefined) {
      if (earlier.author !== author) throw new ConflictError('This operation id was already used');
      return { seq: earlier.seq, hash: entryHash(earlier) };
    }
    if ((admin.takeover?.step === 'delete-source') !== (deleteSource !== undefined)) throw new ForbiddenError('Only the entry that deletes the old project can do that, together with the admin key');
    const { close } = admin;
    if (close === undefined && !isChange && this.db.restores.isOpen(projectId)) throw new RestoreOpenError('restore_open', RESTORE_OPEN);
    if (close !== undefined && close.set !== this.db.restores.dataSet()) throw new ConflictError('The closing entry is for other data. A backup was restored in the meantime');
    if (entry.seq !== state.head.seq + 1 || entry.prev !== state.head.hash) throw new VersionConflictError('The project was changed in the meantime');
    if (!isChange && isOutdated(state, owner)) throw new OwnerChangedConflict(OWNER_CHANGED);
    if (Math.abs(Date.now() - entry.time) > MAX_CLOCK_DIFFERENCE) throw new ValidationError('The clock of this computer differs by more than five minutes from the server');

    const next = checked(() => this.apply(state, entry));
    // Also if the owner went back to a history without that order. The change to new keys only comes before it
    if (!isChange && !next.purged && this.goneIn(projectId)(EVERYTHING)) throw new ConflictError('This project was removed for good. Nothing can be added to it any more');
    checked(() => {
      checkBlocks(entry, blocks);
      // Also not one that was removed, or that only another history has
      if (entry.blocks.some(({ id }) => this.db.e2e.isBlockKnown(projectId, id))) throw new E2eError('A block was already used');
      requireKeys(entry, keys);
      this.requireKnownBlocks(projectId, admin.remove?.blocks ?? []);
    });
    const takeover = next.takeover === state.takeover ? null : next.takeover;
    if (takeover?.status === 'running' && state.takeover === null) {
      if (this.takeoverOf(takeover.source) !== undefined) throw new ConflictError('This project is already being taken over, or that is finished');
      this.sources.check(takeover.source);
    }
    if (isChange || close !== undefined) checked(() => { this.requireExactLosses(projectId, state, next, admin); });
    if (close !== undefined) this.requireKnownClosings(projectId, owner, close);
    if (actor !== 'person') this.requireRoom(projectId, actor.agentId, author, entry.blocks.length);
    this.db.transaction(() => {
      if (known === undefined) this.db.e2e.createProject(projectId, admin.card as ProjectCard);
      else if (admin.card !== undefined) this.db.e2e.setCard(projectId, admin.card);
      this.db.e2e.addEntry(entry, blocks);
      for (const key of keys) this.db.e2e.addWrappedKey(key);
      if (close !== undefined) {
        this.db.restores.close(projectId);
        this.db.restores.dropAside(projectId, this.db.restores.unchecked(projectId));
      } else if (this.db.restores.isResumed(projectId)) this.db.restores.close(projectId);
      this.endChecks(state, next, close !== undefined);
      // What was deleted with the former key counts from here on
      if (isRemoving(admin)) this.removeForGood(next);
      deleteSource?.();
    });
    this.states.set(projectId, next);
    if (actor !== 'person') this.written.blocks.set(actor.agentId, (this.written.blocks.get(actor.agentId) ?? 0) + entry.blocks.length);
    this.db.scrubIfPending();
    // Nothing here says what the change is about. A computer of the owner is no agent of this server
    this.audit(actor === 'person' ? null : actor.agentId, 'ENCRYPTED', `/e2e/projects/${projectId}`, describe(entry));
    // Who follows the project fetches what is missing, as after a gap
    pubsub.publish(EVENTS.ENCRYPTED_ENTRY_ADDED, { projectId, head: next.head, stored: blocks.length > LARGEST_EVENT ? null : { entry, blocks } });
    if (takeover !== null && (close === undefined || takeover.status !== state.takeover?.status)) this.sources.changed(takeover);
    return next.head;
  }

  private requireRoom(projectId: string, agentId: string, author: string, count: number): void {
    const minute = Math.floor(Date.now() / 60_000);
    if (this.written.minute !== minute) this.written = { minute, blocks: new Map() };
    const written = this.written.blocks.get(agentId) ?? 0;
    // The first one always, or the largest could never be written
    if (written > 0 && written + count > this.quota.blocksPerMinute) throw new QuotaError('too_fast', 'This agent has written too much in the last minute. Nothing was changed, try again in a minute');
    this.requireShare(projectId, author, count);
  }

  /** Deleting for good makes room again. */
  requireShare(projectId: string, author: string, count: number): void {
    if (this.db.e2e.countBlocks(projectId, author) + count > this.quota.blocksPerProject) throw new QuotaError('quota_exceeded', 'This agent has stored too much in this project. The owner can delete something of it for good');
  }

  /**
   * Whoever a later access list leaves out no longer compares anything either. The
   * closing entry itself ends nothing: agents that are not back yet need it to follow.
   */
  endChecks(before: AccessState, { projectId, members }: AccessState, isClosing: boolean): void {
    if (isClosing || members === before.members || this.db.restores.isOpen(projectId)) return;
    this.db.restores.keepChecks(projectId, members.map(({ agentId }) => agentId));
  }

  /**
   * Deletes what the project has removed for good, also what is kept of other
   * histories. Orders of a former owner key may be forged, so they wait until the
   * owner has confirmed the project.
   */
  removeForGood(state: AccessState): void {
    const { projectId, purged, removed } = state;
    const owner = this.requireOwner();
    if (isOutdated(state, owner)) return;
    const { e2e, restores } = this.db;
    // It stays in force if the owner goes back to a history that does not have it
    const done = e2e.removedIds(projectId, keyId(owner));
    const ids = purged ? [EVERYTHING] : [...removed].filter((id) => !done.has(id));
    e2e.addRemoved(projectId, ids, keyId(owner));
    const count = purged ? e2e.removeAllBlocks(projectId) + e2e.removeWrappedKeys(projectId) + restores.removeKeys(projectId) : e2e.removeBlocks(projectId, ids);
    // Rewriting the file is expensive, so only if something was still there
    if (count === 0) return;
    this.db.setSetting('scrub_pending', '1');
  }

  /** Whether the owner has removed a block for good, in any history. */
  goneIn(projectId: string): (id: string) => boolean {
    const done = this.db.e2e.removedIds(projectId, keyId(this.requireOwner()));
    return (id) => done.has(EVERYTHING) || done.has(id);
  }

  /** What neither the server nor any delivered copy has. */
  missingParts(state: AccessState): Missing {
    const { projectId, purged, removed, lost, lostEpochs, owner, epoch: last } = state;
    if (purged) return { blocks: [], epochs: [] };
    const own = new Set(this.db.e2e.wrappedKeys(projectId, keyId(owner)).filter(isExpectedIn(state)).map(({ epoch }) => epoch));
    return {
      blocks: this.db.e2e.emptyBlocks(projectId).filter(({ id }) => !removed.has(id) && !lost.has(id)),
      epochs: Array.from({ length: last }, (_, index) => index + 1).filter((epoch) => !own.has(epoch) && !lostEpochs.has(epoch)),
    };
  }

  /**
   * The owner accepts exactly what is gone: nothing may be left open, and nothing given
   * up that is there. A project key can come back with the entry, wrapped again. Without its head or its project key, nobody could say later which
   * ticket a block belongs to. So everything of such an entry has to be removed for good.
   */
  private requireExactLosses(projectId: string, before: AccessState, after: AccessState, { access, close, remove, lostEpochs = [] }: Admin): void {
    const exact = (ok: boolean): void => { if (!ok) throw new AccessError('changed', 'The list of lost content is not exactly what is missing. Look at the project again'); };
    const { blocks, epochs: missingEpochs } = after.purged ? { blocks: [], epochs: [] } : this.missingParts(before);
    // The rules have checked that members come with both kinds of entries, unless the project is gone
    const epochs = missingEpochs.filter((epoch) => !Object.hasOwn((access as NonNullable<Admin['access']>).keys, `${String(epoch)}/${keyId(after.owner)}`));
    exact(JSON.stringify(lostEpochs) === JSON.stringify(epochs));
    const removed = new Set([...before.removed, ...remove?.blocks ?? []]);
    const given = new Set(close?.lost);
    const [missing, headless] = [new Set(blocks.map(({ id }) => id)), new Set(close === undefined ? [] : blocks.filter(({ index }) => index === 0).map(({ seq }) => seq))];
    // What was removed for good in another history is not lost. It is removed in this one too
    const isGone = this.goneIn(projectId);
    exact([...given].every((id) => missing.has(id) && !removed.has(id) && !isGone(id)));
    exact(close === undefined || [...missing].every((id) => given.has(id) || removed.has(id)));
    if (epochs.length === 0 && headless.size === 0) return;
    for (const { seq, epoch, blocks: named } of this.db.e2e.chain(projectId)) {
      if (headless.has(seq) || epochs.includes(epoch)) exact(named.every(({ id }) => removed.has(id)));
    }
  }

  /** Of any history, or named by a decision of the owner in one whose other entries are missing. */
  private requireKnownBlocks(projectId: string, ids: readonly string[]): void {
    const unknown = ids.filter((id) => !this.db.e2e.isBlockKnown(projectId, id));
    if (unknown.length === 0) return;
    const named = new Set([...this.db.restores.aside(projectId)].flatMap(({ admin }) => admin?.remove?.blocks ?? []));
    if (!unknown.every((id) => named.has(id))) throw new E2eError('A block to remove does not belong to this project');
  }

  /**
   * Clients follow a closing entry only if it outnumbers and names those they know.
   * Only what the current key has signed: with an earlier one, somebody else could
   * have used up all numbers.
   */
  private requireKnownClosings(projectId: string, owner: PublicKeys, { number, dropped }: Closing): void {
    const others = [...this.db.restores.aside(projectId)].filter((entry) => entry.admin?.close !== undefined && isEntrySigned(entry, owner));
    // Without any common entry there is nothing to name, and no client that knows it follows
    const isApart = (entry: Entry): boolean => {
      let first: Entry | undefined = entry;
      while (first !== undefined && first.seq > 1) first = this.db.restores.asideAt(projectId, first.prev);
      return first !== undefined;
    };
    const isNamed = (entry: Entry): boolean => number > (entry.admin?.close?.number as number) && (dropped.some((other) => other.hash === entryHash(entry) && other.number === entry.admin?.close?.number) || isApart(entry));
    const isShared = ({ common }: Closing['dropped'][number]): boolean => {
      const entry = this.db.e2e.entryAt(projectId, common.seq);
      return entry !== undefined && entryHash(entry) === common.hash;
    };
    if (!others.every(isNamed) || !dropped.every(isShared)) throw new ConflictError('The closing entry does not name every closing entry of the other histories. Look at the project again');
  }

  // ---- Pairing ----

  /** For a known agent (`agentId`), or for a new one with a `name`. */
  startPairing(input: unknown): { expiresAt: number; agentId: string } {
    const { pairingId, agentId: known, name } = fieldsOf(input);
    if (typeof pairingId !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(pairingId)) throw new ValidationError('Invalid pairing id');
    this.requireOwner();
    const isSuspended = this.db.restores.suspended().some(({ id }) => id === known);
    const existing = typeof known === 'string' ? this.db.getAgentById(known) : undefined;
    // Set up after the backup: the server has forgotten it, but the owner has signed its name and id
    const forgotten = typeof known === 'string' && existing === undefined ? this.signedName(known) : undefined;
    if (known !== undefined && !isSuspended && existing?.deactivatedAt !== null && forgotten === undefined) throw new NotFoundError('Agent not found');
    if (this.db.e2e.getPairing(pairingId) !== undefined) throw new ConflictError('This pairing id was already used');
    const agentId = forgotten !== undefined ? this.createAgent(forgotten, known as string).id : (known as string | undefined) ?? this.createAgent(name as string).id;
    const expiresAt = Date.now() + PAIRING_LIFETIME;
    this.db.e2e.createPairing(pairingId, agentId, expiresAt);
    return { expiresAt, agentId };
  }

  /** The newest name of an agent in the access lists of the owner, also in histories that do not count. */
  private signedName(agentId: string): string | undefined {
    const line = [this.requireOwner(), ...this.formerOwners()];
    let newest: { time: number; name: string } | undefined;
    const look = (entries: Iterable<Entry>): void => {
      for (const entry of entries) {
        const member = entry.admin?.access?.members.find((each) => each.agentId === agentId && each.computer !== true);
        if (member !== undefined && entry.time >= (newest?.time ?? 0) && line.some((owner) => isEntrySigned(entry, owner))) newest = { time: entry.time, name: member.name };
      }
    };
    for (const id of new Set([...this.db.e2e.projectIds(), ...this.db.restores.asideProjects()])) {
      look(this.db.e2e.chain(id));
      look(this.db.restores.aside(id));
    }
    return newest?.name;
  }

  /** Public step: whoever has the code asks once. Later, different requests fail. */
  requestPairing(pairingId: string, input: unknown): void {
    this.requirePairing(pairingId);
    const { keys, commitment, proof, host } = fieldsOf(input);
    if (![commitment, proof].every((value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) || typeof host !== 'string' || host.length > 100) throw new ValidationError('Invalid pairing request');
    const request = JSON.stringify({ keys: checked(() => parsePublicKeys(keys)), commitment, proof, host });
    if (this.db.e2e.setPairingValue(pairingId, 'request', request) !== request) throw new ConflictError('This pairing code was already used');
  }

  /** For both sides; contains nothing secret. */
  pairingStatus(pairingId: string): Pick<PairingRow, 'ownerNonce' | 'agentNonce'> & { request: unknown; approval: unknown; owner: PublicKeys; line: OwnerLine | null } {
    const { request, ownerNonce, agentNonce, approval } = this.requirePairing(pairingId);
    const parse = (value: string | null): unknown => (value === null ? null : JSON.parse(value));
    return { request: parse(request), ownerNonce, agentNonce, approval: parse(approval), owner: this.requireOwner(), line: this.getOwnerLine() };
  }

  answerPairing(pairingId: string, input: unknown): void {
    if (this.requirePairing(pairingId).request === null) throw new ConflictError('Nobody has used the pairing code yet');
    this.storeNonce(pairingId, 'ownerNonce', input);
  }

  revealPairing(pairingId: string, input: unknown): void {
    if (this.requirePairing(pairingId).ownerNonce === null) throw new ConflictError('The owner has not answered yet');
    this.storeNonce(pairingId, 'agentNonce', input);
  }

  private storeNonce(pairingId: string, field: 'ownerNonce' | 'agentNonce', input: unknown): void {
    const { nonce } = fieldsOf(input) as { nonce?: unknown };
    checked(() => fromBase64(nonce, 32));
    if (this.db.e2e.setPairingValue(pairingId, field, nonce as string) !== nonce) throw new ConflictError('This pairing already has another value');
  }

  approvePairing(pairingId: string, input: unknown): void {
    const pairing = this.requirePairing(pairingId);
    if (pairing.agentNonce === null || pairing.request === null) throw new ConflictError('The agent is not ready yet');
    const { approval, signature } = fieldsOf(input) as { approval?: { pairingId?: unknown; agent?: unknown; agentId?: unknown }; signature?: Signature };
    const { keys } = JSON.parse(pairing.request) as { keys: PublicKeys };
    if (approval?.pairingId !== pairingId || approval.agent !== keyId(keys) || approval.agentId !== pairing.agentId) throw new ValidationError('The approval is for another pairing');
    if (signature === undefined || !isSigned('pairing-approval', approval as Parameters<typeof isSigned>[1], signature, this.requireOwner())) throw new ValidationError('The approval is not signed by the owner');
    // A repeated approval must not take back what the agent has collected since
    if (pairing.approval !== null) return;
    // Together: with the approval alone, the API key would count without the key pair
    pubsub.afterwards(() => { this.db.transaction(() => {
      this.db.e2e.setPairingValue(pairingId, 'approval', JSON.stringify({ approval, signature }));
      this.access.approve(pairing.agentId, keys);
    }); });
    this.audit(null, 'PAIR', `agent ${pairing.agentId}`);
  }

  rejectPairing(pairingId: string): void {
    this.requirePairing(pairingId);
    this.db.e2e.rejectPairing(pairingId);
  }

  /** Hands the API key and the first access value to whoever holds the approved key pair. A repeated claim replaces it. */
  claimPairing(pairingId: string, input: unknown): Agent & { access: string } {
    const { request, approval, agentId, claimedAt } = this.requirePairing(pairingId);
    if (approval === null || request === null) throw new ConflictError('The owner has not approved yet');
    const { time, signature } = fieldsOf(input) as { time?: unknown; signature?: Signature };
    const { keys } = JSON.parse(request) as { keys: PublicKeys };
    if (typeof time !== 'number' || Math.abs(Date.now() - time) > MAX_CLOCK_DIFFERENCE || signature === undefined || !isSigned('pairing-claim', { pairingId, time }, signature, keys)) throw new ValidationError('The claim is not signed by the approved agent');
    // Held back on the way and delivered late. It must neither replace the newer key nor look like a copy
    if (time <= claimedAt) throw new OutdatedClaimError('A newer claim was already accepted');
    // Not in one transaction: its error would undo the block of a copy
    const issued = this.access.issue(agentId, keys);
    this.db.e2e.setClaimed(pairingId, time);
    return issued;
  }

  private requirePairing(id: string): PairingRow {
    const pairing = this.db.e2e.getPairing(id);
    if (pairing === undefined || pairing.expiresAt < Date.now() || pairing.rejected !== 0) throw new NotFoundError('This pairing code is unknown, expired or was rejected');
    return pairing;
  }

  // ---- State ----

  private requireReadable(projectId: string, actor: Actor): AccessState {
    if (!this.canRead(projectId, actor)) throw new NotFoundError('Project not found');
    return this.stateOf(projectId) as AccessState;
  }

  /** After a change of the stored entries. Without a state, they are checked again. */
  remember(projectId: string, state?: AccessState): void {
    this.damaged.delete(projectId);
    if (state === undefined) this.states.delete(projectId);
    else this.states.set(projectId, state);
  }

  stateOf(projectId: string): AccessState | undefined {
    const cached = this.states.get(projectId);
    if (cached !== undefined) return cached;
    const owner = this.getOwner();
    if (owner === null) return undefined;
    if (this.damaged.has(projectId)) throw new DamagedError(DAMAGED);
    let state = emptyAccess(projectId, owner);
    try {
      for (const entry of this.db.e2e.chain(projectId)) state = this.apply(state, entry, owner);
    } catch (error) {
      // The next time it may be readable again
      if ((error as Error).name === 'SqliteError') throw error;
      this.damaged.add(projectId);
      console.error(`Encrypted project ${projectId} cannot be read: ${(error as Error).message}`);
      throw new DamagedError(DAMAGED);
    }
    if (state.head.seq === 0) return undefined;
    this.states.set(projectId, state);
    return state;
  }

  /** The state after an entry that continues the stored history. */
  apply(state: AccessState, entry: Entry, owner = this.requireOwner(), isVerified = false): AccessState {
    const line: OwnerKeys = [owner, ...this.formerOwners()];
    return applyAccess(state, entry, line, (id) => {
      const place = this.db.e2e.placeOf(state.projectId, id);
      return place !== undefined && place.seq < entry.seq ? place : undefined;
    }, isVerified);
  }
}

/** Whether the owner still uses this wrapped key: it was not replaced since. */
const isExpectedIn = ({ wrappedKeys }: AccessState) => (key: WrappedKey): boolean => wrappedKeys.get(`${String(key.epoch)}/${key.recipient}`) === wrappedKeyHash(key);

/** In the list of removed blocks: the whole project. */
const EVERYTHING = '*';

/** So many blocks go to everybody at once: 256 KiB. Of larger entries, only their place is sent. */
const LARGEST_EVENT = 32;

/** Whether blocks are to be deleted now: ordered here, or before with a key that counts only from here on. */
export const isRemoving = ({ remove, project, owner }: Admin): boolean => remove !== undefined || project?.step === 'purge' || owner === true;

function parseSubmission(input: unknown): Submission {
  const { entry, blocks, keys = [] } = fieldsOf(input);
  if (!Array.isArray(blocks) || !blocks.every((block) => Buffer.isBuffer(block)) || !Array.isArray(keys)) throw new E2eError('Malformed encrypted data');
  return { entry: parseEntry(entry), blocks, keys: keys.map(parseWrappedKey) };
}

/** Only what is known: the server stores nothing that nobody has signed. Whether it is right, its hash says. */
export function parseWrappedKey(value: unknown): WrappedKey {
  const { projectId, epoch, recipient, kem, nonce, ct } = value as WrappedKey;
  return { projectId, epoch, recipient, kem: { x25519: kem.x25519, mlkem1024: kem.mlkem1024 }, nonce, ct };
}

/** The bytes are exactly those the author has signed. */
export function checkBlocks({ blocks: refs }: Entry, blocks: readonly (Buffer | null)[]): void {
  const isRight = refs.length === blocks.length && refs.every(({ hash }, index) => {
    const data = blocks[index] ?? null;
    return data === null || (data.length === SEALED_BLOCK_SIZE && blockHash(data) === hash);
  });
  if (!isRight) throw new E2eError('A block does not match the signed entry');
}

/** Whether the owner has signed this wrapped key in the entry. */
export function isListedKey({ projectId, admin }: Entry, key: WrappedKey): boolean {
  const { access } = admin ?? {};
  const place = `${String(key.epoch)}/${key.recipient}`;
  return access !== undefined && key.projectId === projectId && Object.hasOwn(access.keys, place) && access.keys[place] === wrappedKeyHash(key);
}

/** With every new access list, each member gets the keys the owner signed. */
function requireKeys(entry: Entry, keys: readonly WrappedKey[]): void {
  if (!keys.every((key) => isListedKey(entry, key))) throw new E2eError('A project key is not in the signed access list');
  const given = new Set(keys.map((key) => `${String(key.epoch)}/${key.recipient}`));
  if (!Object.keys(entry.admin?.access?.keys ?? {}).every((place) => given.has(place))) throw new E2eError('A project key is missing');
}

/** For the log: the number of the entry, and decisions the server carries out. */
function describe({ seq, admin = {} }: Entry): string {
  const steps = Object.entries(admin).filter(([name]) => name !== 'card').map(([name, value]) => (name === 'project' || name === 'takeover' ? `${name} ${(value as { step: string }).step}` : name));
  return [`entry ${String(seq)}`, ...steps].join(', ');
}
