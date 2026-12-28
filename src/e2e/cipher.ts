import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { E2eError, encode, type Encodable } from './encoding.js';

const TAG_LENGTH = 16;
export const KEY_LENGTH = 32;
export const NONCE_LENGTH = 12;

export function newKey(): Buffer {
  return randomBytes(KEY_LENGTH);
}

export function deriveKey(key: Uint8Array, purpose: string, salt: Uint8Array): Buffer {
  if (key.length !== KEY_LENGTH) throw new E2eError('Unexpected key length');
  return Buffer.from(hkdfSync('sha256', key, salt, encode(purpose, null), KEY_LENGTH));
}

/** AES-256-GCM; returns ciphertext and tag. A nonce must never repeat under one key. */
export function encrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, purpose: string, context: Encodable): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(encode(purpose, context));
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function decrypt(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, purpose: string, context: Encodable): Buffer {
  if (sealed.length < TAG_LENGTH) throw new E2eError('Ciphertext is too short');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LENGTH });
  decipher.setAAD(encode(purpose, context));
  decipher.setAuthTag(sealed.subarray(-TAG_LENGTH));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(0, -TAG_LENGTH)), decipher.final()]);
  } catch {
    throw new E2eError('Content was changed or the key does not match');
  }
}
