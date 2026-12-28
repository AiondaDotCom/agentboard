import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import { decrypt, encrypt, NONCE_LENGTH } from '../../src/e2e/cipher.js';
import { fromBase64, toBase64 } from '../../src/e2e/encoding.js';
import { decapsulate, encapsulate, generateKeyPair, keyId, keyPairFromSecret, type Encapsulated, type KeyPair, type PublicKeys, type SecretKeys } from '../../src/e2e/keys.js';
import type { Member } from '../../src/e2e/membership.js';
import type { OwnerKeys } from '../../src/e2e/vault.js';
import type { Store } from './store.js';

/** The key pair of this computer. It signs what the owner writes here, and can be removed like an agent. */
export interface Computer { readonly id: string; readonly name: string; readonly keys: KeyPair }

interface Stored {
  readonly id: string; readonly name: string; readonly keys: PublicKeys;
  /** Key id of the owner who can open the secret keys. */
  readonly owner: string;
  readonly kem: Encapsulated; readonly nonce: string; readonly ct: string;
}

const FILE = 'computer.json';
const PURPOSE = 'computer-key';

export const memberOf = ({ id, name, keys }: Computer): Member => ({ agentId: id, name, keys: keys.publicKeys, computer: true });

function context({ id, name, keys, owner }: Pick<Stored, 'id' | 'name' | 'keys' | 'owner'>): Record<string, string> {
  return { id, name, computer: keyId(keys), owner };
}

/** Encrypted for the owner: a computer that is stolen while it is locked gives nothing away. */
function save(store: Store, { id, name, keys }: Computer, owner: PublicKeys): void {
  const { secret, sent } = encapsulate(owner);
  const nonce = randomBytes(NONCE_LENGTH);
  const open = { id, name, keys: keys.publicKeys, owner: keyId(owner) };
  const ct = encrypt(secret, nonce, Buffer.from(JSON.stringify(keys.secretKeys)), PURPOSE, context(open));
  store.write(FILE, { ...open, kem: sent, nonce: toBase64(nonce), ct: toBase64(ct) } satisfies Stored);
}

function read(store: Store, { current }: OwnerKeys): Computer | undefined {
  const stored = store.read(FILE) as Stored | undefined;
  // One that was sealed for earlier keys may be known to whoever has these
  if (stored?.owner !== keyId(current.publicKeys)) return undefined;
  try {
    const secrets = decrypt(decapsulate(stored.kem, current), fromBase64(stored.nonce), fromBase64(stored.ct), PURPOSE, context(stored));
    return { id: stored.id, name: stored.name, keys: keyPairFromSecret(JSON.parse(secrets.toString('utf8')) as SecretKeys) };
  } catch {
    // Damaged. A new key pair is no loss, the old one can be removed in the list of members
    return undefined;
  }
}

/** Only while the keys of the owner are open. The first time, this creates the key pair. */
export function computerOf(store: Store, keys: OwnerKeys): Computer {
  const known = read(store, keys);
  if (known !== undefined) return known;
  const computer = { id: randomUUID(), name: os.hostname().slice(0, 100), keys: generateKeyPair() };
  save(store, computer, keys.current.publicKeys);
  return computer;
}

/** The next one gets a new key pair, for a computer that was removed or after a change of the owner's keys. */
export function forgetComputer(store: Store): void {
  store.remove(FILE);
}
