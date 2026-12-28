import { randomBytes } from 'node:crypto';
import { decrypt, deriveKey, encrypt, NONCE_LENGTH } from './cipher.js';
import { E2eError, fromBase64, hash, toBase64 } from './encoding.js';
import { decapsulate, encapsulate, isSigned, keyId, sign, type Encapsulated, type KeyPair, type PublicKeys, type Signature } from './keys.js';

/** Where a text belongs. The server cannot move an envelope anywhere else. */
export interface FieldContext {
  readonly projectId: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly field: string;
}

export interface Envelope {
  readonly v: 1;
  readonly epoch: number;
  /** Counts the changes of this field, starting at 1. */
  readonly version: number;
  readonly author: string;
  readonly salt: string;
  readonly nonce: string;
  readonly ct: string;
  readonly sig: Signature;
}

const SALT_LENGTH = 32;

type Head = Pick<Envelope, 'v' | 'epoch' | 'version' | 'author'>;

function contextOf(field: FieldContext, { v, epoch, version, author }: Head): Record<string, string | number> {
  const { projectId, objectType, objectId, field: name } = field;
  return { v, projectId, objectType, objectId, field: name, epoch, version, author };
}

function signedPart(field: FieldContext, envelope: Omit<Envelope, 'sig'>): Record<string, string | number> {
  return { ...contextOf(field, envelope), salt: envelope.salt, nonce: envelope.nonce, ct: envelope.ct };
}

export function sealText(text: string, field: FieldContext, version: number, epoch: number, projectKey: Uint8Array, author: KeyPair): Envelope {
  if (!text.isWellFormed()) throw new E2eError('Text is not valid Unicode');
  return sealBytes(Buffer.from(text, 'utf8'), field, version, epoch, projectKey, author);
}

export function sealBytes(content: Uint8Array, field: FieldContext, version: number, epoch: number, projectKey: Uint8Array, author: KeyPair): Envelope {
  const salt = randomBytes(SALT_LENGTH);
  const nonce = randomBytes(NONCE_LENGTH);
  const head: Head = { v: 1, epoch, version, author: keyId(author.publicKeys) };
  const ct = encrypt(deriveKey(projectKey, 'envelope-key', salt), nonce, content, 'envelope', contextOf(field, head));
  const unsigned = { ...head, salt: toBase64(salt), nonce: toBase64(nonce), ct: toBase64(ct) };
  return { ...unsigned, sig: sign('envelope', signedPart(field, unsigned), author.secretKeys) };
}

/** Structure only; the server uses it to refuse plaintext in protected fields. */
export function parseEnvelope(value: unknown): Envelope {
  if (typeof value !== 'object' || value === null) throw new E2eError('Expected an encrypted envelope');
  const { v, epoch, version, author, salt, nonce, ct, sig } = value as Record<string, unknown>;
  if (v !== 1) throw new E2eError('Unknown envelope version');
  if (!Number.isSafeInteger(epoch) || (epoch as number) < 1 || !Number.isSafeInteger(version) || (version as number) < 1) throw new E2eError('Invalid epoch or version');
  if (typeof author !== 'string' || !/^[0-9a-f]{64}$/.test(author)) throw new E2eError('Invalid author');
  fromBase64(salt, SALT_LENGTH);
  fromBase64(nonce, NONCE_LENGTH);
  if (fromBase64(ct).length < 16) throw new E2eError('Ciphertext is too short');
  if (typeof sig !== 'object' || sig === null) throw new E2eError('Signature is missing');
  const { ed25519, mldsa65 } = sig as Record<string, unknown>;
  const signature = { ed25519: toBase64(fromBase64(ed25519, 64)), mldsa65: toBase64(fromBase64(mldsa65, 3309)) };
  return { v, epoch: epoch as number, version: version as number, author, salt: salt as string, nonce: nonce as string, ct: ct as string, sig: signature };
}

export function isEnvelopeSigned(envelope: Envelope, field: FieldContext, author: PublicKeys): boolean {
  return envelope.author === keyId(author) && isSigned('envelope', signedPart(field, envelope), envelope.sig, author);
}

export function openText(envelope: Envelope, field: FieldContext, projectKey: Uint8Array, author: PublicKeys): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(openBytes(envelope, field, projectKey, author));
}

/** Checks author and signatures before decrypting. */
export function openBytes(envelope: Envelope, field: FieldContext, projectKey: Uint8Array, author: PublicKeys): Buffer {
  const checked = parseEnvelope(envelope);
  if (!isEnvelopeSigned(checked, field, author)) throw new E2eError('Signature of the content is invalid');
  return decryptBytes(checked, field, projectKey);
}

/**
 * Only for the owner after a restore, when the list with the keys of the authors
 * is gone in every copy. The server could have written this, so it is never part
 * of a project and always shown as unchecked.
 */
export function openUnchecked(envelope: Envelope, field: FieldContext, projectKey: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(openUncheckedBytes(envelope, field, projectKey));
}

export function openUncheckedBytes(envelope: Envelope, field: FieldContext, projectKey: Uint8Array): Buffer {
  return decryptBytes(parseEnvelope(envelope), field, projectKey);
}

function decryptBytes(checked: Envelope, field: FieldContext, projectKey: Uint8Array): Buffer {
  const key = deriveKey(projectKey, 'envelope-key', fromBase64(checked.salt));
  return decrypt(key, fromBase64(checked.nonce), fromBase64(checked.ct), 'envelope', contextOf(field, checked));
}

export function envelopeHash(envelope: Envelope): string {
  return hash('envelope-hash', { ...envelope, sig: { ...envelope.sig } });
}

// ---- Project keys, wrapped for one member each ----

export interface WrappedKey {
  readonly projectId: string;
  readonly epoch: number;
  readonly recipient: string;
  readonly kem: Encapsulated;
  readonly nonce: string;
  readonly ct: string;
}

export function wrapProjectKey(projectKey: Uint8Array, projectId: string, epoch: number, recipient: PublicKeys): WrappedKey {
  const { secret, sent } = encapsulate(recipient);
  const nonce = randomBytes(NONCE_LENGTH);
  const context = { projectId, epoch, recipient: keyId(recipient) };
  return { ...context, kem: sent, nonce: toBase64(nonce), ct: toBase64(encrypt(secret, nonce, projectKey, 'project-key', context)) };
}

export function unwrapProjectKey(wrapped: WrappedKey, projectId: string, epoch: number, recipient: KeyPair): Buffer {
  // From what is expected, never from what the server says
  const context = { projectId, epoch, recipient: keyId(recipient.publicKeys) };
  const key = decrypt(decapsulate(wrapped.kem, recipient), fromBase64(wrapped.nonce, NONCE_LENGTH), fromBase64(wrapped.ct), 'project-key', context);
  if (key.length !== 32) throw new E2eError('Unexpected key length');
  return key;
}

export function wrappedKeyHash({ projectId, epoch, recipient, kem, nonce, ct }: WrappedKey): string {
  return hash('wrapped-key-hash', { projectId, epoch, recipient, kem: { x25519: kem.x25519, mlkem1024: kem.mlkem1024 }, nonce, ct });
}
