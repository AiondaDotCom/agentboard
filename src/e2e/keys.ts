import {
  createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync,
  randomBytes, sign as nodeSign, verify as nodeVerify, type KeyObject,
} from 'node:crypto';
import { ml_dsa65 as mlDsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 as mlKem1024 } from '@noble/post-quantum/ml-kem.js';
import { E2eError, encode, fromBase64, toBase64, type Encodable } from './encoding.js';

/** Public keys of an agent, a computer of the owner, the owner or a server. Base64. */
export interface PublicKeys {
  readonly x25519: string;
  readonly mlkem1024: string;
  readonly ed25519: string;
  readonly mldsa65: string;
}

/** Secret counterpart; every value is a seed, so the public keys follow from it. */
export type SecretKeys = PublicKeys;

export interface KeyPair {
  readonly publicKeys: PublicKeys;
  readonly secretKeys: SecretKeys;
}

export interface Signature {
  readonly ed25519: string;
  readonly mldsa65: string;
}

const PUBLIC_LENGTHS = { x25519: 32, mlkem1024: 1568, ed25519: 32, mldsa65: 1952 } as const;
const SECRET_LENGTHS = { x25519: 32, mlkem1024: 64, ed25519: 32, mldsa65: 32 } as const;
const SIGNATURE_LENGTHS = { ed25519: 64, mldsa65: 3309 } as const;

// Fixed DER frames around raw 32 byte keys (RFC 8410)
const PKCS8 = { x25519: '302e020100300506032b656e04220420', ed25519: '302e020100300506032b657004220420' } as const;
const SPKI = { x25519: '302a300506032b656e032100', ed25519: '302a300506032b6570032100' } as const;

type Curve = keyof typeof PKCS8;

function secretKey(curve: Curve, seed: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([Buffer.from(PKCS8[curve], 'hex'), seed]), format: 'der', type: 'pkcs8' });
}

function publicKey(curve: Curve, raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([Buffer.from(SPKI[curve], 'hex'), raw]), format: 'der', type: 'spki' });
}

function rawPublicKey(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' }).subarray(-32);
}

/** Checks structure and lengths and drops anything unknown. */
export function parsePublicKeys(value: unknown): PublicKeys {
  if (typeof value !== 'object' || value === null) throw new E2eError('Public keys are missing');
  const input = value as Record<string, unknown>;
  const checked = Object.entries(PUBLIC_LENGTHS).map(([name, length]) => [name, toBase64(fromBase64(input[name], length))]);
  return Object.fromEntries(checked) as unknown as PublicKeys;
}

export function keyPairFromSecret(secretKeys: SecretKeys): KeyPair {
  const seed = (name: keyof SecretKeys): Buffer => fromBase64(secretKeys[name], SECRET_LENGTHS[name]);
  return {
    secretKeys,
    publicKeys: {
      x25519: toBase64(rawPublicKey(createPublicKey(secretKey('x25519', seed('x25519'))))),
      mlkem1024: toBase64(mlKem1024.keygen(seed('mlkem1024')).publicKey),
      ed25519: toBase64(rawPublicKey(createPublicKey(secretKey('ed25519', seed('ed25519'))))),
      mldsa65: toBase64(mlDsa65.keygen(seed('mldsa65')).publicKey),
    },
  };
}

export function generateKeyPair(): KeyPair {
  const secrets = Object.entries(SECRET_LENGTHS).map(([name, length]) => [name, toBase64(randomBytes(length))]);
  return keyPairFromSecret(Object.fromEntries(secrets) as unknown as SecretKeys);
}

/** Identifies all four keys at once: replacing any of them changes it. */
export function keyId(keys: PublicKeys): string {
  return createHash('sha256').update(encode('key-id', { ...parsePublicKeys(keys) })).digest('hex');
}

/** Key id for people: the first 160 bits in groups of four. */
export function fingerprint(keys: PublicKeys): string {
  return (keyId(keys).slice(0, 40).toUpperCase().match(/.{4}/g) as string[]).join(' ');
}

// ---- Signatures: classic and post-quantum, both must be valid ----

