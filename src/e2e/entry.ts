import { FORMAT, isBlockId, isPaddedCount, MAX_BLOCKS } from './block.js';
import { E2eError, fromBase64, hash, toBase64, type Encodable } from './encoding.js';
import { isSigned, keyId, parsePublicKeys, sign, type KeyPair, type PublicKeys, type Signature } from './keys.js';

/**
 * What the server sees of a change: who wrote it, its place in the chain, and which
 * blocks belong to it. What it does to the board is only in the blocks. The signature
 * covers the hash of every block, so one chain never has two contents.
 */

/** A block of an entry. The hash stays when the block is removed for good. */
export interface BlockRef { readonly id: string; readonly hash: string }

export interface ChainHead { readonly seq: number; readonly hash: string }
export const EMPTY_CHAIN: ChainHead = { seq: 0, hash: '' };

export interface Member {
  readonly agentId: string;
  readonly name: string;
  readonly keys: PublicKeys;
  /** A computer of the owner. It signs content for the person who works there. */
  readonly computer?: true;
}

/** Who may read and write from this entry on. */
export interface Access {
  readonly members: readonly Member[];
  /** `<epoch>/<key id>` → hash of the wrapped project key. */
  readonly keys: Readonly<Record<string, string>>;
  /** Agents that are no members any more. Their assignments end. Whoever is only missing, after a restore, keeps them. */
  readonly removed: readonly string[];
}

/** Blocks to remove for good, and which entries did not count until then: afterwards nobody could find out any more. */
export interface Removal { readonly blocks: readonly string[]; readonly rejected: readonly number[] }

export type ProjectStep = { readonly step: 'delete' | 'restore' } | { readonly step: 'purge'; readonly refers: ChainHead };
export type TakeoverStep = { readonly step: 'start' | 'delete-source'; readonly source: string } | { readonly step: 'release' | 'reject' };

/** Another closing entry, whose history was not chosen or is lost, and the last entry both have. */
export interface DroppedClosing { readonly number: number; readonly hash: string; readonly common: ChainHead }

/** What the owner decides after a backup was restored. The accepted history is the one this entry continues. */
export interface Closing {
  /** Rises with every closing entry of a project. */
  readonly number: number;
  /** Id of the data the server got when the backup was restored. */
  readonly set: string;
  readonly dropped: readonly DroppedClosing[];
  /** Blocks that are gone everywhere. They may come back. */
  readonly lost: readonly string[];
}

/** Says in every future format what kind of project this is. Its form never changes. */
export interface ProjectCard { readonly projectId: string; readonly format: number; readonly owner: string; readonly sig: Signature }

/** Everything the server has to enforce. It counts by itself, whatever the blocks say. */
export interface Admin {
  readonly access?: Access;
  readonly remove?: Removal;
  readonly project?: ProjectStep;
  readonly takeover?: TakeoverStep;
  readonly close?: Closing;
  /** New keys of the owner. */
  readonly owner?: true;
  /** Epochs whose project key is gone everywhere, only with `owner` or `close`. */
  readonly lostEpochs?: readonly number[];
  readonly card?: ProjectCard;
  /** Number of the board rules from the next entry on. */
  readonly rules?: number;
}

export interface Entry {
  readonly format: typeof FORMAT;
  readonly projectId: string;
  readonly seq: number;
  /** Hash of the entry before, with its signature. Empty for the first one. */
  readonly prev: string;
  readonly epoch: number;
  /** Milliseconds since 1970 according to the client. */
  readonly time: number;
  /** Identifies one attempt, so that a repeated request is executed once. A UUID, that of an agent with the time in it. */
  readonly operationId: string;
  readonly author: string;
  readonly blocks: readonly BlockRef[];
  readonly admin?: Admin;
  readonly sig: Signature;
}

/** The project has a format this version does not know. `isConfirmed`: the owner has signed that. */
export class NewerFormatError extends E2eError {
  constructor(readonly format: number, readonly isConfirmed: boolean) {
    super(isConfirmed ? `This project uses format ${String(format)}. Update agentboard-client` : 'The server names an unknown format for this project, and nothing confirms it');
    this.name = 'NewerFormatError';
  }
}

