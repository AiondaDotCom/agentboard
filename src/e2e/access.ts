import { E2eError } from './encoding.js';
import { EMPTY_CHAIN, entryHash, isBoardWritten, isCardSigned, isEntrySigned, type Access, type Admin, type ChainHead, type Entry, type Member } from './entry.js';
import { FORMAT } from './block.js';
import { keyId, type PublicKeys } from './keys.js';
import { OwnerChangedError } from './owner-change.js';

/**
 * Everything about an encrypted project that follows from the readable part of its
 * chain: order, members, keys, deletions, takeover and restores. Server and clients
 * run the same code. What happens on the board is only known to the clients, see `board.ts`.
 */

/** Not allowed, although it is signed correctly. */
export class AccessError extends Error {
  constructor(readonly code: 'forbidden' | 'invalid' | 'project_deleted' | 'changed' | 'takeover_running', message: string) {
    super(message);
    this.name = 'AccessError';
  }
}

export interface Author { readonly agentId: string | null; readonly name: string; readonly keys: PublicKeys; readonly computer?: true }
export interface Mark extends ChainHead { readonly time: number; readonly author: string }

/** Whether a takeover is running, released or rejected follows from the chain of the new project only. */
export interface Takeover {
  /** Id of the readable project. */
  readonly source: string;
  readonly status: 'running' | 'released' | 'rejected';
  /** The owner has decided to delete the readable project for good. Stays known if a backup brings it back. */
  readonly sourceDeleted?: true;
  /** A backup was restored while it was running, so it can only be rejected. */
  readonly interrupted?: true;
}

export interface AccessState {
  readonly projectId: string;
  /** The owner at this point of the chain. An earlier one than the current until the project is changed to it. */
  readonly owner: PublicKeys;
  readonly head: ChainHead;
  readonly epoch: number;
  readonly rules: number;
  readonly createdAt: number;
  readonly members: readonly Member[];
  /** `<epoch>/<key id>` → hash of the wrapped project key the owner signed last. */
  readonly wrappedKeys: ReadonlyMap<string, string>;
  /** Key id → agent, also of former members. The owner has the agent id null. */
  readonly authors: ReadonlyMap<string, Author>;
  /** Agents that were not set up again after a restore. Their tickets stay assigned. */
  readonly away: ReadonlySet<string>;
  readonly takeover: Takeover | null;
  readonly deleted: Mark | null;
  readonly purged: boolean;
  readonly closing: (ChainHead & { readonly number: number }) | null;
  /** Removed for good by the owner. */
  readonly removed: ReadonlySet<string>;
  /** Gone after a restore, accepted by the owner. */
  readonly lost: ReadonlySet<string>;
  readonly lostEpochs: ReadonlySet<number>;
  /** Up to this entry the owner has said what counts, so nobody judges it again. */
  readonly border: number;
  /** Entries up to there that do not count. */
  readonly rejected: ReadonlySet<number>;
}

/** The current owner as confirmed by a person, then the ones before, newest first. */
export type OwnerLine = readonly [PublicKeys, ...PublicKeys[]];

/** The board rules this version knows. */
export const RULES = 1;

/** Where a block of an earlier entry is. */
export type PlaceOf = (id: string) => { readonly seq: number; readonly index: number } | undefined;

export function emptyAccess(projectId: string, owner: PublicKeys): AccessState {
  return {
    projectId, owner, head: EMPTY_CHAIN, epoch: 1, rules: RULES, createdAt: 0, members: [], wrappedKeys: new Map(),
    authors: new Map([[keyId(owner), { agentId: null, name: '', keys: owner }]]), away: new Set(), takeover: null, deleted: null, purged: false,
    closing: null, removed: new Set(), lost: new Set(), lostEpochs: new Set(), border: 0, rejected: new Set(),
  };
}

const same = (a: PublicKeys, b: PublicKeys): boolean => keyId(a) === keyId(b);

function rule(ok: boolean, code: AccessError['code'], message: string): asserts ok {
  if (!ok) throw new AccessError(code, message);
}
const only = (admin: Admin, ...names: readonly (keyof Admin)[]): boolean => Object.keys(admin).every((name) => (names as readonly string[]).includes(name));

/** Whose key counts as the owner in this entry. */
function ownerIn(state: AccessState, entry: Entry, line: OwnerLine): PublicKeys {
  const author = line.findIndex((keys) => keyId(keys) === entry.author);
  if (entry.seq === 1) return line[author] ?? line[0];
  if (entry.admin?.owner !== true) return state.owner;
  const current = line.findIndex((keys) => same(keys, state.owner));
  if (author >= 0 && author < current) return line[author] as PublicKeys;
  if (author >= 0 || state.authors.has(entry.author)) throw new E2eError('Only the new key of the owner can sign the change to it');
  throw new OwnerChangedError('The keys of the owner were changed. Nothing is accepted from the new ones before a person has compared their fingerprint and confirmed it on this computer');
}

