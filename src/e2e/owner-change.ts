import type { BoardState } from './board.js';
import type { ChainEntry } from './chain.js';
import { E2eError } from './encoding.js';
import { isSigned, keyId, parsePublicKeys, sign, type KeyPair, type PublicKeys, type Signature } from './keys.js';
import type { MemberList } from './membership.js';

/**
 * New keys of the owner, for example after a theft. In each project one entry,
 * signed by the new key, ends what the old one may do. Whoever has the old key
 * can sign as much as they like: only a key that a person has compared outside
 * of Agentboard can come next.
 */

/** Says which keys came before, newest first. Signed by the current one, so it counts only for who has confirmed that. */
export interface OwnerLine { readonly former: readonly PublicKeys[]; readonly sig: Signature }

/** The owner seems to have new keys, and nobody has confirmed them here. */
export class OwnerChangedError extends E2eError {}

/** As many as the protected keys can hold, see `vault.ts`. */
const MAX_FORMER = 99;

const same = (a: PublicKeys, b: PublicKeys): boolean => keyId(a) === keyId(b);
const signedPart = (owner: PublicKeys, former: readonly PublicKeys[]): { owner: string; former: string[] } => ({ owner: keyId(owner), former: former.map(keyId) });

export function signOwnerLine(owner: KeyPair, former: readonly PublicKeys[]): OwnerLine {
  return { former, sig: sign('owner-line', signedPart(owner.publicKeys, former), owner.secretKeys) };
}

/** Checks the line from outside and returns the former owners. Without a line there are none. */
export function formerOwners(owner: PublicKeys, line: unknown): PublicKeys[] {
  if (line === null || line === undefined) return [];
  const { former, sig } = line as { former?: unknown; sig?: Signature };
  if (!Array.isArray(former) || former.length === 0 || former.length > MAX_FORMER) throw new E2eError('Malformed list of former owner keys');
  const parsed = former.map(parsePublicKeys);
  if (new Set([owner, ...parsed].map(keyId)).size !== parsed.length + 1) throw new E2eError('An owner key is listed twice');
  if (!isSigned('owner-line', signedPart(owner, parsed), sig as Signature, owner)) throw new E2eError('The former owner keys are not signed by the owner');
  return parsed;
}

/** For the server only: the old key agrees, so that the admin key alone cannot exchange the owner. No client relies on it. */
export function signOwnerChange(current: KeyPair, owner: PublicKeys, former: readonly PublicKeys[]): Signature {
  return sign('owner-change', signedPart(owner, former), current.secretKeys);
}

export function isOwnerChangeSigned(signature: Signature, current: PublicKeys, owner: PublicKeys, former: readonly PublicKeys[]): boolean {
  return isSigned('owner-change', signedPart(owner, former), signature, current);
}

/** The former keys have to continue what the server knows, or older projects could no longer be checked. */
export function continuesLine(former: readonly PublicKeys[], current: PublicKeys, before: readonly PublicKeys[]): boolean {
  const known = [current, ...before];
  const rest = former.slice(-known.length);
  return former.length >= known.length && known.every((keys, index) => same(keys, rest[index] as PublicKeys));
}

export function isOwnerChange({ changes }: Pick<ChainEntry, 'changes'>): boolean {
  return changes.some((change) => change.kind === 'owner.change');
}

/** True if the project still belongs to an earlier key. Until it is changed, whoever has that key can forge its history. */
export function isOutdated(state: Pick<BoardState, 'owner'>, owner: PublicKeys): boolean {
  return !same(state.owner, owner);
}

/**
 * Whose key counts as the owner in this entry. `confirmed` is the current owner
 * as confirmed by a person, `former` the ones before, newest first.
 */
export function ownerIn(state: BoardState, entry: ChainEntry, confirmed: PublicKeys, former: readonly PublicKeys[]): PublicKeys {
  const line = [confirmed, ...former];
  const author = line.findIndex((keys) => keyId(keys) === entry.author);
  if (entry.seq === 1) return line[author] ?? confirmed;
  if (!isOwnerChange(entry)) return state.owner;
  const current = line.findIndex((keys) => same(keys, state.owner));
  if (author >= 0 && author < current) return line[author] as PublicKeys;
  if (author >= 0 || state.authors.has(entry.author)) throw new E2eError('Only the new key of the owner can sign the change to it');
  throw new OwnerChangedError('The keys of the owner were changed. Nothing is accepted from the new ones before a person has compared their fingerprint and confirmed it on this computer');
}

/** The new key takes over completely: a new epoch, and all earlier project keys wrapped for it, except lost ones the owner names. Null if everything is fine. */
export function ownerChangeProblem({ changes }: ChainEntry, before: BoardState, list: MemberList | null, owner: PublicKeys): string | null {
  // Nothing is left to read there, see `PURGED_PROJECT_KINDS`
  const lost = changes[0]?.epochs ?? [];
  if (before.purged) return lost.length === 0 ? null : 'Nothing is lost in a project that was deleted for good';
  const [first, second, ...rest] = changes;
  if (first?.kind !== 'owner.change' || second?.kind !== 'members.update' || rest.some((change) => change.kind !== 'ticket.update')) return 'New owner keys need a new member list in the same entry, and nothing else';
  const { epoch, keys } = list as MemberList;
  if (epoch !== before.epoch + 1) return 'New owner keys need a new epoch';
  if (!lost.every((each) => each >= 1 && each < epoch)) return 'Only the key of an earlier epoch can be lost';
  const id = keyId(owner);
  return Array.from({ length: epoch }, (_, index) => index + 1).every((each) => before.lostEpochs.has(each) || lost.includes(each) || Object.hasOwn(keys, `${String(each)}/${id}`)) ? null : 'The new owner key would not get all project keys';
}
