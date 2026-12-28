import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { decrypt, deriveKey, encrypt, KEY_LENGTH, newKey, NONCE_LENGTH } from './cipher.js';
import { E2eError, fromBase64, toBase64, type Encodable } from './encoding.js';
import { keyId, keyPairFromSecret, type KeyPair, type SecretKeys } from './keys.js';

// The owner's keys are encrypted with a random master key. It is split into three
// shares (password, passkey, phrase). Any two give it back, one alone says nothing.

export interface PasskeyShare {
  readonly credentialId: string;
  readonly name: string;
  readonly prfInput: string;
  readonly salt: string;
  readonly share: string;
}

/** What the server stores. Binary values are Base64. */
export interface OwnerVault {
  /** Number of the split, from 1. */
  readonly number: number;
  /** Random. After a restore there can be two splits with the same number. */
  readonly id?: string;
  /** Ids of all splits before, newest first. Only they can be replaced by this one. */
  readonly previous?: readonly string[];
  /** Ids of the owner keys inside, the current one first. Readable, to see whether two splits hold the same ones. */
  readonly owners?: readonly string[];
  /** Argon2id parameters, memory in KiB. */
  readonly password: { readonly salt: string; readonly memory: number; readonly passes: number; readonly lanes: number; readonly share: string };
  readonly passkeys: readonly PasskeyShare[];
  readonly phrase: { readonly salt: string; readonly share: string };
  readonly keys: { readonly salt: string; readonly nonce: string; readonly sealed: string };
}

export interface OwnerKeys {
  readonly current: KeyPair;
  /** Only for opening old project keys, never for signing. */
  readonly former: readonly KeyPair[];
}

/** How to open: any two different ones. `share` is the unwrapped password share kept on a set-up computer. */
export interface Factors {
  readonly password?: string;
  readonly share?: string;
  readonly passkey?: { credentialId: string; prf: string };
  readonly phrase?: string;
}

const SALT_LENGTH = 32;
const TAG_LENGTH = 16;
const MAX_PASSKEYS = 20;
const MAX_KEY_PAIRS = 100;
const MAX_PREVIOUS = 1000;
const SPLIT_ID = /^[0-9a-f]{32}$/;
const CREDENTIAL_ID = { min: 16, max: 1023 } as const; // WebAuthn

// New splits use the minimum. The maximum keeps a server from stalling the client.
const ARGON2 = { memory: { min: 65536, max: 262144 }, passes: { min: 3, max: 10 }, lanes: { min: 1, max: 4 } } as const;

// ---- Structure ----

function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new E2eError('The protected owner keys are incomplete');
  return value as Record<string, unknown>;
}

function binary(value: unknown, length: number): string {
  return toBase64(fromBase64(value, length));
}

function whole(value: unknown, { min, max }: { min: number; max: number }): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new E2eError('A number in the protected owner keys is out of range');
  }
  return value as number;
}

function parsePasskey(value: unknown): PasskeyShare {
  const input = fields(value);
  const credentialId = fromBase64(input['credentialId']);
  whole(credentialId.length, CREDENTIAL_ID);
  const name = input['name'];
  // Shown to people: without line breaks and characters that change the reading direction
  if (typeof name !== 'string' || !/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]{1,100}$/u.test(name)) throw new E2eError('Invalid name of a passkey');
  return {
    credentialId: toBase64(credentialId), name, prfInput: binary(input['prfInput'], 32),
    salt: binary(input['salt'], SALT_LENGTH), share: binary(input['share'], KEY_LENGTH),
  };
}