/** Which orders fit together, and which stand alone. */
function checkForm({ seq, blocks, admin = {} }: Entry, state: AccessState): void {
  const { access, remove, project, takeover, close, owner, lostEpochs, card, rules } = admin;
  const isEmpty = blocks.length === 0;
  rule((seq === 1) === (card !== undefined && owner !== true), 'invalid', 'Only the first entry of a project and new owner keys have a project card');
  if (seq === 1) {
    rule(only(admin, 'card', 'access', 'takeover') && access !== undefined && !isEmpty && (takeover === undefined || takeover.step === 'start'), 'invalid', 'A project starts with its name, columns and members');
    return;
  }
  rule(takeover?.step !== 'start', 'invalid', 'A takeover starts together with the new project');
  rule(lostEpochs === undefined || owner === true || close !== undefined, 'invalid', 'Only new owner keys or the end of a restore can give up project keys');
  if (state.purged) {
    // Nothing is left to read there, so nobody needs a key. None of these opens it again
    const isDecision = owner === true ? card !== undefined && only(admin, 'owner', 'card') : close !== undefined ? only(admin, 'close') : takeover?.step === 'reject' || takeover?.step === 'delete-source' ? only(admin, 'takeover') : false;
    rule(isDecision && isEmpty, 'project_deleted', 'The project was removed for good');
    return;
  }
  if (owner === true) {
    rule(card !== undefined, 'invalid', 'New owner keys need a project card of their own');
    rule(access !== undefined && only(admin, 'owner', 'card', 'access', 'lostEpochs', 'remove') && isEmpty === (lostEpochs === undefined), 'invalid', 'New owner keys need new members in the same entry, and nothing else');
    return;
  }
  if (close !== undefined) {
    const purges = project?.step === 'purge';
    rule(access !== undefined && only(admin, 'close', 'access', 'lostEpochs', 'remove', 'project') && (project === undefined || purges), 'invalid', 'The end of a restore needs its decision and new members');
    // Without a board there is no state to write down
    rule(isEmpty === (purges || state.takeover?.status === 'running'), 'invalid', 'The end of a restore needs the state of the board');
    return;
  }
  const parts = [access, remove, project, takeover, rules].filter((part) => part !== undefined).length;
  rule(parts <= 1, 'invalid', 'Each of these decisions is an entry of its own');
  if (remove !== undefined) rule(!isEmpty, 'invalid', 'Removing for good needs to say what it removes');
  else rule(parts === 0 || isEmpty, 'invalid', 'This decision is an entry of its own');
}

function checkAccess(access: Access, { epoch, admin = {} }: Entry, state: AccessState, owner: PublicKeys, isClosing: boolean): void {
  const { members, keys, removed } = access;
  const ids = [...members.map(({ agentId }) => agentId), ...members.map((member) => keyId(member.keys)), keyId(owner)];
  rule(new Set(ids).size === ids.length, 'invalid', 'A member is listed twice');
  const isListed = (id: string): boolean => members.some(({ agentId }) => agentId === id);
  const known = new Set([...state.members.map(({ agentId }) => agentId), ...state.away]);
  rule(new Set(removed).size === removed.length && removed.every((id) => known.has(id) && !isListed(id)), 'invalid', 'Only former members can be removed');
  // Nobody disappears silently. After a restore, somebody may just not be back yet
  rule(isClosing || state.members.every(({ agentId }) => isListed(agentId) || removed.includes(agentId)), 'invalid', 'The list does not say who was removed');
  // Whoever left must not know the current key
  const hasLeft = state.members.some((old) => !members.some((member) => same(member.keys, old.keys)));
  rule(!hasLeft || epoch === state.epoch + 1, 'invalid', 'Removing a member needs a new epoch');
  const needed = [owner, ...members.map((member) => member.keys)].map((each) => `${String(epoch)}/${keyId(each)}`);
  rule(needed.every((place) => Object.hasOwn(keys, place)), 'invalid', 'A member would not get the project key');
  const lost = new Set([...state.lostEpochs, ...(admin.lostEpochs ?? [])]);
  const hasAll = (each: string): boolean => Array.from({ length: epoch }, (_, index) => index + 1).every((every) => lost.has(every) || Object.hasOwn(keys, `${String(every)}/${each}`) || state.wrappedKeys.has(`${String(every)}/${each}`));
  rule(members.every((member) => hasAll(keyId(member.keys))), 'invalid', 'A member would not get the keys for the earlier entries');
  // Whoever had the old folder and two factors can open its key pair
  const computers = new Set(state.members.filter(({ computer }) => computer === true).map((member) => keyId(member.keys)));
  rule(admin.owner !== true || members.every((member) => !computers.has(keyId(member.keys))), 'invalid', 'Computers of the owner need new keys as well');
  rule(Object.keys(keys).every((place) => Number(place.split('/')[0]) <= epoch), 'invalid', 'A project key is for a later epoch');
}