/** This entry contains the whole board, as the owner writes it down after a loss. */
export const isBoardWritten = ({ admin = {}, blocks }: Pick<Entry, 'admin' | 'blocks'>): boolean => blocks.length > 0 && (admin.close !== undefined || (admin.owner === true && admin.lostEpochs !== undefined));

const plain = (value: object): Encodable => JSON.parse(JSON.stringify(value)) as Encodable;
const unsignedPart = ({ sig: _, ...entry }: Entry): Encodable => plain(entry);

export function entryHash(entry: Entry): string {
  return hash('entry-hash', { entry: unsignedPart(entry), sig: { ...entry.sig } });
}

export function signEntry(head: ChainHead, entry: Pick<Entry, 'projectId' | 'epoch' | 'time' | 'operationId' | 'blocks' | 'admin'>, author: KeyPair): Entry {
  const { projectId, epoch, time, operationId, blocks, admin } = entry;
  const unsigned = { format: FORMAT as typeof FORMAT, projectId, seq: head.seq + 1, prev: head.hash, epoch, time, operationId, author: keyId(author.publicKeys), blocks, ...(admin === undefined ? {} : { admin }) };
  return { ...unsigned, sig: sign('entry', plain(unsigned), author.secretKeys) };
}

export function isEntrySigned(entry: Entry, author: PublicKeys): boolean {
  return entry.author === keyId(author) && isSigned('entry', unsignedPart(entry), entry.sig, author);
}

const cardPart = ({ projectId, format, owner }: Omit<ProjectCard, 'sig'>): Encodable => ({ projectId, format, owner });

export function signCard(projectId: string, owner: KeyPair, format: number = FORMAT): ProjectCard {
  const card = { projectId, format, owner: keyId(owner.publicKeys) };
  return { ...card, sig: sign('project-card', cardPart(card), owner.secretKeys) };
}

export function isCardSigned(card: ProjectCard, projectId: string, owner: PublicKeys): boolean {
  return card.projectId === projectId && card.owner === keyId(owner) && isSigned('project-card', cardPart(card), card.sig, owner);
}

// ---- Input from outside ----

const HASH = /^[0-9a-f]{64}$/;
/** Every ticket of a project could be deleted, but one request has to stay readable. */
const MAX_ITEMS = 100_000;

type Fields = Record<string, unknown>;
type Parse<T> = (value: unknown) => T;
const wrong = (): never => { throw new E2eError('Malformed entry'); };
const record: Parse<Fields> = (value) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : wrong());
/** Something else in there would be dropped without a word, and somebody could take it for signed. */
const fieldsOf = (value: unknown, ...names: readonly string[]): Fields => { const fields = record(value); return Object.keys(fields).every((name) => names.includes(name)) ? fields : wrong(); };
const count: Parse<number> = (value) => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : wrong());
const text: Parse<string> = (value) => (typeof value === 'string' && value !== '' && value.length <= 200 ? value : wrong());
const hashed: Parse<string> = (value) => (typeof value === 'string' && HASH.test(value) ? value : wrong());
const list = <T>(parse: Parse<T>, most = MAX_ITEMS): Parse<T[]> => (value) => (Array.isArray(value) && value.length <= most ? value.map(parse) : wrong());
const headOf: Parse<ChainHead> = (value) => { const { seq, hash: given } = fieldsOf(value, 'seq', 'hash'); return { seq: count(seq), hash: hashed(given) }; };
const signature: Parse<Signature> = (value) => { const { ed25519, mldsa65 } = fieldsOf(value, 'ed25519', 'mldsa65'); return { ed25519: toBase64(fromBase64(ed25519, 64)), mldsa65: toBase64(fromBase64(mldsa65, 3309)) }; };

/** Numbers that rise, so that one set has one form. */
const rising: Parse<number[]> = (value) => {
  const numbers = list(count)(value);
  return numbers.every((number, index) => index === 0 || number > (numbers[index - 1] as number)) ? numbers : wrong();
};
const different: Parse<string[]> = (value) => {
  const ids = list((id) => (isBlockId(id) ? id : wrong()))(value);
  return new Set(ids).size === ids.length ? ids : wrong();
};

