import crypto from 'node:crypto';
import fs from 'node:fs';
import { argon2id } from '@noble/hashes/argon2.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { deriveKey, encrypt } from '../../../src/e2e/cipher.js';
import { E2eError, fromBase64, toBase64, type Encodable } from '../../../src/e2e/encoding.js';
import { generateKeyPair, keyId, type SecretKeys } from '../../../src/e2e/keys.js';
import { checkPassword, compareVaults, createVault, isPasswordOf, newPhrase, openVault, parseVault, splitsBefore, suggestPassword, type Factors, type OwnerKeys, type OwnerVault } from '../../../src/e2e/vault.js';

// Argon2id in plain JavaScript takes seconds on a busy machine
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type NativeArgon2 = (
  algorithm: string,
  parameters: { message: Uint8Array; nonce: Uint8Array; memory: number; passes: number; parallelism: number; tagLength: number },
  callback: (error: Error | null, key: Buffer) => void,
) => void;
const node = crypto as { argon2?: NativeArgon2 | undefined };
const native = node.argon2;
afterEach(() => { node.argon2 = native; });

const random = (length = 32): string => toBase64(crypto.randomBytes(length));
const newPasskey = (name: string): { credentialId: string; name: string; prfInput: string; prf: string } => ({ credentialId: random(20), name, prfInput: random(), prf: random() });
const CANNOT_OPEN = "The owner's keys cannot be opened with these two factors";

const password = 'Fünf blaue Köche ﬁnden ½ Mond';
const phrase = newPhrase();
const [laptop, phone] = [newPasskey('Laptop'), newPasskey('Telefon 📱')];
const keys: OwnerKeys = { current: generateKeyPair(), former: [generateKeyPair(), generateKeyPair()] };
const factors = { password, phrase, passkeys: [laptop, phone] };
let first: { vault: OwnerVault; share: string };
let second: { vault: OwnerVault; share: string };

beforeAll(async () => {
  first = await createVault(1, factors, keys);
  second = await createVault(2, factors, keys);
});

/** A second writer of the documented format, with Shamir by logarithms. */
function writeByHand(memory: number, passes: number, lanes: number): { vault: OwnerVault; share: string } {
  const [exp, log] = [[] as number[], [] as number[]];
  for (let i = 0, x = 1; i < 255; i++) {
    [exp[i], log[x]] = [x, i];
    x ^= x << 1;
    if (x > 255) x ^= 0x11b;
  }
  const times = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : exp[((log[a] as number) + (log[b] as number)) % 255] as number);
  const [master, slope] = [crypto.randomBytes(32), crypto.randomBytes(32)];
  const share = (position: number): Buffer => Buffer.from(master.map((byte, i) => byte ^ times(slope[i] as number, position)));
  const wrap = (factor: string, secret: Uint8Array, salt: string, value: Buffer): string => {
    const pad = deriveKey(secret, `vault-share/${factor}`, fromBase64(salt));
    return toBase64(value.map((byte, i) => byte ^ (pad[i] as number)));
  };
  const [passwordSalt, passkeySalt, phraseSalt, salt] = [random(), random(), random(), random()];
  const stretched = argon2id(Buffer.from(password.normalize('NFKC')), fromBase64(passwordSalt), { m: memory, t: passes, p: lanes, dkLen: 32 });
  const { prf, ...passkey } = laptop;
  const open = {
    number: 7,
    password: { salt: passwordSalt, memory, passes, lanes, share: wrap('password', stretched, passwordSalt, share(1)) },
    passkeys: [{ ...passkey, salt: passkeySalt, share: wrap('passkey', fromBase64(prf), passkeySalt, share(2)) }],
    phrase: { salt: phraseSalt, share: wrap('phrase', Buffer.alloc(32, 0x7f), phraseSalt, share(3)) },
  };
  const nonce = crypto.randomBytes(12);
  const seeds = (['x25519', 'mlkem1024', 'ed25519', 'mldsa65'] as const).map((name) => fromBase64(keys.current.secretKeys[name]));
  const sealed = encrypt(deriveKey(master, 'vault-keys', fromBase64(salt)), nonce, Buffer.concat(seeds), 'vault-keys', { ...open, salt } as Encodable);
  return { vault: { ...open, keys: { salt, nonce: toBase64(nonce), sealed: toBase64(sealed) } }, share: toBase64(share(1)) };
}
// Published BIP39 vector for 32 bytes 7f
const KNOWN_PHRASE = `${'legal winner thank year wave sausage worth useful '.repeat(3).trim().split(' ').slice(0, 23).join(' ')} title`;