function nextTakeover(state: AccessState, admin: Admin): Takeover | null {
  const { takeover: step, close, project } = admin;
  const current = state.takeover;
  if (close !== undefined) {
    if (current?.status !== 'running') return current;
    // Another confirmed history, or its deletion for good, may have ended it already. So the owner's decision ends it too
    return state.purged || project?.step === 'purge' || close.dropped.length > 0 ? { ...current, status: 'rejected' } : { ...current, interrupted: true };
  }
  if (step === undefined) return current;
  if (step.step === 'start') {
    rule(step.source !== state.projectId, 'invalid', 'A takeover names the readable project');
    return { source: step.source, status: 'running' };
  }
  if (step.step === 'delete-source') {
    rule(current?.status === 'released', 'takeover_running', 'The readable project can only be deleted after the release');
    rule(current.sourceDeleted !== true, 'takeover_running', 'The readable project was already deleted');
    rule(current.source === step.source, 'invalid', 'Only the readable project of this takeover can be deleted');
    return { ...current, sourceDeleted: true };
  }
  rule(current?.status === 'running', 'takeover_running', 'No takeover is running in this project');
  rule(step.step === 'reject' || current.interrupted !== true, 'takeover_running', 'A backup was restored during this takeover. It can only be rejected and started again');
  return { ...current, status: step.step === 'release' ? 'released' : 'rejected' };
}

function checkRemoval({ blocks, rejected }: NonNullable<Admin['remove']>, { seq, admin = {} }: Entry, state: AccessState, placeOf: PlaceOf): void {
  rule(rejected.every((number) => number > state.border && number < seq), 'invalid', 'Only entries since the last decision can be rejected');
  // A new state of the board follows, so nobody needs the entries before it
  if (admin.close !== undefined || admin.owner === true) return;
  for (const id of blocks) {
    const place = placeOf(id);
    rule(!state.removed.has(id), 'invalid', 'A block was already removed');
    // Only the server can tell whether one that is not in this chain belongs to another history
    rule(place === undefined || place.index > 0 || rejected.includes(place.seq) || state.rejected.has(place.seq), 'invalid', 'The head of an entry that counts cannot be removed');
  }
}

/**
 * Returns the state after this entry, or throws and leaves the given one untouched.
 * `placeOf` finds blocks of earlier entries, and also tells whether an id was used before.
 * `isVerified`: this program has checked the signature before.
 */
