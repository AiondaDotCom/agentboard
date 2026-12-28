import { createHash } from 'node:crypto';

/**
 * Byte encoding of everything that is signed, hashed or authenticated.
 * One value has exactly one encoding, and different values never share one:
 * every value starts with a type byte, and text, lists and objects with a length.
 */
export type Encodable = null | boolean | number | string | Uint8Array | readonly Encodable[] | { readonly [key: string]: Encodable };

/** Any malformed, forged or unexpected cryptographic input. Nothing of it may be used. */
export class E2eError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'E2eError';
  }
}

const TAG = { null: 0, false: 1, true: 2, number: 3, text: 4, bytes: 5, list: 6, object: 7 } as const;
const MAX_DEPTH = 16;

function header(tag: number, length: number): Buffer {
  const bytes = Buffer.alloc(5);
  bytes.writeUInt8(tag);
  bytes.writeUInt32BE(length, 1);
  return bytes;
}

function text(value: string): Buffer {
  if (!value.isWellFormed()) throw new E2eError('Text is not valid Unicode');
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([header(TAG.text, bytes.length), bytes]);
}

function encodeValue(value: Encodable, depth: number): Buffer {
  if (depth > MAX_DEPTH) throw new E2eError('Value is nested too deeply');
  if (value === null) return Buffer.of(TAG.null);
  if (typeof value === 'boolean') return Buffer.of(value ? TAG.true : TAG.false);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new E2eError('Only whole numbers from 0 can be encoded');
    const bytes = Buffer.alloc(9);
    bytes.writeUInt8(TAG.number);
    bytes.writeBigUInt64BE(BigInt(value), 1);
    return bytes;
  }
  if (typeof value === 'string') return text(value);
  if (value instanceof Uint8Array) return Buffer.concat([header(TAG.bytes, value.length), value]);
  if (Array.isArray(value)) {
    const items = value as readonly Encodable[];
    return Buffer.concat([header(TAG.list, items.length), ...items.map((item) => encodeValue(item, depth + 1))]);
  }
  if (typeof value !== 'object') throw new E2eError('Value cannot be encoded');
  // Plain code unit order: independent of locale and of insertion order
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return Buffer.concat([header(TAG.object, entries.length), ...entries.flatMap(([key, item]) => [text(key), encodeValue(item, depth + 1)])]);
}

/** `purpose` separates uses: bytes signed for one purpose are never valid for another. */
export function encode(purpose: string, value: Encodable): Buffer {
  return Buffer.concat([text(`agentboard/v1/${purpose}`), encodeValue(value, 0)]);
}

export function hash(purpose: string, value: Encodable): string {
  return createHash('sha256').update(encode(purpose, value)).digest('hex');
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** Accepts only the one canonical spelling, and only the expected length. */
export function fromBase64(value: unknown, length?: number): Buffer {
  if (typeof value !== 'string') throw new E2eError('Expected Base64 text');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new E2eError('Invalid Base64');
  if (length !== undefined && bytes.length !== length) throw new E2eError('Unexpected length');
  return bytes;
}
