import type { AccessState } from './access.js';
import { E2eError } from './encoding.js';
import { isSigned, keyId, parsePublicKeys, sign, type KeyPair, type PublicKeys, type Signature } from './keys.js';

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

/** True if the project still belongs to an earlier key. Until it is changed, whoever has that key can forge its history. */
export function isOutdated(state: Pick<AccessState, 'owner'>, owner: PublicKeys): boolean {
  return !same(state.owner, owner);
}
