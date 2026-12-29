import { randomBytes } from 'node:crypto';
import { E2eError, fromBase64, hash, toBase64, type Encodable } from './encoding.js';
import { isSigned, keyId, sign, type KeyPair, type PublicKeys, type Signature } from './keys.js';

/**
 * Signed list of all changes of an encrypted project. It holds only hashes, so
 * content can be removed for good later without breaking the list.
 */
export interface ChainChange {
  readonly kind: string;
  readonly objectId: string;
  /** The ticket a comment belongs to, or the readable project a takeover starts from. */
  readonly parentId?: string;
  /** Field name → hash of the whole envelope. */
  readonly sealed?: Readonly<Record<string, string>>;
  /** Field name → hash of value and salt, see `commit`. */
  readonly plain?: Readonly<Record<string, string>>;
  /** What the change refers to, such as the entry that marked a ticket as deleted. */
  readonly refers?: { readonly seq: number; readonly hash: string };
  /** Only in the entry that ends the restore of a backup, see `restore.ts`. */
  readonly closing?: Closing;
  /** Only for `owner.change`: epochs whose project key is gone everywhere, as in a closing entry. */
  readonly epochs?: readonly number[];
}

/** Content that is gone everywhere: a change of an earlier entry, or with `file` its large content. */
export interface LostPart { readonly seq: number; readonly index: number; readonly file?: string }
/** Another closing entry, whose history was not chosen or is lost, and the last entry both have. */
export interface DroppedClosing { readonly number: number; readonly hash: string; readonly common: ChainHead }

/** What the owner decides after a backup was restored. The accepted history is the one this entry continues. */
export interface Closing {
  /** Rises with every closing entry of a project. */
  readonly number: number;
  /** Id of the data the server got when the backup was restored. */
  readonly set: string;
  readonly lost: readonly LostPart[];
  /** Epochs whose project key is gone everywhere, and with it every text of them. */
  readonly epochs?: readonly number[];
  readonly dropped: readonly DroppedClosing[];
  /** Complete entries of other histories that deleted something for good. That stays deleted. */
  readonly purges: readonly ChainEntry[];
}

export interface ChainEntry {
  readonly v: 1;
  readonly projectId: string;
  readonly seq: number;
  /** Hash of the entry before; empty for the first one. */
  readonly prev: string;
  readonly epoch: number;
  /** Milliseconds since 1970 according to the client. */
  readonly time: number;
  /** Identifies one attempt, so that a repeated request is executed once. */
  readonly operationId: string;
  readonly author: string;
  readonly changes: readonly ChainChange[];
  /** The entry copies content of a readable project, signed by the owner instead of the authors. */
  readonly takeover?: true;
  readonly sig: Signature;
}

export interface ChainHead { readonly seq: number; readonly hash: string }
export const EMPTY_CHAIN: ChainHead = { seq: 0, hash: '' };

/** A readable value whose hash is signed. Removing value and salt leaves nothing to guess from. */
export interface Opening { readonly salt: string; readonly value: Encodable }
export interface PlainContext { readonly projectId: string; readonly objectId: string; readonly field: string }

const SALT_LENGTH = 32;

export function openingHash(opening: Opening, { projectId, objectId, field }: PlainContext): string {
  return hash('plain-value', { projectId, objectId, field, salt: fromBase64(opening.salt, SALT_LENGTH), value: opening.value });
}

export function commit(value: Encodable, context: PlainContext): { opening: Opening; commitment: string } {
  const opening = { salt: toBase64(randomBytes(SALT_LENGTH)), value };
  return { opening, commitment: openingHash(opening, context) };
}

const withSignature = (entry: ChainEntry): Encodable => ({ entry: signedPart(entry), sig: { ed25519: entry.sig.ed25519, mldsa65: entry.sig.mldsa65 } });

const closingPart = ({ number, set, lost, epochs, dropped, purges }: Closing): Encodable => ({
  number, set, lost: lost.map(({ seq, index, file }) => ({ seq, index, file: file ?? null })),
  dropped: dropped.map((other) => ({ number: other.number, hash: other.hash, common: { seq: other.common.seq, hash: other.common.hash } })),
  purges: purges.map(withSignature), ...(epochs === undefined ? {} : { epochs: [...epochs] }),
});

function signedPart(entry: Omit<ChainEntry, 'sig'>): Encodable {
  const { v, projectId, seq, prev, epoch, time, operationId, author, changes, takeover } = entry;
  return {
    v, projectId, seq, prev, epoch, time, operationId, author,
    // Left out otherwise, so that all other entries keep their hash
    ...(takeover === undefined ? {} : { takeover }),
    changes: changes.map(({ kind, objectId, parentId, sealed, plain, refers, closing, epochs }) => ({
      kind, objectId, parentId: parentId ?? null, sealed: { ...sealed }, plain: { ...plain }, refers: refers === undefined ? null : { seq: refers.seq, hash: refers.hash },
      ...(closing === undefined ? {} : { closing: closingPart(closing) }),
      ...(epochs === undefined ? {} : { epochs: [...epochs] }),
    })),
  };
}

export function entryHash(entry: ChainEntry): string {
  return hash('chain-entry-hash', withSignature(entry));
}

export function appendEntry(
  head: ChainHead,
  entry: Pick<ChainEntry, 'projectId' | 'epoch' | 'time' | 'operationId' | 'changes' | 'takeover'>,
  author: KeyPair,
): ChainEntry {
  const { projectId, epoch, time, operationId, changes, takeover } = entry;
  const unsigned = { v: 1 as const, projectId, seq: head.seq + 1, prev: head.hash, epoch, time, operationId, author: keyId(author.publicKeys), changes, ...(takeover === undefined ? {} : { takeover }) };
  return { ...unsigned, sig: sign('chain-entry', signedPart(unsigned), author.secretKeys) };
}

