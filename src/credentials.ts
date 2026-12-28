// ---------------------------------------------------------------------------
// Keys and tokens: created once, shown once, stored only as SHA-256 hashes.
// They are long and random, so a plain hash is enough (no password hashing).
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';

/** Shortest admin or runtime key accepted from the environment or a person. */
export const MIN_KEY_LENGTH = 32;

export type ManagedKey = 'admin' | 'runtime';

export const KEY_VARIABLES: Record<ManagedKey, string> = {
  admin: 'ADMIN_API_KEY',
  runtime: 'RUNTIME_API_KEY',
};

/** Keys given to the server process by its environment. */
export type EnvironmentKeys = Partial<Record<ManagedKey, string>>;

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function generateKey(prefix: 'admin' | 'runtime' | 'ab'): string {
  return `${prefix}-${randomUUID()}`;
}

/**
 * Reads ADMIN_API_KEY and RUNTIME_API_KEY. An empty variable counts as not
 * set, a short one stops the start: its hash could be guessed.
 */
export function readEnvironmentKeys(env: NodeJS.ProcessEnv = process.env): EnvironmentKeys {
  const keys: EnvironmentKeys = {};
  for (const kind of ['admin', 'runtime'] as const) {
    const value = env[KEY_VARIABLES[kind]];
    if (value === undefined || value === '') continue;
    if (value.length < MIN_KEY_LENGTH) {
      throw new Error(
        `${KEY_VARIABLES[kind]} is too short: at least ${String(MIN_KEY_LENGTH)} characters are required. ` +
        'Create a random one with: openssl rand -hex 32',
      );
    }
    keys[kind] = value;
  }
  return keys;
}