describe('opening', () => {
  it('works with any two factors and gives back all keys and the password share', async () => {
    const pairs: Factors[] = [
      { password, phrase }, { password, passkey: laptop }, { passkey: phone, phrase }, { passkey: laptop, phrase },
      { share: first.share, passkey: phone }, { share: first.share, phrase },
    ];
    for (const pair of pairs) expect(await openVault(first.vault, pair)).toEqual({ keys, share: first.share });
  });

  it('works without a passkey and without former keys', async () => {
    const only = { current: keys.current, former: [] };
    const { vault, share } = await createVault(1, { ...factors, passkeys: [] }, only);
    expect(vault.passkeys).toEqual([]);
    expect(await openVault(vault, { share, phrase })).toEqual({ keys: only, share });
    await expect(openVault(vault, { share, passkey: laptop })).rejects.toThrow(CANNOT_OPEN);
  });

  it('accepts another spelling of password and phrase', async () => {
    const typed = `  ${phrase.toUpperCase().replaceAll(' ', ' \n\u3000')} `;
    expect((await openVault(first.vault, { password: password.normalize('NFKD'), phrase: typed })).keys).toEqual(keys);
  });

  it('recognises the current password, so that a change can refuse it', async () => {
    const opened = await openVault(first.vault, { password, phrase });
    expect(await isPasswordOf(first.vault, first.share, password)).toBe(true);
    expect(await isPasswordOf(first.vault, first.share, `${password}!`)).toBe(false);
    expect(opened.share).toBe(first.share);
  });

  it('needs exactly two different factors', async () => {
    const wrong: Factors[] = [{}, { password }, { phrase }, { passkey: laptop }, { password, share: first.share }, { password, share: first.share, phrase }, { password, phrase, passkey: laptop }];
    for (const given of wrong) await expect(openVault(first.vault, given)).rejects.toThrow('Exactly two different factors');
  });

  it('gives the same error for each wrong factor and says nothing about it', async () => {
    const wrong: Factors[] = [
      { password: 'quite another password', phrase }, { password: '', phrase }, { password, phrase: newPhrase() }, { share: second.share, phrase }, { share: first.share, passkey: { ...laptop, prf: phone.prf } },
      { share: first.share, passkey: newPasskey('new') }, { passkey: laptop, phrase: newPhrase() },
    ];
    for (const given of wrong) {
      const error = await openVault(first.vault, given).catch((reason: unknown) => reason) as Error;
      expect(error).toBeInstanceOf(E2eError);
      expect(error.message).toBe(CANNOT_OPEN);
      expect(error.cause).toBeUndefined();
    }
  });

  it('refuses secrets of a wrong form', async () => {
    await expect(openVault(first.vault, { share: random(31), phrase })).rejects.toThrow('Unexpected length');
    await expect(openVault(first.vault, { passkey: { ...laptop, prf: '' }, phrase })).rejects.toThrow('Unexpected length');
    await expect(openVault(first.vault, { password: 'a\ud800', phrase })).rejects.toThrow('Unicode');
  });
});