/** For an entry that stands alone, without the history before it. */
export function isEntrySigned(entry: ChainEntry, author: PublicKeys): boolean {
  return entry.author === keyId(author) && isSigned('chain-entry', signedPart(entry), entry.sig, author);
}

/** Checks one entry against the one before it and returns the new end of the chain. */
export function verifyEntry(head: ChainHead, entry: ChainEntry, projectId: string, author: PublicKeys | undefined): ChainHead {
  if ((entry.v as number) !== 1) throw new E2eError('Unknown chain version');
  if (entry.projectId !== projectId) throw new E2eError('Entry belongs to another project');
  if (entry.seq !== head.seq + 1 || entry.prev !== head.hash) throw new E2eError('Entries are missing or were changed');
  if (entry.changes.length === 0) throw new E2eError('Entry without a change');
  if (author === undefined || entry.author !== keyId(author)) throw new E2eError('Entry was written by an unknown member');
  if (!isSigned('chain-entry', signedPart(entry), entry.sig, author)) throw new E2eError('Signature of the entry is invalid');
  return { seq: entry.seq, hash: entryHash(entry) };
}

const HASH = /^[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= 200;
const isHash = (value: unknown): value is string => typeof value === 'string' && HASH.test(value);

function parseHashes(value: unknown): Record<string, string> {
  if (!isRecord(value) || !Object.entries(value).every(([field, hashed]) => isText(field) && isHash(hashed))) throw new E2eError('Malformed change');
  return value as Record<string, string>;
}

/** Every ticket of a project could be deleted, but one request has to stay readable. */
const MAX_PARTS = 10_000;

function parseEpochs(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PARTS || !value.every(isCount)) throw new E2eError('Malformed list of lost epochs');
  return value;
}

function parseClosing(value: unknown): Closing {
  const list = <T>(items: unknown, parse: (item: Record<string, unknown>) => T): T[] => {
    if (!Array.isArray(items) || items.length > MAX_PARTS || !items.every(isRecord)) throw new E2eError('Malformed closing entry');
    return items.map(parse);
  };
  const count = (given: unknown): number => { if (!isCount(given)) throw new E2eError('Malformed closing entry'); return given; };
  const hashed = (given: unknown): string => { if (!isHash(given)) throw new E2eError('Malformed closing entry'); return given; };
  const { number, set, lost, epochs, dropped, purges } = isRecord(value) ? value : {};
  if (!isText(set)) throw new E2eError('Malformed closing entry');
  return {
    number: count(number), set,
    lost: list(lost, ({ seq, index, file }) => ({ seq: count(seq), index: count(index), ...(file === undefined ? {} : { file: hashed(file) }) })),
    dropped: list(dropped, (other) => {
      const common = isRecord(other['common']) ? other['common'] : {};
      return { number: count(other['number']), hash: hashed(other['hash']), common: { seq: count(common['seq']), hash: hashed(common['hash']) } };
    }),
    purges: list(purges, parseEntry), ...(epochs === undefined ? {} : { epochs: parseEpochs(epochs) }),
  };
}

function parseChange(value: unknown): ChainChange {
  if (!isRecord(value)) throw new E2eError('Malformed change');
  const { kind, objectId, parentId, sealed, plain, refers, closing, epochs } = value;
  if (!isText(kind) || !isText(objectId) || (parentId !== undefined && !isText(parentId))) throw new E2eError('Malformed change');
  if (epochs !== undefined && kind !== 'owner.change') throw new E2eError('Malformed change');
  if (refers !== undefined && !(isRecord(refers) && isCount(refers['seq']) && isHash(refers['hash']))) throw new E2eError('Malformed change');
  return {
    kind, objectId,
    ...(parentId === undefined ? {} : { parentId }),
    ...(sealed === undefined ? {} : { sealed: parseHashes(sealed) }),
    ...(plain === undefined ? {} : { plain: parseHashes(plain) }),
    ...(refers === undefined ? {} : { refers: { seq: refers['seq'] as number, hash: refers['hash'] as string } }),
    ...(closing === undefined ? {} : { closing: parseClosing(closing) }),
    ...(epochs === undefined ? {} : { epochs: parseEpochs(epochs) }),
  };
}

/** Checks the structure of an entry from outside and drops anything unknown. */
export function parseEntry(value: unknown): ChainEntry {
  if (!isRecord(value)) throw new E2eError('Malformed entry');
  const { v, projectId, seq, prev, epoch, time, operationId, author, changes, takeover, sig } = value;
  if (v !== 1) throw new E2eError('Unknown chain version');
  if (!isText(projectId) || !isText(operationId) || !isHash(author) || !(prev === '' || isHash(prev))) throw new E2eError('Malformed entry');
  if (!isCount(seq) || !isCount(epoch) || !isCount(time) || !Array.isArray(changes) || !isRecord(sig) || !(takeover === undefined || takeover === true)) throw new E2eError('Malformed entry');
  const signature = { ed25519: toBase64(fromBase64(sig['ed25519'], 64)), mldsa65: toBase64(fromBase64(sig['mldsa65'], 3309)) };
  return { v, projectId, seq, prev, epoch, time, operationId, author, changes: changes.map(parseChange), ...(takeover === undefined ? {} : { takeover }), sig: signature };
}
