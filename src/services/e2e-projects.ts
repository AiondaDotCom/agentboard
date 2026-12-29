import type { AgentboardDB } from '../db/database.js';
import type { PairingRow, StoredEntry } from '../db/e2e-store.js';
import { pubsub, EVENTS } from '../graphql/pubsub.js';
import { applyEntry, BoardRuleError, emptyBoard, parseContents, ticketIdOf, type BoardState, type EntryContents } from '../e2e/board.js';
import { checkFiles, filesOf } from '../e2e/attachments.js';
import { entryHash, isEntrySigned, parseEntry, type ChainChange, type ChainEntry, type ChainHead, type Closing } from '../e2e/chain.js';
import { E2eError, fromBase64 } from '../e2e/encoding.js';
import type { Envelope, WrappedKey } from '../e2e/envelope.js';
import { generateKeyPair, isSigned, keyId, keyPairFromSecret, parsePublicKeys, type KeyPair, type PublicKeys, type SecretKeys, type Signature } from '../e2e/keys.js';
import { isListedKey, type MemberList } from '../e2e/membership.js';
import { closingOf, partKey, purgedBy, purgedIn, type MissingPart } from '../e2e/restore.js';
import { continuesLine, formerOwners, isOutdated, isOwnerChange, isOwnerChangeSigned, type OwnerLine } from '../e2e/owner-change.js';
import type { Agent } from '../types.js';
import { DELETE_SOURCE, type Takeover } from '../e2e/takeover.js';
import type { StoredDirectory } from './project-directory.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from './errors.js';
import type { TakenOver } from './takeover-source.js';

/** Who asks: an agent, or a signed-in person who acts with the key of the owner. */
export type Actor = { readonly agentId: string } | 'person';

/** Somebody else was faster. The client reads the new entries and tries again. */
export class VersionConflictError extends ConflictError {
  override readonly code = 'version_conflict';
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

export interface ProjectSummary { readonly id: string; readonly head: ChainHead; readonly deleted: boolean; readonly purged: boolean }

export const DIRECTORY_SETTING = 'e2e_project_directory';
const OWNER_SETTING = 'e2e_owner_keys';
const OWNER_CHANGED = 'The owner has new keys. Nothing can be written with the earlier ones, nor in a project that was not changed to the new ones yet';
const LINE_SETTING = 'e2e_owner_line';
const SERVER_SETTING = 'e2e_server_secret_keys';
const UNCONFIRMED_SETTING = 'e2e_owner_unconfirmed';
const RESTORE_OPEN = 'The server was restored from a backup, and the owner has not decided yet which state of this project counts. Until then nothing can be changed. The owner opens "After a restore" in the local board';
const MAX_CLOCK_DIFFERENCE = 5 * 60_000;
const PAIRING_LIFETIME = 10 * 60_000;
const PAGE = 200;
const DAMAGED = 'The stored data of this project is damaged. Restore it from a backup';

export const fieldsOf = (input: unknown): Record<string, unknown> => (input ?? {}) as Record<string, unknown>;

/** Runs a check of untrusted input; anything malformed becomes one clear error. */
export function checked<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof E2eError || error instanceof TypeError) throw new ValidationError(error instanceof E2eError ? error.message : 'Malformed encrypted data');
    if (error instanceof BoardRuleError && error.code !== 'invalid') {
      if (error.code === 'not_found') throw new NotFoundError(error.message);
      if (error.code === 'outdated') throw new VersionConflictError(error.message);
      throw new ConflictError(error.message);
    }
    if (error instanceof BoardRuleError) throw new ValidationError(error.message);
    throw error;
  }
}

/**
 * End-to-end encrypted projects: checks signatures, membership, order and the
 * board rules, but never sees a key or a text.
 */
export class E2eProjectService {
  private readonly states = new Map<string, BoardState>();
  /** Stored data that does not add up. Must not affect other projects. */
  private readonly damaged = new Set<string>();