/** Checks everything a server or a file could have changed, and drops unknown fields. */
export function parseVault(value: unknown): OwnerVault {
  const input = fields(value);
  const [password, phrase, keys, passkeys] = [fields(input['password']), fields(input['phrase']), fields(input['keys']), input['passkeys']];
  if (!Array.isArray(passkeys) || passkeys.length > MAX_PASSKEYS) throw new E2eError('Invalid list of passkeys');
  const parsed = passkeys.map(parsePasskey);
  if (new Set(parsed.map((passkey) => passkey.credentialId)).size !== parsed.length) throw new E2eError('A passkey is listed twice');
  const sealed = fromBase64(keys['sealed']);
  const pairs = (sealed.length - TAG_LENGTH) / SEEDS_LENGTH;
  whole(pairs, { min: 1, max: MAX_KEY_PAIRS });
  const { id, previous, owners } = input;
  const isSplitId = (value: unknown): value is string => typeof value === 'string' && SPLIT_ID.test(value);
  if (id !== undefined && !(isSplitId(id) && Array.isArray(previous) && previous.length <= MAX_PREVIOUS && previous.every(isSplitId)
    && Array.isArray(owners) && owners.length === pairs && owners.every((owner) => typeof owner === 'string' && /^[0-9a-f]{64}$/.test(owner)))) throw new E2eError('Invalid id of the protected owner keys');
  return {
    number: whole(input['number'], { min: 1, max: Number.MAX_SAFE_INTEGER }),
    ...(id === undefined ? {} : { id, previous: previous as string[], owners: owners as string[] }),
    password: {
      salt: binary(password['salt'], SALT_LENGTH),
      memory: whole(password['memory'], ARGON2.memory),
      passes: whole(password['passes'], ARGON2.passes),
      lanes: whole(password['lanes'], ARGON2.lanes),
      share: binary(password['share'], KEY_LENGTH),
    },
    passkeys: parsed,
    phrase: { salt: binary(phrase['salt'], SALT_LENGTH), share: binary(phrase['share'], KEY_LENGTH) },
    keys: { salt: binary(keys['salt'], SALT_LENGTH), nonce: binary(keys['nonce'], NONCE_LENGTH), sealed: toBase64(sealed) },
  };
}

// ---- Shamir 2 of 3 over GF(256): each byte is a line, the master key lies at 0 ----

// Fixed here and never read from data: a server that knows the password could
// otherwise pass its share off as the second factor.
const POSITION = { master: 0, password: 1, passkey: 2, phrase: 3 } as const;

interface Point {
  readonly position: number;
  readonly value: Uint8Array;
}

/** Polynomial x^8+x^4+x^3+x+1. No tables and no branches, so the time does not depend on the values. */
function multiply(a: number, b: number): number {
  let product = 0;
  for (let bit = 0; bit < 8; bit++) {
    product ^= -((b >> bit) & 1) & a;
    a = (a << 1) ^ (-(a >> 7) & 0x11b);
  }
  return product;
}

/** a^254 */
function invert(a: number): number {
  let [power, result] = [a, 1];
  for (let i = 0; i < 7; i++) {
    power = multiply(power, power);
    result = multiply(result, power);
  }
  return result;
}

/** The value at `position` on the line through two points. */
function lineAt(position: number, p: Point, q: Point): Uint8Array {
  const scale = invert(p.position ^ q.position);
  const [fromP, fromQ] = [multiply(position ^ q.position, scale), multiply(position ^ p.position, scale)];
  return p.value.map((byte, i) => multiply(byte, fromP) ^ multiply(q.value[i] as number, fromQ));
}

// ---- Factors ----

type Factor = 'password' | 'passkey' | 'phrase';

/**
 * Wraps and unwraps a share, and overwrites the secret. Deliberately not
 * authenticated: every password gives a possible share, so that nobody can
 * test passwords with the database alone.
 */
function mask(factor: Factor, secret: Uint8Array, salt: string, share: Uint8Array): Uint8Array {
  const pad = deriveKey(secret, `vault-share/${factor}`, fromBase64(salt));
  const result = share.map((byte, i) => byte ^ (pad[i] as number));
  pad.fill(0);
  secret.fill(0);
  return result;
}

