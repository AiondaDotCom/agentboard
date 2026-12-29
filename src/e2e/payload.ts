import { BLOCK_CAPACITY, MAX_BLOCKS, openBlock, paddedCount, sealBlock, type Block, type BlockContext } from './block.js';
import { E2eError } from './encoding.js';

/**
 * What the blocks of one entry contain. The first ones are the head: which changes
 * there are, and in which blocks the content of each one is. Values, texts and
 * files are only in content blocks. So content can be removed for good, and the
 * head still says that something was there, but nothing about what.
 */

/** Positions in the list of blocks of the same entry, in order, and the bytes in them. */
export interface Place { readonly blocks: readonly number[]; readonly length: number }

export interface PackedChange {
  /** Kind, ids and references. */
  readonly head: Readonly<Record<string, unknown>>;
  /** Values and texts. Left out if there are none. */
  readonly content?: Readonly<Record<string, unknown>>;
  /** HTML or an image. */
  readonly file?: Uint8Array;
}

/** A file is opened when it is needed: it is large, and nothing on the board depends on what is in it. */
export interface PlacedFile { readonly blocks: readonly string[]; readonly length: number }

/** A change as read back. `content` is null if its blocks are gone. */
export interface OpenedChange {
  readonly head: Readonly<Record<string, unknown>>;
  readonly content?: Readonly<Record<string, unknown>> | null;
  readonly file?: PlacedFile;
  /** Ids of all blocks with content of this change. */
  readonly blocks: readonly string[];
}

/** Without its head, nobody can say what an entry was about. */
export class MissingHeadError extends E2eError {
  constructor() { super('The head of the entry is missing'); }
}

const COUNT_BYTES = 2;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function split(bytes: Uint8Array): Uint8Array[] {
  // Empty content has a block as well, or its place would say that it is empty
  return Array.from({ length: Math.max(1, Math.ceil(bytes.length / BLOCK_CAPACITY)) }, (_, index) => bytes.subarray(index * BLOCK_CAPACITY, (index + 1) * BLOCK_CAPACITY));
}

/** JSON escapes what is no valid Unicode, so every text comes back as it was. */
const toBytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

function fromBytes(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new E2eError('Malformed content');
  }
  if (!isRecord(value)) throw new E2eError('Malformed content');
  return value;
}

/** Encrypts the changes of one entry. `count` asks for more blocks than needed, so that all entries of a takeover look the same. */
export function pack(changes: readonly PackedChange[], context: BlockContext, projectKey: Uint8Array, count = 0): Block[] {
  const contents = changes.map(({ content, file }) => ({ content: content === undefined ? undefined : toBytes(content), file }));
  const parts = contents.flatMap(({ content, file }) => [...(content === undefined ? [] : split(content)), ...(file === undefined ? [] : split(file))]);
  const headWith = (headBlocks: number): Buffer => {
    let next = headBlocks;
    const place = (bytes: Uint8Array): Place => {
      const blocks = split(bytes).map(() => next++);
      return { blocks, length: bytes.length };
    };
    const listed = changes.map(({ head }, index) => {
      const { content, file } = contents[index] as { content: Buffer | undefined; file: Uint8Array | undefined };
      return { ...head, ...(content === undefined ? {} : { content: place(content) }), ...(file === undefined ? {} : { file: place(file) }) };
    });
    const count16 = Buffer.alloc(COUNT_BYTES);
    count16.writeUInt16BE(headBlocks);
    return Buffer.concat([count16, toBytes({ changes: listed })]);
  };
  // The positions depend on the size of the head, and their digits can make it larger
  let size = 1;
  while (split(headWith(size)).length > size) size = split(headWith(size)).length;
  const head = split(headWith(size));
  const used = [...head, ...parts];
  const total = Math.max(paddedCount(used.length), paddedCount(count));
  if (total > MAX_BLOCKS) throw new E2eError('This is too much for one entry');
  const filler = Array.from({ length: total - used.length }, () => new Uint8Array());
  return [...used, ...filler].map((bytes) => sealBlock(bytes, context, projectKey));
}