const member: Parse<Member> = (value) => {
  const { agentId, name, keys, computer } = fieldsOf(value, 'agentId', 'name', 'keys', 'computer');
  if (computer !== undefined && computer !== true) wrong();
  return { agentId: text(agentId), name: text(name), keys: parsePublicKeys(keys), ...(computer === undefined ? {} : { computer: true }) };
};
const access: Parse<Access> = (value) => {
  const { members, keys, removed } = fieldsOf(value, 'members', 'keys', 'removed');
  const named = Object.entries(record(keys));
  if (named.length > MAX_ITEMS || !named.every(([place]) => /^[1-9][0-9]*\/[0-9a-f]{64}$/.test(place))) wrong();
  return { members: list(member)(members), keys: Object.fromEntries(named.map(([place, given]) => [place, hashed(given)])), removed: list(text)(removed) };
};
const removal: Parse<Removal> = (value) => { const { blocks, rejected } = fieldsOf(value, 'blocks', 'rejected'); return { blocks: different(blocks), rejected: rising(rejected) }; };
const projectStep: Parse<ProjectStep> = (value) => {
  const { step, refers } = fieldsOf(value, 'step', 'refers');
  if (step === 'purge') return { step, refers: headOf(refers) };
  if (refers !== undefined) wrong();
  return step === 'delete' || step === 'restore' ? { step } : wrong();
};
const takeoverStep: Parse<TakeoverStep> = (value) => {
  const { step, source } = fieldsOf(value, 'step', 'source');
  if (step === 'start' || step === 'delete-source') return { step, source: text(source) };
  if (source !== undefined) wrong();
  return step === 'release' || step === 'reject' ? { step } : wrong();
};
const closing: Parse<Closing> = (value) => {
  const { number, set, dropped, lost } = fieldsOf(value, 'number', 'set', 'dropped', 'lost');
  const other: Parse<DroppedClosing> = (item) => { const fields = fieldsOf(item, 'number', 'hash', 'common'); return { number: count(fields['number']), hash: hashed(fields['hash']), common: headOf(fields['common']) }; };
  return { number: count(number), set: text(set), dropped: list(other)(dropped), lost: different(lost) };
};

/** Also for a format this version does not know. */
export const parseCard: Parse<ProjectCard> = (value) => {
  const { projectId, format, owner, sig } = record(value);
  return { projectId: text(projectId), format: count(format), owner: hashed(owner), sig: signature(sig) };
};

const ADMIN: { readonly [K in keyof Admin]-?: Parse<NonNullable<Admin[K]>> } = {
  access, remove: removal, project: projectStep, takeover: takeoverStep, close: closing,
  owner: (value) => (value === true ? value : wrong()), lostEpochs: (value) => { const epochs = rising(value); return epochs.length > 0 ? epochs : wrong(); }, card: parseCard, rules: count,
};
const admin: Parse<Admin> = (value) => {
  const fields = Object.entries(record(value));
  // Unknown orders must not be dropped silently: another client could follow them
  if (fields.length === 0 || !fields.every(([name]) => Object.hasOwn(ADMIN, name))) wrong();
  return Object.fromEntries(fields.map(([name, given]) => [name, ADMIN[name as keyof Admin](given)]));
};

/** Checks the structure of an entry from outside. */
export function parseEntry(value: unknown): Entry {
  const { format, projectId, seq, prev, epoch, time, operationId, author, blocks, admin: given, sig } = record(value);
  if (format !== FORMAT) throw new NewerFormatError(count(format), false);
  fieldsOf(value, 'format', 'projectId', 'seq', 'prev', 'epoch', 'time', 'operationId', 'author', 'blocks', 'admin', 'sig');
  const refs = list((item): BlockRef => { const { id, hash: signed } = fieldsOf(item, 'id', 'hash'); return { id: isBlockId(id) ? id : wrong(), hash: hashed(signed) }; }, MAX_BLOCKS)(blocks);
  if (!isPaddedCount(refs.length) || new Set(refs.map(({ id }) => id)).size !== refs.length) wrong();
  if (refs.length === 0 && given === undefined) wrong();
  return {
    format: FORMAT, projectId: text(projectId), seq: count(seq), prev: prev === '' ? '' : hashed(prev), epoch: count(epoch), time: count(time),
    operationId: text(operationId), author: hashed(author), blocks: refs, ...(given === undefined ? {} : { admin: admin(given) }), sig: signature(sig),
  };
}