/** The same input on every keyboard and system gives the same bytes. */
function normalize(input: string): string {
  if (!input.isWellFormed()) throw new E2eError('Text is not valid Unicode');
  return input.normalize('NFKC');
}

interface Argon2Parameters {
  readonly memory: number;
  readonly passes: number;
  readonly lanes: number;
}

type NativeArgon2 = (
  algorithm: 'argon2id',
  parameters: { message: Uint8Array; nonce: Uint8Array; memory: number; passes: number; parallelism: number; tagLength: number },
  callback: (error: Error | null, key: Buffer) => void,
) => void;

async function stretchPassword(password: string, salt: string, { memory, passes, lanes }: Argon2Parameters): Promise<Uint8Array> {
  const message = Buffer.from(normalize(password), 'utf8');
  const nonce = fromBase64(salt);
  // Part of Node.js from version 24.7, with the same result about ten times faster
  const native = (crypto as { argon2?: NativeArgon2 }).argon2;
  try {
    if (native === undefined) return await argon2idAsync(message, nonce, { m: memory, t: passes, p: lanes, dkLen: KEY_LENGTH });
    return await promisify(native)('argon2id', { message, nonce, memory, passes, parallelism: lanes, tagLength: KEY_LENGTH });
  } finally {
    message.fill(0);
  }
}

const PHRASE_WORDS = 24;

export function newPhrase(): string {
  return generateMnemonic(wordlist, 256);
}

/** The 32 random bytes behind the words. Says where a typo is, but never repeats a word. */
function phraseSecret(phrase: string): Uint8Array {
  const words = normalize(phrase).toLowerCase().trim().split(/\s+/u);
  if (words.length !== PHRASE_WORDS) throw new E2eError(`The recovery phrase has ${PHRASE_WORDS} words`);
  const unknown = words.findIndex((word) => !wordlist.includes(word));
  if (unknown >= 0) throw new E2eError(`Word ${unknown + 1} of the recovery phrase is misspelled`);
  try {
    return mnemonicToEntropy(words.join(' '), wordlist);
  } catch {
    throw new E2eError('The recovery phrase contains a wrong word or a wrong order');
  }
}

const SUGGESTED_WORDS = 7; // 77 bits, on top of Argon2id

export function suggestPassword(): string {
  return Array.from({ length: SUGGESTED_WORDS }, () => wordlist[crypto.randomInt(wordlist.length)]).join('-');
}

const PASSWORD_LENGTH = 16;
const UNPREDICTABLE = 12;
const COMMON = 'abcdefghijklmnopqrstuvwxyz zyxwvutsrqponmlkjihgfedcba 01234567890 09876543210 qwertyuiop qwertzuiop asdfghjkl yxcvbnm zxcvbnm password passwort agentboard';

/** Whoever has the database and one more factor can test passwords, so length alone is not enough. */
export function checkPassword(password: string): void {
  const characters = Array.from(normalize(password).toLowerCase());
  if (characters.length < PASSWORD_LENGTH) throw new E2eError(`The password needs at least ${PASSWORD_LENGTH} characters`);
  // Characters that continue a usual sequence or repeat an earlier part do not count
  const unpredictable = characters.filter((_, i) => {
    const known = `${COMMON} ${characters.slice(0, i).join('')}`;
    return i < 2 || !known.includes(characters.slice(i - 2, i + 1).join(''));
  });
  if (unpredictable.length < UNPREDICTABLE) throw new E2eError('The password is too easy to guess: avoid repetitions and usual sequences');
}

// ---- Owner's keys ----

// Fixed order and lengths: every key pair takes 160 bytes
const SEEDS = [['x25519', 32], ['mlkem1024', 64], ['ed25519', 32], ['mldsa65', 32]] as const;
const SEEDS_LENGTH = SEEDS.reduce((sum, [, length]) => sum + length, 0);