function parsePlace(value: unknown): Place {
  const { blocks, length, ...more } = isRecord(value) ? value : {};
  const isPlace = Object.keys(more).length === 0 && Array.isArray(blocks) && blocks.length > 0 && blocks.every((index) => Number.isSafeInteger(index)) && Number.isSafeInteger(length) && (length as number) >= 0;
  if (!isPlace || Math.max(1, Math.ceil((length as number) / BLOCK_CAPACITY)) !== blocks.length) throw new E2eError('Malformed place of content');
  return { blocks: blocks as number[], length: length as number };
}

/**
 * Reads the changes of one entry. `blocks` has null for whatever is gone. Every
 * block is used once at most, and only blocks of this entry can be named: nobody can
 * tie the content of somebody else's ticket to an own one.
 */
export function unpack(ids: readonly string[], blocks: readonly (Buffer | null)[], context: BlockContext, projectKey: Uint8Array): OpenedChange[] {
  const open = (index: number): Buffer | null => {
    const [id, data] = [ids[index], blocks[index]];
    if (id === undefined || data === undefined) throw new E2eError('Content names a block that is not in its entry');
    return data === null ? null : openBlock({ id, data }, context, projectKey);
  };
  const first = open(0);
  if (first === null) throw new MissingHeadError();
  if (first.length < COUNT_BYTES) throw new E2eError('Malformed head');
  const size = first.readUInt16BE();
  if (size === 0 || size > ids.length) throw new E2eError('Malformed head');
  const parts = [first.subarray(COUNT_BYTES), ...Array.from({ length: size - 1 }, (_, index) => open(index + 1))];
  if (parts.includes(null)) throw new MissingHeadError();
  const { changes, ...more } = fromBytes(Buffer.concat(parts as Buffer[]));
  if (Object.keys(more).length > 0 || !Array.isArray(changes) || !changes.every(isRecord)) throw new E2eError('Malformed head');

  const used = new Set<number>();
  const take = (value: unknown): Place & { readonly ids: readonly string[] } => {
    const place = parsePlace(value);
    const named = place.blocks.map((index) => {
      const id = ids[index];
      if (id === undefined) throw new E2eError('Content names a block that is not in its entry');
      if (index < size || used.has(index)) throw new E2eError('A block is used twice');
      used.add(index);
      return id;
    });
    return { ...place, ids: named };
  };
  const opened = changes.map(({ content, file, ...head }): OpenedChange => {
    const [text, large] = [content, file].map((place) => (place === undefined ? undefined : take(place)));
    const bytes = text === undefined ? null : join(text.blocks.map(open), text.length);
    return {
      head, blocks: [...text?.ids ?? [], ...large?.ids ?? []],
      ...(text === undefined ? {} : { content: bytes === null ? null : fromBytes(bytes) }),
      ...(large === undefined ? {} : { file: { blocks: large.ids, length: large.length } }),
    };
  });
  // Nobody would remove what is in there, because it belongs to no ticket
  if (ids.some((_, index) => index >= size && !used.has(index) && (open(index)?.length ?? 0) > 0)) throw new E2eError('A block has content that belongs to nothing');
  return opened;
}

function join(pieces: readonly (Buffer | null)[], length: number): Buffer | null {
  if (pieces.includes(null)) return null;
  const bytes = Buffer.concat(pieces as Buffer[]);
  if (bytes.length !== length) throw new E2eError('Content has another length than its head says');
  return bytes;
}

/** The content of a file, or null if a block is gone. `blockOf` finds the blocks of the project by their id. */
export function openFile({ blocks, length }: PlacedFile, blockOf: (id: string) => Buffer | null, context: BlockContext, projectKey: Uint8Array): Buffer | null {
  return join(blocks.map((id) => { const data = blockOf(id); return data === null ? null : openBlock({ id, data }, context, projectKey); }), length);
}