  constructor(
    private readonly db: AgentboardDB,
    private readonly audit: (agentId: string | null, action: string, resource: string, details?: string) => void,
    private readonly access: { approve: (agentId: string, keys: PublicKeys) => void; issue: (agentId: string, keys: PublicKeys) => Agent & { access: string } },
    private readonly createAgent: (name: string, id?: string) => Agent,
    /** The readable projects: `check` may refuse a start, `changed` follows once it is stored. */
    private readonly sources: { check: (sourceId: string) => void; changed: (takeover: Takeover) => void },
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
    return actor === 'person' || (!this.db.restores.isOpen(projectId) && state.list?.members.some((member) => member.agentId === actor.agentId) === true);
  }

  list(actor: Actor): ProjectSummary[] {
    const isUsable = (id: string): boolean => {
      try {
        return this.canRead(id, actor);
      } catch {
        return false;
      }
    };
    return this.db.e2e.projectIds().filter(isUsable).map((id) => {
      const { head, deleted, purged } = this.stateOf(id) as BoardState;
      return { id, head, deleted: deleted !== null, purged };
    });
  }

  read(projectId: string, after: number, actor: Actor): { entries: StoredEntry[]; keys: WrappedKey[]; head: ChainHead } {
    const state = this.requireReadable(projectId, actor);
    if (!Number.isSafeInteger(after) || after < 0) throw new ValidationError('Invalid "after" value');
    // Everyone keeps those of the owner as well: after a restore, nobody else could bring them back
    const own = [...(actor === 'person' ? [] : (state.list as MemberList).members.filter((member) => member.agentId === actor.agentId).map((member) => keyId(member.keys))), keyId(state.owner)];
    return { entries: this.db.e2e.entries(projectId, after, PAGE), keys: own.flatMap((id) => this.db.e2e.wrappedKeys(projectId, id)), head: state.head };
  }