function packKeys({ current, former }: OwnerKeys): Buffer {
  const seeds = [current, ...former].flatMap(({ secretKeys }) => SEEDS.map(([name, length]) => fromBase64(secretKeys[name], length)));
  const packed = Buffer.concat(seeds);
  for (const seed of seeds) seed.fill(0);
  return packed;
}

/** Computes the public keys from the seeds, so nobody can slip in other ones. */
function unpackKeys(packed: Buffer): OwnerKeys {
  const pairAt = (start: number): KeyPair => {
    let at = start;
    const seeds = SEEDS.map(([name, length]) => [name, toBase64(packed.subarray(at, at += length))]);
    return keyPairFromSecret(Object.fromEntries(seeds) as unknown as SecretKeys);
  };
  const former: KeyPair[] = [];
  for (let start = SEEDS_LENGTH; start < packed.length; start += SEEDS_LENGTH) former.push(pairAt(start));
  return { current: pairAt(0), former };
}

type VaultContext = Omit<OwnerVault, 'keys'> & { readonly keys: { readonly salt: string } };

/** Everything except the encrypted keys themselves, so that no part can come from another split. */
const ownersOf = ({ current, former }: OwnerKeys): string[] => [current, ...former].map(({ publicKeys }) => keyId(publicKeys));

function context({ keys, passkeys, ...rest }: VaultContext): Encodable {
  return { ...rest, passkeys: passkeys.map((passkey) => ({ ...passkey })), salt: keys.salt } as Encodable;
}

/**
 * How `a` relates to `b`. Numbers prove nothing: after a restore, two computers
 * can each have made a new split from the same one. That is a conflict.
 */
export function compareVaults(a: OwnerVault, b: OwnerVault): 'same' | 'newer' | 'older' | 'conflict' {
  if (JSON.stringify(parseVault(a)) === JSON.stringify(parseVault(b))) return 'same';
  if (b.id !== undefined && a.previous?.includes(b.id) === true) return 'newer';
  return a.id !== undefined && b.previous?.includes(a.id) === true ? 'older' : 'conflict';
}

/** What a split names that replaces all of these. */
export const splitsBefore = (...vaults: readonly OwnerVault[]): string[] =>
  [...new Set([...vaults.flatMap(({ id }) => id ?? []), ...vaults.flatMap(({ previous }) => previous ?? [])])].slice(0, MAX_PREVIOUS);

const KEYS_PURPOSE = 'vault-keys';

// ---- Create and open ----

const newSalt = (): string => toBase64(crypto.randomBytes(SALT_LENGTH));

/** Splits a new master key. `share` is the unwrapped password share, for the keychain of this computer. */
export async function createVault(
  number: number,
  factors: { password: string; phrase: string; passkeys: readonly { credentialId: string; name: string; prfInput: string; prf: string }[] },
  keys: OwnerKeys,
  previous: readonly string[] = [],
): Promise<{ vault: OwnerVault; share: string }> {
  checkPassword(factors.password);
  const entropy = phraseSecret(factors.phrase);
  const secrets: Uint8Array[] = [entropy];
  const secret = (bytes: Uint8Array): Uint8Array => {
    secrets.push(bytes);
    return bytes;
  };
  try {
    // Two random points fix the line: the master key and the password share
    const master = { position: POSITION.master, value: secret(newKey()) };
    const password = { position: POSITION.password, value: secret(newKey()) };
    const passkeyShare = secret(lineAt(POSITION.passkey, master, password));
    const phraseShare = secret(lineAt(POSITION.phrase, master, password));

    const parameters = { memory: ARGON2.memory.min, passes: ARGON2.passes.min, lanes: ARGON2.lanes.min };
    const [passwordSalt, phraseSalt, keysSalt] = [newSalt(), newSalt(), newSalt()];
    const passkeys = factors.passkeys.map(({ credentialId, name, prfInput, prf }) => {
      const salt = newSalt();
      return { credentialId, name, prfInput, salt, share: toBase64(mask('passkey', fromBase64(prf, KEY_LENGTH), salt, passkeyShare)) };
    });
    const stretched = await stretchPassword(factors.password, passwordSalt, parameters);
    const open: VaultContext = {
      number, id: crypto.randomBytes(16).toString('hex'), previous, owners: ownersOf(keys),
      password: { salt: passwordSalt, ...parameters, share: toBase64(mask('password', stretched, passwordSalt, password.value)) },
      passkeys,
      phrase: { salt: phraseSalt, share: toBase64(mask('phrase', entropy, phraseSalt, phraseShare)) },
      keys: { salt: keysSalt },
    };
    const nonce = crypto.randomBytes(NONCE_LENGTH);
    const key = secret(deriveKey(master.value, KEYS_PURPOSE, fromBase64(keysSalt)));
    const sealed = encrypt(key, nonce, secret(packKeys(keys)), KEYS_PURPOSE, context(open));
    // Never hand out what could not be opened again
    const vault = parseVault({ ...open, keys: { salt: keysSalt, nonce: toBase64(nonce), sealed: toBase64(sealed) } });
    return { vault, share: toBase64(password.value) };
  } finally {
    for (const bytes of secrets) bytes.fill(0);
  }
}

