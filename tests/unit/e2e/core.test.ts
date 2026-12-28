import { createHash, createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify, type KeyObject } from 'node:crypto';
import * as nodeCrypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ml_dsa65 as mlDsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 as mlKem1024 } from '@noble/post-quantum/ml-kem.js';
import { decrypt, deriveKey, encrypt, newKey } from '../../../src/e2e/cipher.js';
import { E2eError, encode, fromBase64, hash, toBase64, type Encodable } from '../../../src/e2e/encoding.js';
import { decapsulate, encapsulate, fingerprint, generateKeyPair, isSigned, keyId, keyPairFromSecret, parsePublicKeys, sign } from '../../../src/e2e/keys.js';

const flip = (base64: string, at = 0): string => {
  const bytes = Buffer.from(base64, 'base64');
  bytes[at] = (bytes[at] ?? 0) ^ 1;
  return toBase64(bytes);
};
const pair = generateKeyPair();

describe('encoding', () => {
  it('has one fixed form', () => {
    expect(encode('t', { b: [1, true], a: null }).toString('hex')).toBe(
      '040000000f' + Buffer.from('agentboard/v1/t').toString('hex')
      + '0700000002' + '040000000161' + '00' + '040000000162' + '0600000002' + '030000000000000001' + '02');
    expect(encode('t', { a: 1, b: 2 })).toEqual(encode('t', { b: 2, a: 1 }));
  });

  it('never gives two different values the same bytes', () => {
    const values: Encodable[] = [
      null, false, true, 0, 1, '', '0', 'ab', ['ab'], ['a', 'b'], ['a', ['b']], [['a'], 'b'], [], [[]], {}, [{}],
      { a: 'b' }, { ab: '' }, ['a', 'b', ''], Buffer.from('ab'), { a: null }, { a: false }, 'é', 'e\u0301',
    ];
    const all = values.flatMap((value) => ['p', 'q'].map((purpose) => encode(purpose, value).toString('hex')));
    expect(new Set(all).size).toBe(all.length);
    expect(hash('p', 'a')).not.toBe(hash('q', 'a'));
  });

  it('refuses what has no unambiguous form', () => {
    let deep: Encodable = 1;
    for (let i = 0; i < 20; i++) deep = [deep];
    for (const value of [-1, 1.5, NaN, 2 ** 53, '\ud800', undefined as unknown as null, deep, { '\udc00': 1 }]) expect(() => encode('t', value)).toThrow(E2eError);
  });

  it('accepts only canonical Base64', () => {
    expect(fromBase64('AQI=')).toEqual(Buffer.of(1, 2));
    for (const value of ['AQI', 'AQJ=', 'AQ I=', 'AQI=\n', '_-8=', 5, undefined]) expect(() => fromBase64(value)).toThrow(E2eError);
    expect(() => fromBase64('AQI=', 3)).toThrow('Unexpected length');
  });
});

describe('cipher', () => {
  it('opens only with the same key, nonce, purpose and context', () => {
    const [key, nonce] = [newKey(), Buffer.alloc(12, 1)];
    const sealed = encrypt(key, nonce, Buffer.from('x'), 'p', 'c');
    expect(decrypt(key, nonce, sealed, 'p', 'c').toString()).toBe('x');
    expect(() => decrypt(newKey(), nonce, sealed, 'p', 'c')).toThrow(E2eError);
    expect(() => decrypt(key, Buffer.alloc(12, 2), sealed, 'p', 'c')).toThrow(E2eError);
    expect(() => decrypt(key, nonce, sealed, 'q', 'c')).toThrow(E2eError);
    expect(() => decrypt(key, nonce, sealed, 'p', 'd')).toThrow(E2eError);
    expect(() => decrypt(key, nonce, sealed.subarray(0, 15), 'p', 'c')).toThrow('too short');
    expect(() => deriveKey(Buffer.alloc(31), 'p', nonce)).toThrow('key length');
  });
});