describe('a split', () => {
  it('uses new random values for everything', () => {
    const values = [first.vault, second.vault].flatMap((vault) => [
      vault.password.salt, vault.password.share, vault.phrase.salt, vault.phrase.share, vault.keys.salt, vault.keys.nonce, vault.keys.sealed,
      ...vault.passkeys.flatMap((passkey) => [passkey.salt, passkey.share]),
    ]);
    expect(new Set([...values, first.share, second.share]).size).toBe(24);
  });

  it('has no room for a check value on the password share', () => {
    expect(Object.keys(first.vault.password).sort()).toEqual(['lanes', 'memory', 'passes', 'salt', 'share']);
    expect(fromBase64(first.vault.password.share)).toHaveLength(32);
  });

  it('cannot be changed or mixed with another one', async () => {
    const [a, b] = [first.vault, second.vault];
    const [one, two] = a.passkeys as [OwnerVault['passkeys'][number], OwnerVault['passkeys'][number]];
    const changed: OwnerVault[] = [
      { ...a, number: 2 }, { ...a, password: b.password }, { ...a, passkeys: b.passkeys }, { ...a, phrase: b.phrase }, { ...a, keys: b.keys },
      { ...a, password: { ...a.password, memory: 65537 } }, { ...a, password: { ...a.password, passes: 4 } }, { ...a, password: { ...a.password, lanes: 2 } },
      { ...a, password: { ...a.password, salt: b.password.salt } }, { ...a, password: { ...a.password, share: b.password.share } },
      { ...a, passkeys: [one] }, { ...a, passkeys: [two, one] }, { ...a, passkeys: [one, { ...two, name: 'Laptop' }] },
      { ...a, passkeys: [one, { ...two, prfInput: one.prfInput }] }, { ...a, passkeys: [one, { ...two, salt: one.salt }] }, { ...a, passkeys: [one, { ...two, share: one.share }] },
      { ...a, passkeys: [one, { ...two, credentialId: random(20) }] },
      { ...a, keys: { ...a.keys, salt: b.keys.salt } }, { ...a, keys: { ...a.keys, nonce: b.keys.nonce } }, { ...a, keys: { ...a.keys, sealed: b.keys.sealed } },
    ];
    for (const vault of changed) await expect(openVault(vault, { passkey: laptop, phrase })).rejects.toThrow(CANNOT_OPEN);
  });

  it('is refused if it could not be opened again', async () => {
    const create = (change: Partial<typeof factors>, number = 1, owner = keys): Promise<unknown> => createVault(number, { ...factors, ...change }, owner);
    await expect(create({ password: 'short' })).rejects.toThrow('at least 16');
    await expect(create({ phrase: 'word' })).rejects.toThrow('24 words');
    await expect(create({ passkeys: [{ ...laptop, prf: random(31) }] })).rejects.toThrow('Unexpected length');
    await expect(create({ passkeys: [laptop, laptop] })).rejects.toThrow('listed twice');
    await expect(create({}, 0)).rejects.toThrow('out of range');
  });
});

describe('Argon2id', () => {
  it('gives the same result in Node.js and in JavaScript', async () => {
    node.argon2 = undefined;
    expect((await openVault(first.vault, { password, passkey: laptop })).keys).toEqual(keys);
    // On older versions a stand-in takes the place of the function of Node.js
    const used = vi.fn<NativeArgon2>(native ?? ((_, { message, nonce, memory, passes, parallelism, tagLength }, callback): void => {
      callback(null, Buffer.from(argon2id(message, nonce, { m: memory, t: passes, p: parallelism, dkLen: tagLength })));
    }));
    node.argon2 = used;
    expect((await openVault(first.vault, { password, passkey: laptop })).keys).toEqual(keys);
    expect(used).toHaveBeenCalledTimes(1);
  });

  it('uses the parameters of the vault, which another program may have written', async () => {
    const { vault, share } = writeByHand(65544, 4, 2);
    expect(await openVault(vault, { password, phrase: KNOWN_PHRASE })).toEqual({ keys: { current: keys.current, former: [] }, share });
    expect((await openVault(vault, { passkey: laptop, phrase: KNOWN_PHRASE })).share).toBe(share);
  });
});