/** True if this password belongs to the unwrapped share, so that it is not a new one. */
export async function isPasswordOf({ password }: OwnerVault, share: string, candidate: string): Promise<boolean> {
  return toBase64(mask('password', await stretchPassword(candidate, password.salt, password), password.salt, fromBase64(password.share))) === share;
}

const cannotOpen = (): E2eError => new E2eError("The owner's keys cannot be opened with these two factors");

/** Wrong factors and a changed or mixed vault cannot be told apart. */
export async function openVault(vault: OwnerVault, factors: Factors): Promise<{ keys: OwnerKeys; share: string }> {
  const { keys, ...open } = parseVault(vault);
  const { password, passkeys, phrase } = open;
  const given = [factors.password ?? factors.share, factors.passkey, factors.phrase].filter((factor) => factor !== undefined);
  if (given.length !== 2 || (factors.password !== undefined && factors.share !== undefined)) throw new E2eError('Exactly two different factors are needed');

  const secrets: Uint8Array[] = [];
  const points: Point[] = [];
  const add = (factor: Factor, value: Uint8Array): void => {
    secrets.push(value);
    points.push({ position: POSITION[factor], value });
  };
  try {
    // The password comes last: it takes the longest, and a typo elsewhere should show at once
    if (factors.phrase !== undefined) add('phrase', mask('phrase', phraseSecret(factors.phrase), phrase.salt, fromBase64(phrase.share)));
    if (factors.passkey !== undefined) {
      const { credentialId, prf } = factors.passkey;
      const passkey = passkeys.find((candidate) => candidate.credentialId === credentialId);
      if (passkey === undefined) throw cannotOpen();
      add('passkey', mask('passkey', fromBase64(prf, KEY_LENGTH), passkey.salt, fromBase64(passkey.share)));
    }
    if (factors.share !== undefined) add('password', fromBase64(factors.share, KEY_LENGTH));
    if (factors.password !== undefined) {
      add('password', mask('password', await stretchPassword(factors.password, password.salt, password), password.salt, fromBase64(password.share)));
    }

    const [first, second] = points as [Point, Point];
    const master = lineAt(POSITION.master, first, second);
    const share = lineAt(POSITION.password, first, second);
    const key = deriveKey(master, KEYS_PURPOSE, fromBase64(keys.salt));
    secrets.push(master, share, key);
    let packed: Buffer;
    try {
      packed = decrypt(key, fromBase64(keys.nonce), fromBase64(keys.sealed), KEYS_PURPOSE, context({ ...open, keys }));
    } catch {
      throw cannotOpen();
    }
    secrets.push(packed);
    return { keys: unpackKeys(packed), share: toBase64(share) };
  } finally {
    for (const bytes of secrets) bytes.fill(0);
  }
}