  /** Read from the chain of the new project only. A rejected takeover leaves no trace on the old one. */
  takeoverOf(sourceId: string): TakenOver | undefined {
    let running: TakenOver | undefined;
    const released: TakenOver[] = [];
    const { restores } = this.db;
    // All of them together: rejecting one ends only its own protection. The released one is where work goes on
    for (const projectId of this.db.e2e.takeoversOf(sourceId)) {
      const decided = restores.decided(projectId);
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
    const chosen = restores.decided(sourceId);
    const target = released.length < 2 ? released[0] : released.find(({ projectId }) => chosen?.as === 'target' && chosen.of === projectId);
    // Two of them after a restore: the owner says in the directory which one it is
    return target ?? (released[0] === undefined ? running : { projectId: released[0].projectId, status: 'released', candidates: released.map(({ projectId }) => projectId) });
  }

  /** Whether its history can be read and checked from the beginning. */
  isCheckable(projectId: string): boolean {
    try {
      return this.stateOf(projectId) !== undefined;
    } catch {
      return false;
    }
  }

  /** One of the large contents an entry names. They are not part of the entries themselves. */
  file(projectId: string, hash: string, actor: Actor): Envelope {
    // The owner also reads files of a project that cannot be checked any more, see `rescue.ts` of the client
    if (actor !== 'person') this.requireReadable(projectId, actor);
    const envelope = this.db.e2e.file(projectId, hash);
    if (envelope === undefined) throw new NotFoundError('File not found');
    return envelope;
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
    const { entry, contents, keys, files: given } = checked(() => parseSubmission(input));
    const known = this.stateOf(projectId);
    const state = known ?? emptyBoard(projectId, owner);
    if (known !== undefined) this.requireReadable(projectId, actor);
    else if (actor !== 'person' || entry.seq !== 1) throw new NotFoundError('Project not found');

    const isChange = isOwnerChange(entry);
    const writer = state.authors.get(entry.author) ?? (isChange && entry.author === keyId(owner) ? { agentId: null, name: '', keys: owner } : undefined);
    if (writer === undefined && this.formerOwners().some((keys) => keyId(keys) === entry.author)) throw new OwnerChangedConflict(OWNER_CHANGED);
    // A person writes with the key of the owner or of one of the owner's computers
    if (writer === undefined || (actor === 'person' ? writer.agentId !== null && writer.computer !== true : writer.agentId !== actor.agentId)) throw new ConflictError('The change is signed with a key that does not belong to you');
    const earlier = this.db.e2e.entryOf(projectId, entry.operationId);
    if (earlier !== undefined) {
      if (earlier.author !== entry.author) throw new ConflictError('This operation id was already used');
      return { seq: earlier.seq, hash: entryHash(earlier) };
    }
    if (entry.changes.some((change) => change.kind === DELETE_SOURCE) !== (deleteSource !== undefined)) throw new ForbiddenError('Only the entry that deletes the old project can do that, together with the admin key');
    const closing = closingOf(entry);
    if (closing === undefined && !isChange && this.db.restores.isOpen(projectId)) throw new RestoreOpenError('restore_open', RESTORE_OPEN);
    if (closing !== undefined && closing.set !== this.db.restores.dataSet()) throw new ConflictError('The closing entry is for other data. A backup was restored in the meantime');
    if (entry.seq !== state.head.seq + 1 || entry.prev !== state.head.hash) throw new VersionConflictError('The project was changed in the meantime');
    if (!isChange && isOutdated(state, owner)) throw new OwnerChangedConflict(OWNER_CHANGED);
    if (Math.abs(Date.now() - entry.time) > MAX_CLOCK_DIFFERENCE) throw new ValidationError('The clock of this computer differs by more than five minutes from the server');
    if (contents.includes(null)) throw new ValidationError('Content is missing');

    const next = checked(() => applyEntry(state, entry, contents, owner, this.formerOwners()));
    checked(() => { requireKeys(state, next, keys); });
    const takeover = next.takeover === state.takeover ? null : next.takeover;
    if (takeover?.status === 'running' && state.takeover === null) {
      if (this.takeoverOf(takeover.source) !== undefined) throw new ConflictError('This project is already being taken over, or that is finished');
      this.sources.check(takeover.source);
    }
    if (isChange) checked(() => { this.requireExactEpochs(projectId, state, entry.changes[0]?.epochs); });
    if (closing !== undefined) checked(() => { this.requireExactLosses(projectId, state, next, closing); });
    const files = checked(() => checkFiles(entry, contents, given, writer.keys));
    this.db.transaction(() => {
      if (known === undefined) this.db.e2e.createProject(projectId);
      this.db.e2e.addEntry(entry, contents);
      for (const file of files) this.db.e2e.addFile(projectId, file);
      for (const key of keys) this.db.e2e.addWrappedKey(key);
      if (closing !== undefined) this.db.restores.close(projectId);
      this.endChecks(state, next, closing !== undefined);
      // What was deleted with the former key counts from here on
      this.removePurged(projectId, next.purged ? { tickets: new Set(), project: true } : isChange ? this.purgesOf(projectId) : purgedBy(entry));
      deleteSource?.();
    });
    this.states.set(projectId, next);
    this.db.scrubIfPending();
    // Only kinds and ids: nothing here says what the change is about
    // A computer of the owner is no agent of this server
    this.audit(actor === 'person' ? null : actor.agentId, 'ENCRYPTED', `/e2e/projects/${projectId}`, entry.changes.map((change) => `${change.kind} ${change.objectId}`).join(', '));
    // Who follows the project fetches what is missing, as after a gap
    pubsub.publish(EVENTS.ENCRYPTED_ENTRY_ADDED, { projectId, stored: { entry, contents: sizeOf(contents) > LARGEST_EVENT ? contents.map(() => null) : contents } });
    if (takeover !== null && (closing === undefined || takeover.status !== state.takeover?.status)) this.sources.changed(takeover);
    return next.head;
  }

  /**
   * Whoever a later member list leaves out no longer compares anything either. The
   * closing entry itself ends nothing: agents that are not back yet need it to follow.
   */
  endChecks(before: BoardState, { projectId, list }: BoardState, isClosing: boolean): void {
    if (isClosing || list === before.list || this.db.restores.isOpen(projectId)) return;
    this.db.restores.keepChecks(projectId, (list as MemberList).members.map(({ agentId }) => agentId));
  }

  private purgesOf(projectId: string): ReturnType<typeof purgedBy> {
    const all: ChainEntry[] = [];
    for (let page = this.db.e2e.entries(projectId, 0, PAGE); page.length > 0; page = this.db.e2e.entries(projectId, all.length, PAGE)) all.push(...page.map(({ entry }) => entry));
    return purgedIn(all);
  }

  /** Deletes for good, also what is kept of other histories. */
  removePurged(projectId: string, { tickets, project }: ReturnType<typeof purgedBy>): void {
    if (!project && tickets.size === 0) return;
    const { e2e, restores } = this.db;
    if (project) {
      e2e.removeContents(projectId, null);
      restores.removeKeys(projectId);
    }
    for (const id of tickets) e2e.removeContents(projectId, id);
    for (const { entry, contents } of restores.aside(projectId).values()) {
      const kept = withoutPurged(entry, contents, { tickets, project });
      if (kept.some((content, index) => content !== contents[index])) restores.addAside(entry, kept);
    }
    this.db.setSetting('scrub_pending', '1');
  }

  /** What neither the server nor any delivered copy has. */
  missingParts(projectId: string, { missing, lost, lostEpochs, ...state }: BoardState): { contents: MissingPart[]; files: { hash: string; ticketId: string }[]; epochs: number[] } {
    const files = [...filesOf(state)].filter(([hash]) => !lost.has(hash) && this.db.e2e.file(projectId, hash) === undefined);
    const own = new Set(this.db.e2e.wrappedKeys(projectId, keyId(state.owner)).map(({ epoch }) => epoch));
    const epochs = state.purged ? [] : Array.from({ length: state.epoch }, (_, index) => index + 1).filter((epoch) => !own.has(epoch) && !lostEpochs.has(epoch));
    return { contents: [...missing.values()], files: files.map(([hash, ticketId]) => ({ hash, ticketId })), epochs };
  }

  /** Without an owner change or closing entry, the rules of the chain have refused `epochs` already. */
  private requireExactEpochs(projectId: string, before: BoardState, epochs: readonly number[] = []): void {
    const isExact = JSON.stringify([...epochs].sort((a, b) => a - b)) === JSON.stringify(this.missingParts(projectId, before).epochs);
    if (!isExact) throw new BoardRuleError('changed', 'The list of lost project keys is not exactly what is missing. Look at the project again');
  }

  /** The owner accepts exactly what is gone: nothing may be left open, and nothing given up that is there. */
  private requireExactLosses(projectId: string, before: BoardState, after: BoardState, { lost, purges, epochs = [] }: Closing): void {
    const left = this.missingParts(projectId, after);
    const keys = this.missingParts(projectId, before).epochs;
    const { tickets, project } = purgedIn(purges);
    const gone = project ? [] : [...before.missing.values()].filter(({ ticketId }) => !tickets.has(ticketId ?? '')).map(partKey);
    const given = lost.filter(({ file }) => file === undefined).map(partKey);
    const isExact = JSON.stringify([...epochs].sort((a, b) => a - b)) === JSON.stringify(after.purged ? [] : keys) && left.contents.length === 0 && left.files.length === 0 && given.every((key) => gone.includes(key)) && lost.every(({ file }) => file === undefined || this.db.e2e.file(projectId, file) === undefined);
    if (!isExact) throw new BoardRuleError('changed', 'The list of lost content is not exactly what is missing. Look at the project again');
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

  /** The newest name of an agent in the member lists of the owner, also in histories that do not count. */
  private signedName(agentId: string): string | undefined {
    const line = [this.requireOwner(), ...this.formerOwners()];
    let newest: { time: number; name: string } | undefined;
    const look = (stored: Iterable<StoredEntry>): void => {
      for (const { entry, contents } of stored) {
        const member = contents.flatMap((content) => content?.list?.members ?? []).find((each) => each.agentId === agentId && each.computer !== true);
        if (member !== undefined && entry.time >= (newest?.time ?? 0) && line.some((owner) => isEntrySigned(entry, owner))) newest = { time: entry.time, name: member.name };
      }
    };
    for (const id of this.db.e2e.projectIds()) {
      for (let page = this.db.e2e.entries(id, 0, PAGE); page.length > 0; page = this.db.e2e.entries(id, page.at(-1)?.entry.seq as number, PAGE)) look(page);
      look(this.db.restores.aside(id).values());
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

  private requireReadable(projectId: string, actor: Actor): BoardState {
    if (!this.canRead(projectId, actor)) throw new NotFoundError('Project not found');
    return this.stateOf(projectId) as BoardState;
  }

  /** After a change of the stored entries. Without a state, they are checked again. */
  remember(projectId: string, state?: BoardState): void {
    this.damaged.delete(projectId);
    if (state === undefined) this.states.delete(projectId);
    else this.states.set(projectId, state);
  }

  stateOf(projectId: string): BoardState | undefined {
    const cached = this.states.get(projectId);
    if (cached !== undefined) return cached;
    const owner = this.getOwner();
    if (owner === null) return undefined;
    if (this.damaged.has(projectId)) throw new ConflictError(DAMAGED);
    let state = emptyBoard(projectId, owner);
    try {
      state = this.replay(state, owner);
    } catch (error) {
      this.damaged.add(projectId);
      console.error(`Encrypted project ${projectId} cannot be read: ${(error as Error).message}`);
      throw new ConflictError(DAMAGED);
    }
    if (state.head.seq === 0) return undefined;
    this.states.set(projectId, state);
    return state;
  }

  private replay(empty: BoardState, owner: PublicKeys): BoardState {
    const { projectId } = empty;
    const former = this.formerOwners();
    let state = empty;
    for (let page = this.db.e2e.entries(projectId, 0, PAGE); page.length > 0; page = this.db.e2e.entries(projectId, state.head.seq, PAGE)) {
      for (const { entry, contents } of page) state = applyEntry(state, entry, contents, owner, former);
    }
    return state;
  }
}

/** The same contents without those that were deleted for good. Member lists stay: they show who could write and delete. */
export function withoutPurged(entry: ChainEntry, contents: EntryContents, { tickets, project }: ReturnType<typeof purgedBy>): EntryContents {
  return contents.map((content, index) => {
    const change = entry.changes[index] as ChainChange;
    return tickets.has(ticketIdOf(change) as string) || (project && change.kind !== 'members.update') ? null : content;
  });
}

/** Characters of the texts, encrypted. Larger entries are not sent to everybody at once. */
const LARGEST_EVENT = 1024 * 1024;
const sizeOf = (contents: EntryContents): number => contents.reduce((sum, content) => sum + Object.values(content?.sealed ?? {}).reduce((length, { ct }) => length + ct.length, 0), 0);

function parseSubmission(input: unknown): { entry: ReturnType<typeof parseEntry>; contents: EntryContents; keys: WrappedKey[]; files: readonly unknown[] } {
  const { entry: given, contents, keys = [], files = [] } = fieldsOf(input);
  if (!Array.isArray(keys) || !Array.isArray(files)) throw new E2eError('Malformed encrypted data');
  const entry = parseEntry(given);
  return { entry, contents: parseContents(entry, contents), keys: keys as WrappedKey[], files };
}

/** With every new member list, each member gets the keys the owner signed. */
function requireKeys(before: BoardState, after: BoardState, keys: readonly WrappedKey[]): void {
  const { list } = after;
  if (list === null || list === before.list) {
    if (keys.length > 0) throw new E2eError('Project keys belong to a new member list');
    return;
  }
  if (!keys.every((key) => key.projectId === after.projectId && isListedKey(list, key))) throw new E2eError('A project key is not in the signed member list');
  const given = new Set(keys.map((key) => `${String(key.epoch)}/${key.recipient}`));
  if (!Object.keys(list.keys).every((name) => given.has(name))) throw new E2eError('A project key is missing');
  const needed = [list.owner, ...list.members.map((member) => keyId(member.keys))].map((id) => `${String(list.epoch)}/${id}`);
  if (!needed.every((name) => given.has(name))) throw new E2eError('A member would not get the project key');
}