describe('structure', () => {
  it('is kept, and unknown fields are dropped', async () => {
    const { password: secured, passkeys, ...rest } = first.vault;
    const extended = { ...rest, extra: 1, password: { ...secured, position: 2 }, passkeys: passkeys.map((passkey) => ({ ...passkey, position: 1 })) };
    expect(parseVault(extended)).toEqual(first.vault);
    expect((await openVault(extended, { share: first.share, passkey: laptop })).keys).toEqual(keys);
  });

  it('is refused if anything is missing, too weak or too large', async () => {
    const vault = first.vault;
    const passkey = vault.passkeys[0] as OwnerVault['passkeys'][number];
    const many = (count: number): unknown => Array.from({ length: count }, () => ({ ...passkey, credentialId: random(16) }));
    const changes: Record<string, unknown>[] = [
      ...['0', 0, 1.5, 2 ** 53, undefined].map((number) => ({ number })),
      ...[undefined, null, 'x', {}].flatMap((part) => [{ password: part }, { phrase: part }, { keys: part }, { passkeys: part }, { passkeys: [part] }]),
      ...[65535, 262145, '65536', NaN].map((memory) => ({ password: { ...vault.password, memory } })),
      ...[2, 11].map((passes) => ({ password: { ...vault.password, passes } })),
      ...[0, 5].map((lanes) => ({ password: { ...vault.password, lanes } })),
      ...['salt', 'share'].flatMap((name) => [31, 33].flatMap((length) => [
        { password: { ...vault.password, [name]: random(length) } }, { phrase: { ...vault.phrase, [name]: random(length) } }, { passkeys: [{ ...passkey, [name]: random(length) }] },
      ])),
      ...[15, 1024].map((length) => ({ passkeys: [{ ...passkey, credentialId: random(length) }] })),
      ...[undefined, '', 'x'.repeat(101), 'a\nb', 'a\u202eb', '\ud800'].map((name) => ({ passkeys: [{ ...passkey, name }] })),
      { passkeys: [{ ...passkey, prfInput: random(31) }] }, { passkeys: [passkey, passkey] }, { passkeys: many(21) },
      { keys: { ...vault.keys, salt: random(31) } }, { keys: { ...vault.keys, nonce: random(16) } },
      ...[0, 16, 175, 177, 16 + 101 * 160].map((length) => ({ keys: { ...vault.keys, sealed: random(length) } })),
    ];
    for (const change of changes) expect(() => parseVault({ ...vault, ...change }), JSON.stringify(change).slice(0, 80)).toThrow(E2eError);
    for (const value of [null, undefined, 'vault', []]) expect(() => parseVault(value)).toThrow(E2eError);
    expect(parseVault({ ...vault, passkeys: many(20) }).passkeys).toHaveLength(20);
    await expect(openVault({ ...vault, password: { ...vault.password, memory: 1024 } }, { password, phrase })).rejects.toThrow('out of range');
  });
});

describe('phrase', () => {
  it('has 24 random words', () => {
    expect(phrase.split(' ')).toHaveLength(24);
    expect(newPhrase()).not.toBe(phrase);
  });

  it('with a typo is recognized before the password is derived', async () => {
    const used = vi.fn<NativeArgon2>();
    node.argon2 = used;
    const words = phrase.split(' ');
    const cases = [
      [words.slice(1).join(' '), 'The recovery phrase has 24 words'],
      ['', 'The recovery phrase has 24 words'],
      [[...words.slice(0, 4), 'secrett', ...words.slice(5)].join(' '), 'Word 5 of the recovery phrase is misspelled'],
      [KNOWN_PHRASE.replace('title', 'useful'), 'The recovery phrase contains a wrong word or a wrong order'],
    ] as const;
    for (const [typed, message] of cases) {
      await expect(openVault(first.vault, { password, phrase: typed })).rejects.toThrow(new E2eError(message));
      await expect(createVault(1, { ...factors, phrase: typed }, keys)).rejects.toThrow(new E2eError(message));
    }
    expect(used).not.toHaveBeenCalled();
  });
});

