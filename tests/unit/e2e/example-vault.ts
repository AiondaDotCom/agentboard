import { randomBytes } from 'node:crypto';
import type { OwnerVault } from '../../../src/e2e/vault.js';

const random = (length: number): string => randomBytes(length).toString('base64');

/** A well-formed vault with random bytes. Nobody can open it, and the server cannot tell. */
export function exampleVault(number: number, passkeys = 1, keyPairs = 1): OwnerVault {
  return {
    number,
    password: { salt: random(32), memory: 65536, passes: 3, lanes: 1, share: random(32) },
    passkeys: Array.from({ length: passkeys }, () => ({ credentialId: random(1023), name: 'Secret laptop', prfInput: random(32), salt: random(32), share: random(32) })),
    phrase: { salt: random(32), share: random(32) },
    keys: { salt: random(32), nonce: random(12), sealed: random(160 * keyPairs + 16) },
  };
}

/** Every text in it, none of which may show up anywhere else. */
export function secretsOf({ password, passkeys, phrase, keys }: OwnerVault): string[] {
  return [password, ...passkeys, phrase, keys].flatMap((part) => Object.values(part).filter((value) => typeof value === 'string'));
}
