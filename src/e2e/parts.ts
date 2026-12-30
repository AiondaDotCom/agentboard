import { randomUUID } from 'node:crypto';
import { E2eError } from './encoding.js';
import { LARGEST_MESSAGE } from './transport.js';

/**
 * What does not fit into one message of the transport travels in several. The sizes of
 * messages stay as they are, and nobody has to take in more at once than before.
 */

/** Bytes of one part. Leaves room for path and headers. */
export const PART_SIZE = 16_000_000;

/** `id` belongs to one request or answer, `index` counts from 0. */
export interface Part { readonly id: string; readonly index: number; readonly count: number }

export const fitsInMessage = (message: Uint8Array): boolean => message.length <= LARGEST_MESSAGE;
export const countParts = (body: Uint8Array): number => Math.ceil(body.length / PART_SIZE);
export const partOf = (body: Uint8Array, index: number): Buffer => Buffer.from(body.buffer, body.byteOffset, body.length).subarray(index * PART_SIZE, (index + 1) * PART_SIZE);

export function* inParts(body: Uint8Array): Generator<{ part: Part; body: Buffer }> {
  const [id, count] = [randomUUID(), countParts(body)];
  for (let index = 0; index < count; index++) yield { part: { id, index, count }, body: partOf(body, index) };
}

export function parsePart(value: unknown, most: number): Part {
  const { id, index, count } = (value ?? {}) as Record<string, unknown>;
  const isPart = typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) && Number.isSafeInteger(index) && Number.isSafeInteger(count) && (index as number) >= 0 && (index as number) < (count as number);
  if (!isPart) throw new E2eError('Malformed part');
  if ((count as number) > most) throw new E2eError('Too large');
  return { id, index: index as number, count: count as number };
}

/** Puts the parts of one body together. They come in order. */
export class Joined {
  private readonly pieces: Buffer[] = [];

  constructor(readonly id: string, private readonly count: number) {}

  /** The whole body with its last part. */
  add({ id, index, count }: Part, body: unknown): Buffer | undefined {
    if (id !== this.id || count !== this.count || index !== this.pieces.length) throw new E2eError('A part is missing');
    if (!Buffer.isBuffer(body)) throw new E2eError('Malformed part');
    if (body.length > PART_SIZE) throw new E2eError('Too large');
    this.pieces.push(body);
    return this.pieces.length === count ? Buffer.concat(this.pieces) : undefined;
  }
}