export function applyAccess(state: AccessState, entry: Entry, line: OwnerLine, placeOf: PlaceOf, isVerified = false): AccessState {
  const { admin = {}, seq, prev, epoch, author, time } = entry;
  if (entry.projectId !== state.projectId) throw new E2eError('Entry belongs to another project');
  if (seq !== state.head.seq + 1 || prev !== state.head.hash) throw new E2eError('Entries are missing or were changed');
  const owner = ownerIn(state, entry, line);
  const isOwner = author === keyId(owner);
  const keys = isOwner ? owner : state.members.find((member) => keyId(member.keys) === author)?.keys;
  if (keys === undefined) throw new E2eError('Entry was written by an unknown member');
  if (!isVerified && !isEntrySigned(entry, keys)) throw new E2eError('Signature of the entry is invalid');
  const head = { seq, hash: entryHash(entry) };
  if (entry.blocks.some(({ id }) => placeOf(id) !== undefined || state.removed.has(id))) throw new E2eError('A block was already used');

  const { access, remove, project, takeover: step, close, card, lostEpochs = [], rules } = admin;
  const isHiding = project?.step === 'delete';
  rule(isOwner || entry.admin === undefined || (isHiding && only(admin, 'project')), 'forbidden', 'Only the owner may do this');
  checkForm(entry, state);
  rule(isOwner || state.takeover?.status !== 'running', 'takeover_running', 'This project is still being taken over. Nothing can be changed until the owner releases it');
  // Its board was written down before the takeover was complete, so nothing more can be added to either
  rule(state.takeover?.status !== 'running' || state.takeover.interrupted !== true || entry.blocks.length === 0 || isBoardWritten(entry), 'takeover_running', 'A backup was restored during this takeover. It can only be rejected and started again');
  rule(card === undefined || (card.format === FORMAT && isCardSigned(card, state.projectId, owner)), 'invalid', 'The project card is not signed by the owner');

  const isNewEpoch = admin.owner === true || close !== undefined;
  if (state.purged ? epoch !== state.epoch : isNewEpoch ? epoch !== state.epoch + 1 : epoch !== state.epoch && (access === undefined || seq === 1 || epoch !== state.epoch + 1)) throw new E2eError('Entry uses the key of another epoch');
  if (access !== undefined) checkAccess(access, entry, state, owner, close !== undefined);
  rule(lostEpochs.every((lost) => lost >= 1 && lost < epoch && !state.lostEpochs.has(lost)), 'invalid', 'Only the key of an earlier epoch can be lost');
  const allLost = new Set([...state.lostEpochs, ...lostEpochs]);
  // The new key takes over completely
  if (admin.owner === true && access !== undefined) {
    const id = keyId(owner);
    rule(Array.from({ length: epoch }, (_, index) => index + 1).every((each) => allLost.has(each) || Object.hasOwn(access.keys, `${String(each)}/${id}`)), 'invalid', 'The new owner key would not get all project keys');
  }

  if (state.deleted !== null && !state.purged) {
    const isAllowed = admin.owner === true || close !== undefined || access !== undefined || remove !== undefined || project !== undefined;
    rule(isAllowed, 'project_deleted', 'The project is deleted');
  }
  if (isHiding) rule(state.deleted === null, 'invalid', 'The project is already deleted');
  if (project?.step === 'restore') {
    rule(state.deleted !== null, 'invalid', 'The project is not deleted');
    rule(state.takeover?.status !== 'rejected', 'invalid', 'A rejected takeover cannot be restored. Start a new one instead');
  }
  if (project?.step === 'purge' && close === undefined) {
    rule(state.deleted !== null, 'invalid', 'Only deleted items can be removed for good');
    // An order must name the deletion it was given for, or later content would be lost
    rule(project.refers.seq === state.deleted.seq && project.refers.hash === state.deleted.hash, 'changed', 'It was restored and deleted again in the meantime. Check it once more before deleting it for good');
  }
  if (close !== undefined) {
    rule([state.closing?.number ?? 0, ...close.dropped.map(({ number }) => number)].every((known) => close.number > known), 'invalid', 'The number of a closing entry must be higher than all known ones');
    rule(close.dropped.every(({ common }) => common.seq < seq), 'invalid', 'The common entry of another history must be an earlier one');
  }
  if (remove !== undefined) checkRemoval(remove, entry, state, placeOf);
  if (rules !== undefined) rule(rules > state.rules, 'invalid', 'The number of the board rules can only rise');

  const takeover = nextTakeover(state, admin);
  const mark: Mark = { ...head, time, author };
  const isEnded = takeover?.status === 'rejected' && state.takeover?.status !== 'rejected';
  const purged = state.purged || project?.step === 'purge';
  // The end of a restore, or new keys after a loss, write the whole board down again
  const isBaseline = !purged && isBoardWritten(entry);
  const authors = new Map(seq === 1 ? emptyAccess(state.projectId, owner).authors : state.authors);
  if (admin.owner === true) authors.set(author, { agentId: null, name: '', keys: owner });
  for (const { agentId, name, keys: publicKeys, computer } of access?.members ?? []) authors.set(keyId(publicKeys), { agentId, name, keys: publicKeys, ...(computer === undefined ? {} : { computer }) });
  const members = access?.members ?? state.members;
  const waiting = close === undefined ? [...state.away] : [...state.away, ...state.members.map(({ agentId }) => agentId)];
  return {
    ...state, owner, head, epoch, authors, members, takeover, purged,
    createdAt: seq === 1 ? time : state.createdAt,
    rules: rules ?? state.rules,
    wrappedKeys: access === undefined ? state.wrappedKeys : new Map([...state.wrappedKeys, ...Object.entries(access.keys)]),
    away: access === undefined ? state.away : new Set(waiting.filter((id) => !access.removed.includes(id) && !members.some(({ agentId }) => agentId === id))),
    // Hides the new project for good, so that work continues in one place only
    deleted: project?.step === 'restore' ? null : isHiding ? mark : purged || isEnded || step?.step === 'reject' ? state.deleted ?? mark : state.deleted,
    closing: close === undefined ? state.closing : { number: close.number, ...head },
    removed: remove === undefined ? state.removed : new Set([...state.removed, ...remove.blocks]),
    lost: close === undefined ? state.lost : new Set([...state.lost, ...close.lost]),
    lostEpochs: allLost,
    border: isBaseline ? seq : remove === undefined ? state.border : seq - 1,
    rejected: remove === undefined ? state.rejected : new Set([...state.rejected, ...remove.rejected]),
  };
}
