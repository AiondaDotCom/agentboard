import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeBody, encodeBody } from '../../../src/e2e/wire.js';

const framed = (json: string, more = Buffer.alloc(0)): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(Buffer.byteLength(json));
  return Buffer.concat([length, Buffer.from(json), more]);
};

describe('messages with binary parts', () => {
  it('come back as they were, without growing', () => {
    const [first, second] = [randomBytes(8220), randomBytes(3)];
    const value = { entries: [{ entry: { seq: 1, text: 'ü' }, blocks: [first, null, second, Buffer.alloc(0)] }], isNew: true, count: 0 };
    const body = encodeBody(value);
    expect(decodeBody(body)).toEqual(value);
    expect(body.length).toBeLessThan(8223 + 200);
    expect(decodeBody(encodeBody(undefined))).toBeNull();
  });

  it('do not take text for bytes', () => {
    expect(() => encodeBody({ body: { $bytes: 5 } })).toThrow('reserved');
  });

  it('are refused if they are malformed', () => {
    const wrong = [Buffer.of(1), framed('{}').subarray(0, 5), framed('no json'), framed('{}', Buffer.of(1)), framed('{"$bytes":2}', Buffer.of(1)), framed('{"$bytes":-1}'), framed('{"$bytes":"1"}'), framed(`${'['.repeat(100_000)}${']'.repeat(100_000)}`)];
    for (const body of wrong) expect(() => decodeBody(body)).toThrow('Malformed message');
  });
});