describe('password', () => {
  it('is refused if it is easy to guess', () => {
    for (const weak of ['', 'Tr0ub4dor&3', 'x'.repeat(15), '🔐'.repeat(15)]) expect(() => { checkPassword(weak); }).toThrow('at least 16');
    const guessable = ['a'.repeat(40), '1234567890123456', 'abcdefghijklmnopqrst', 'QwertyuiopAsdfghjkl', 'PasswordPassword1234', 'Agentboard-Password-1', '0110100110010110', 'Summer24Summer24Summer24'];
    for (const weak of guessable) expect(() => { checkPassword(weak); }, weak).toThrow('too easy to guess');
    expect(() => { checkPassword(`${'x'.repeat(20)}\udc00`); }).toThrow('Unicode');
  });

  it('is suggested in a readable and strong form', () => {
    const suggestions = Array.from({ length: 50 }, suggestPassword);
    expect(new Set(suggestions).size).toBe(50);
    for (const suggestion of suggestions) {
      expect(suggestion).toMatch(/^([a-z]{3,8}-){6}[a-z]{3,8}$/);
      checkPassword(suggestion);
    }
    checkPassword(password);
  });
});

describe('fixed vector of format 1', () => {
  const vectors = JSON.parse(fs.readFileSync(new URL('../../fixtures/e2e-vectors.json', import.meta.url), 'utf8')) as {
    vault: { vault: OwnerVault; share: string; factors: { password: string; phrase: string; passkeys: { credentialId: string; prf: string }[] }; secretKeys: SecretKeys[]; keyIds: string[] };
  };
  type Vector = typeof vectors.vault;

  it.each([['vault', vectors.vault], ['vaultAfterRestore', (vectors as unknown as { vaultAfterRestore: Vector }).vaultAfterRestore]])('stays readable: %s', async (_, vector) => {
    const { password: typed, phrase: words, passkeys } = vector.factors;
    const passkey = passkeys[1] as { credentialId: string; prf: string };
    for (const given of [{ password: typed, phrase: words }, { passkey, phrase: words }, { share: vector.share, passkey }]) {
      const opened = await openVault(vector.vault, given);
      const pairs = [opened.keys.current, ...opened.keys.former];
      expect(opened.share).toBe(vector.share);
      expect(pairs.map((pair) => pair.secretKeys)).toEqual(vector.secretKeys);
      expect(pairs.map((pair) => keyId(pair.publicKeys))).toEqual(vector.keyIds);
    }
  });
});

describe('the origin of a split', () => {
  it('Backup mit Aufteilung 1: only descent decides which one is newer, never the number', () => {
    const [id, next, other] = ['1', '2', '3'].map((digit) => digit.repeat(32)) as [string, string, string];
    const split = (number: number, own: string, previous: string[]): OwnerVault => ({ ...first.vault, number, id: own, previous });
    const [start, here, there] = [split(1, id, []), split(3, next, [id]), split(2, other, [id])];
    expect(compareVaults(start, start)).toBe('same');
    expect(compareVaults(here, start)).toBe('newer');
    expect(compareVaults(start, there)).toBe('older');
    expect(compareVaults(here, there)).toBe('conflict');
    expect(compareVaults(there, here)).toBe('conflict');
    const unknown = { ...start, id: undefined, previous: undefined } as unknown as OwnerVault;
    expect(compareVaults(unknown, here)).toBe('conflict');
    expect(compareVaults(here, unknown)).toBe('conflict');
    expect(splitsBefore(here, there, unknown)).toEqual([next, other, id]);
  });

  it('names the owner keys inside, and nobody can change that', async () => {
    expect(first.vault.owners).toEqual([keys.current, ...keys.former].map(({ publicKeys }) => keyId(publicKeys)));
    for (const wrong of [{ id: 'x' }, { previous: 'x' }, { previous: ['x'] }, { owners: [] }, { owners: ['x', 'y', 'z'] }]) expect(() => parseVault({ ...first.vault, ...wrong })).toThrow(/Invalid id/);
    const swapped = { ...first.vault, owners: [...first.vault.owners as string[]].reverse() };
    await expect(openVault(swapped, { share: first.share, phrase })).rejects.toThrow(CANNOT_OPEN);
  });
});
