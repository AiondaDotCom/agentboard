import { createHash, randomBytes } from 'node:crypto';
import { decrypt, deriveKey, encrypt, NONCE_LENGTH } from './cipher.js';
import { E2eError, encode } from './encoding.js';

/**
 * The only form in which content of an encrypted project is stored, as in CryFS:
 * blocks of one size with random ids. Neither says what is inside.
 */

/** Structure, encryption and block size of a project. Fixed when it is created, and never negotiated. */
export const FORMAT = 2;
/** So many blocks fit into one entry: 64 MiB. */
export const MAX_BLOCKS = 8192;

/** Bytes before the encryption. See "Block size" in docs/e2e-format.md. */
export const BLOCK_SIZE = 8 * 1024;
const LENGTH_BYTES = 4;
/** What fits into one block. */
export const BLOCK_CAPACITY = BLOCK_SIZE - LENGTH_BYTES;
const TAG_LENGTH = 16;
/** Nonce, ciphertext and tag. */
export const SEALED_BLOCK_SIZE = NONCE_LENGTH + BLOCK_SIZE + TAG_LENGTH;

const ID = /^[0-9a-f]{64}$/;
export const isBlockId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);

/** Where a block belongs. The server cannot move it to another project or epoch. */
export interface BlockContext { readonly projectId: string; readonly epoch: number }
export interface Block { readonly id: string; readonly data: Buffer }

const contextOf = ({ projectId, epoch }: BlockContext, id: string): { format: number; projectId: string; epoch: number; id: string } => ({ format: FORMAT, projectId, epoch, id });
const keyOf = (projectKey: Uint8Array, id: string): Buffer => deriveKey(projectKey, 'block-key', Buffer.from(id, 'hex'));

export function sealBlock(content: Uint8Array, context: BlockContext, projectKey: Uint8Array): Block {
  if (content.length > BLOCK_CAPACITY) throw new E2eError('Too much for one block');
  const id = randomBytes(32).toString('hex');
  const nonce = randomBytes(NONCE_LENGTH);
  const plain = Buffer.alloc(BLOCK_SIZE);
  plain.writeUInt32BE(content.length);
  plain.set(content, LENGTH_BYTES);
  return { id, data: Buffer.concat([nonce, encrypt(keyOf(projectKey, id), nonce, plain, 'block', contextOf(context, id))]) };
}

export function openBlock({ id, data }: Block, context: BlockContext, projectKey: Uint8Array): Buffer {
  if (!isBlockId(id) || data.length !== SEALED_BLOCK_SIZE) throw new E2eError('Malformed block');
  const plain = decrypt(keyOf(projectKey, id), data.subarray(0, NONCE_LENGTH), data.subarray(NONCE_LENGTH), 'block', contextOf(context, id));
  const length = plain.readUInt32BE();
  // One content has one form, so nothing can be hidden behind it
  if (length > BLOCK_CAPACITY || plain.subarray(LENGTH_BYTES + length).some((byte) => byte !== 0)) throw new E2eError('Malformed block');
  return plain.subarray(LENGTH_BYTES, LENGTH_BYTES + length);
}

/** Signed in the entry, so that whoever writes answers for exactly these bytes. */
export function blockHash(data: Uint8Array): string {
  return createHash('sha256').update(encode('block-hash', data)).digest('hex');
}

const SMALLEST = 2;
/** 1 MiB. Doubling beyond that would waste too much. */
const LARGEST_STEP = 128;

/** How many blocks an entry with `needed` ones has, so that their number says little about its size. */
export function paddedCount(needed: number): number {
  let step = SMALLEST;
  while (step < needed && step < LARGEST_STEP) step *= 2;
  return step >= needed ? step : Math.ceil(needed / LARGEST_STEP) * LARGEST_STEP;
}
/** An entry without content has none, see `entry.ts`. */
export const isPaddedCount = (count: number): boolean => count === 0 || paddedCount(count) === count;
