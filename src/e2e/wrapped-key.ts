import { randomBytes } from 'node:crypto';
import { decrypt, encrypt, NONCE_LENGTH } from './cipher.js';
import { E2eError, fromBase64, hash, toBase64 } from './encoding.js';
import { decapsulate, encapsulate, keyId, type Encapsulated, type KeyPair, type PublicKeys } from './keys.js';

/** A project key, encrypted for one member. */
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
