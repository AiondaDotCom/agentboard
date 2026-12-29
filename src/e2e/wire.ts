import { E2eError } from './encoding.js';
import type { Entry } from './entry.js';
import type { WrappedKey } from './wrapped-key.js';

/**
 * How values with binary parts travel and are stored: JSON, then all bytes one after
 * the other. Base64 would make every block a third larger, twice with the transport around it.
 */

/** An entry with its blocks, in the order of `entry.blocks`. Null for blocks that are gone. */
export interface StoredEntry { readonly entry: Entry; readonly blocks: readonly (Buffer | null)[] }
/** What a client sends to add an entry. */
export interface Submission { readonly entry: Entry; readonly blocks: readonly Buffer[]; readonly keys: readonly WrappedKey[] }

/** Content type of such a body in requests and answers. */
export const BODY_TYPE = 'application/vnd.agentboard.body';

const LENGTH_BYTES = 4;
/** Stands in the JSON for bytes, with their length. */
const BYTES = '$bytes';
const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

export function encodeBody(value: unknown): Buffer {
  const parts: Uint8Array[] = [];
  const replace = (item: unknown): unknown => {
    if (item instanceof Uint8Array) {
      parts.push(item);
      return { [BYTES]: item.length };
    }
    if (Array.isArray(item)) return item.map(replace);
    if (!isObject(item)) return item;
    // Text from outside must not turn into bytes
    if (Object.hasOwn(item, BYTES)) throw new E2eError(`"${BYTES}" is reserved`);
    return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, replace(inner)]));
  };
  const json = Buffer.from(JSON.stringify(replace(value) ?? null), 'utf8');
  const length = Buffer.alloc(LENGTH_BYTES);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json, ...parts]);
}

export function decodeBody(body: Buffer): unknown {
  if (body.length < LENGTH_BYTES) throw new E2eError('Malformed message');
  let position = LENGTH_BYTES + body.readUInt32BE();
  if (position > body.length) throw new E2eError('Malformed message');
  const restore = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(restore);
    if (!isObject(item)) return item;
    if (!Object.hasOwn(item, BYTES)) return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, restore(inner)]));
    const length = (item as Record<string, unknown>)[BYTES];
    if (!Number.isSafeInteger(length) || (length as number) < 0 || position + (length as number) > body.length) throw new E2eError('Malformed message');
    const bytes = body.subarray(position, position + (length as number));
    position += length as number;
    return bytes;
  };
  let restored: unknown;
  try {
    restored = restore(JSON.parse(body.toString('utf8', LENGTH_BYTES, position)));
  } catch {
    // Also if it is nested too deeply
    throw new E2eError('Malformed message');
  }
  if (position !== body.length) throw new E2eError('Malformed message');
  return restored;
}