export function sign(purpose: string, value: Encodable, secretKeys: SecretKeys): Signature {
  const message = encode(purpose, value);
  const seed = fromBase64(secretKeys.mldsa65, SECRET_LENGTHS.mldsa65);
  return {
    ed25519: toBase64(nodeSign(null, message, secretKey('ed25519', fromBase64(secretKeys.ed25519, 32)))),
    mldsa65: toBase64(mlDsa65.sign(message, mlDsa65.keygen(seed).secretKey)),
  };
}

export function isSigned(purpose: string, value: Encodable, signature: Signature, keys: PublicKeys): boolean {
  try {
    const message = encode(purpose, value);
    const ed25519 = fromBase64(signature.ed25519, SIGNATURE_LENGTHS.ed25519);
    const mldsa65 = fromBase64(signature.mldsa65, SIGNATURE_LENGTHS.mldsa65);
    return nodeVerify(null, message, publicKey('ed25519', fromBase64(keys.ed25519, 32)), ed25519)
      && mlDsa65.verify(mldsa65, message, fromBase64(keys.mldsa65, PUBLIC_LENGTHS.mldsa65));
  } catch {
    return false;
  }
}

// ---- Key encapsulation: X25519 and ML-KEM-1024 combined ----

export type KemPublicKeys = Pick<PublicKeys, 'x25519' | 'mlkem1024'>;

export interface KemPair {
  readonly publicKeys: KemPublicKeys;
  readonly secretKeys: KemPublicKeys;
}

/** For a single exchange, so without keys for signatures. */
export function generateKemPair(): KemPair {
  const [classic, quantum] = [randomBytes(SECRET_LENGTHS.x25519), randomBytes(SECRET_LENGTHS.mlkem1024)];
  return {
    secretKeys: { x25519: toBase64(classic), mlkem1024: toBase64(quantum) },
    publicKeys: { x25519: toBase64(rawPublicKey(createPublicKey(secretKey('x25519', classic)))), mlkem1024: toBase64(mlKem1024.keygen(quantum).publicKey) },
  };
}

export function parseKemPublicKeys(value: unknown): KemPublicKeys {
  const { x25519, mlkem1024 } = (value ?? {}) as Record<string, unknown>;
  return { x25519: toBase64(fromBase64(x25519, PUBLIC_LENGTHS.x25519)), mlkem1024: toBase64(fromBase64(mlkem1024, PUBLIC_LENGTHS.mlkem1024)) };
}

export interface Encapsulated {
  readonly x25519: string;
  readonly mlkem1024: string;
}

function combine(classic: Uint8Array, quantum: Uint8Array, sent: Encapsulated, keys: KemPublicKeys): Buffer {
  const parts = [sent.x25519, sent.mlkem1024, keys.x25519, keys.mlkem1024].map((part) => fromBase64(part));
  const transcript = createHash('sha256').update(Buffer.concat(parts)).digest();
  const info = Buffer.concat([Buffer.from('agentboard-kem-v1'), transcript]);
  return Buffer.from(hkdfSync('sha256', Buffer.concat([classic, quantum]), Buffer.alloc(0), info, 32));
}

/** A fresh secret only the holder of the matching secret keys can recover. */
export function encapsulate(keys: KemPublicKeys): { secret: Buffer; sent: Encapsulated } {
  const ephemeral = generateKeyPairSync('x25519');
  const classic = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: publicKey('x25519', fromBase64(keys.x25519, 32)) });
  const quantum = mlKem1024.encapsulate(fromBase64(keys.mlkem1024, PUBLIC_LENGTHS.mlkem1024));
  const sent = { x25519: toBase64(rawPublicKey(ephemeral.publicKey)), mlkem1024: toBase64(quantum.cipherText) };
  return { secret: combine(classic, quantum.sharedSecret, sent, keys), sent };
}

export function decapsulate(sent: Encapsulated, pair: KemPair): Buffer {
  const classic = diffieHellman({
    privateKey: secretKey('x25519', fromBase64(pair.secretKeys.x25519, 32)),
    publicKey: publicKey('x25519', fromBase64(sent.x25519, 32)),
  });
  const { secretKey: quantumKey } = mlKem1024.keygen(fromBase64(pair.secretKeys.mlkem1024, SECRET_LENGTHS.mlkem1024));
  const quantum = mlKem1024.decapsulate(fromBase64(sent.mlkem1024, 1568), quantumKey);
  return combine(classic, quantum, sent, pair.publicKeys);
}