describe('keys', () => {
  it('follow from their secret part, and the id covers all four', () => {
    expect(keyPairFromSecret(pair.secretKeys)).toEqual(pair);
    for (const name of ['x25519', 'mlkem1024', 'ed25519', 'mldsa65'] as const) {
      expect(keyId({ ...pair.publicKeys, [name]: flip(pair.publicKeys[name]) })).not.toBe(keyId(pair.publicKeys));
    }
    expect(fingerprint(pair.publicKeys)).toMatch(/^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
    expect(() => parsePublicKeys(null)).toThrow('missing');
    expect(() => parsePublicKeys({ ...pair.publicKeys, ed25519: 'AA==' })).toThrow('length');
    expect(parsePublicKeys({ ...pair.publicKeys, extra: 1 })).toEqual(pair.publicKeys);
  });

  it('need both signatures', () => {
    const signature = sign('p', { a: 1 }, pair.secretKeys);
    expect(isSigned('p', { a: 1 }, signature, pair.publicKeys)).toBe(true);
    expect(isSigned('p', { a: 2 }, signature, pair.publicKeys)).toBe(false);
    expect(isSigned('q', { a: 1 }, signature, pair.publicKeys)).toBe(false);
    expect(isSigned('p', { a: 1 }, signature, generateKeyPair().publicKeys)).toBe(false);
    expect(isSigned('p', { a: 1 }, { ...signature, ed25519: flip(signature.ed25519) }, pair.publicKeys)).toBe(false);
    expect(isSigned('p', { a: 1 }, { ...signature, mldsa65: flip(signature.mldsa65) }, pair.publicKeys)).toBe(false);
    const other = sign('p', { a: 1 }, generateKeyPair().secretKeys);
    expect(isSigned('p', { a: 1 }, { ...signature, mldsa65: other.mldsa65 }, pair.publicKeys)).toBe(false);
    expect(isSigned('p', { a: 1 }, { ...signature, ed25519: other.ed25519 }, pair.publicKeys)).toBe(false);
    expect(isSigned('p', { a: 1 }, { ed25519: '', mldsa65: '' }, pair.publicKeys)).toBe(false);
  });

  it('share a secret that depends on both methods and the recipient', () => {
    const { secret, sent } = encapsulate(pair.publicKeys);
    expect(decapsulate(sent, pair)).toEqual(secret);
    const other = generateKeyPair();
    expect(decapsulate(sent, other)).not.toEqual(secret);
    const mixed = (name: 'x25519' | 'mlkem1024'): Buffer => decapsulate(sent, {
      publicKeys: pair.publicKeys, secretKeys: { ...pair.secretKeys, [name]: other.secretKeys[name] },
    });
    expect(mixed('x25519')).not.toEqual(secret);
    expect(mixed('mlkem1024')).not.toEqual(secret);
    expect(decapsulate({ ...sent, mlkem1024: flip(sent.mlkem1024) }, pair)).not.toEqual(secret);
    // A key of order one would make the classic part predictable
    expect(() => decapsulate({ ...sent, x25519: toBase64(Buffer.alloc(32)) }, pair)).toThrow();
  });
});

// Second implementation: OpenSSL, part of Node.js from version 24
const native = nodeCrypto as unknown as { encapsulate?: (key: KeyObject) => { sharedKey: Buffer; ciphertext: Buffer }; decapsulate: (key: KeyObject, sent: Uint8Array) => Buffer };
const oid = { mlkem1024: '0609608648016503040403', mldsa65: '0609608648016503040312' };
const der = (...parts: (string | Uint8Array)[]): Buffer => Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'hex') : part)));
const len = (n: number): string => (n < 128 ? n.toString(16).padStart(2, '0') : `82${n.toString(16).padStart(4, '0')}`);
const spki = (id: string, raw: Uint8Array): KeyObject => {
  const bits = der('03', len(raw.length + 1), '00', raw);
  const algorithm = der('300b', id);
  return createPublicKey({ key: der('30', len(bits.length + algorithm.length), algorithm, bits), format: 'der', type: 'spki' });
};
const pkcs8 = (id: string, seed: Uint8Array): KeyObject => {
  const inner = der('80', len(seed.length), seed);
  const body = der('020100', '300b', id, '04', len(inner.length), inner);
  return createPrivateKey({ key: der('30', len(body.length), body), format: 'der', type: 'pkcs8' });
};

describe.runIf(native.encapsulate !== undefined)('agreement with OpenSSL', () => {
  it('for ML-KEM-1024 in both directions', () => {
    const seed = fromBase64(pair.secretKeys.mlkem1024);
    const raw = fromBase64(pair.publicKeys.mlkem1024);
    const { sharedKey, ciphertext } = (native.encapsulate as NonNullable<typeof native.encapsulate>)(spki(oid.mlkem1024, raw));
    expect(Buffer.from(mlKem1024.decapsulate(ciphertext, mlKem1024.keygen(seed).secretKey))).toEqual(sharedKey);
    const { cipherText, sharedSecret } = mlKem1024.encapsulate(raw);
    expect(native.decapsulate(pkcs8(oid.mlkem1024, seed), cipherText)).toEqual(Buffer.from(sharedSecret));
  });

  it('for ML-DSA-65 in both directions', () => {
    const seed = fromBase64(pair.secretKeys.mldsa65);
    const raw = fromBase64(pair.publicKeys.mldsa65);
    const message = Buffer.from('message');
    expect(mlDsa65.verify(nodeSign(null, message, pkcs8(oid.mldsa65, seed)), message, raw)).toBe(true);
    expect(nodeVerify(null, message, spki(oid.mldsa65, raw), mlDsa65.sign(message, mlDsa65.keygen(seed).secretKey))).toBe(true);
  });
});

it('key ids are plain SHA-256 over the documented bytes', () => {
  expect(keyId(pair.publicKeys)).toBe(createHash('sha256').update(encode('key-id', { ...pair.publicKeys })).digest('hex'));
});
