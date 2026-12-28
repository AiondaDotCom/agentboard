import { E2eError, hash } from './encoding.js';
import { isSigned, keyId, parsePublicKeys, sign, type KeyPair, type PublicKeys, type Signature } from './keys.js';
import { wrappedKeyHash, type WrappedKey } from './envelope.js';

export interface Member {
  readonly agentId: string;
  readonly name: string;
  readonly keys: PublicKeys;
  /** A computer of the owner. It signs content for the person who works there. */
  readonly computer?: true;
}

/** Signed by the owner; the only source for who belongs to a project. */
export interface MemberList {
  readonly v: 1;
  readonly projectId: string;
  readonly encrypted: true;
  readonly version: number;
  /** Hash of the version before; empty for the first one. */
  readonly prev: string;
  readonly epoch: number;
  readonly owner: string;
  readonly members: readonly Member[];
  /** `<epoch>/<key id>` → hash of the wrapped project key. */
  readonly keys: Readonly<Record<string, string>>;
  readonly sig: Signature;
}

type Unsigned = Omit<MemberList, 'sig'>;

function signedPart({ v, projectId, encrypted, version, prev, epoch, owner, members, keys }: Unsigned): Parameters<typeof hash>[1] {
  return {
    v, projectId, encrypted, version, prev, epoch, owner, keys: { ...keys },
    // Left out for agents, so that existing lists keep their hash
    members: members.map(({ agentId, name, keys: publicKeys, computer }) => ({ agentId, name, keys: { ...parsePublicKeys(publicKeys) }, ...(computer === undefined ? {} : { computer }) })),
  };
}

export function memberListHash(list: MemberList): string {
  return hash('member-list-hash', { list: signedPart(list), sig: { ed25519: list.sig.ed25519, mldsa65: list.sig.mldsa65 } });
}

export function signMemberList(
  list: Pick<MemberList, 'projectId' | 'epoch' | 'members'> & { wrapped: readonly WrappedKey[] },
  before: MemberList | null,
  owner: KeyPair,
): MemberList {
  const unsigned: Unsigned = {
    v: 1, encrypted: true, projectId: list.projectId, epoch: list.epoch, members: list.members,
    version: (before?.version ?? 0) + 1,
    prev: before === null ? '' : memberListHash(before),
    owner: keyId(owner.publicKeys),
    keys: Object.fromEntries(list.wrapped.map((key) => [`${String(key.epoch)}/${key.recipient}`, wrappedKeyHash(key)])),
  };
  return { ...unsigned, sig: sign('member-list', signedPart(unsigned), owner.secretKeys) };
}

export function verifyMemberList(list: MemberList, before: MemberList | null, projectId: string, owner: PublicKeys): void {
  if ((list.v as number) !== 1 || !(list.encrypted as boolean)) throw new E2eError('Unknown kind of member list');
  if (list.projectId !== projectId) throw new E2eError('Member list belongs to another project');
  if (list.owner !== keyId(owner) || !isSigned('member-list', signedPart(list), list.sig, owner)) throw new E2eError('Member list is not signed by the owner');
  if (list.version !== (before?.version ?? 0) + 1 || list.prev !== (before === null ? '' : memberListHash(before))) throw new E2eError('Member list does not follow the known one');
  const epoch = before?.epoch ?? 1;
  if (list.epoch !== epoch && list.epoch !== epoch + 1) throw new E2eError('Unexpected epoch');
  const ids = [...list.members.map((member) => member.agentId), ...list.members.map((member) => keyId(member.keys))];
  if (new Set(ids).size !== ids.length) throw new E2eError('Member is listed twice');
  // Whoever left must not know the current key
  const removed = before?.members.some((old) => !list.members.some((member) => keyId(member.keys) === keyId(old.keys))) ?? false;
  if (removed && list.epoch === epoch) throw new E2eError('Removing a member needs a new epoch');
}

/** True if the owner signed exactly this wrapped key for this recipient and epoch. */
export function isListedKey(list: MemberList, wrapped: WrappedKey): boolean {
  return Object.hasOwn(list.keys, `${String(wrapped.epoch)}/${wrapped.recipient}`)
    && list.keys[`${String(wrapped.epoch)}/${wrapped.recipient}`] === wrappedKeyHash(wrapped);
}
