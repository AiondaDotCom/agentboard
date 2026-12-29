import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepFirstKey, readFirstKey } from '../../src/first-key.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { OwnerDoor, type DoorState, type NewPasskey } from '../src/owner.js';
import type { Identity } from '../src/store.js';
import { ADMIN_KEY, TestServer } from './server.js';

const PASSWORD = 'correct-Horse7battery staple';
let server: TestServer;
beforeEach(async () => { server = await new TestServer().start(); });
afterEach(() => server.stop());

const connect = (name = 'owner'): Promise<OwnerDoor> => OwnerDoor.connect(server.store(name), server.address, server.fingerprint, ADMIN_KEY, announce);
let announced: string[] = [];
const announce = (text: string): void => { announced.push(text); };
beforeEach(() => { announced = []; });
/** As the person does it: the code comes from the terminal. */
function change(door: OwnerDoor): NonNullable<DoorState['offer']> {
  door.requestChange('factors');
  return door.beginChange((/\d{3} \d{3}/.exec(announced.at(-1) ?? '') as RegExpExecArray)[0]);
}
const newPasskey = (): NewPasskey => ({ credentialId: randomBytes(32).toString('base64'), name: 'Laptop', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });
const offerOf = async (door: OwnerDoor): Promise<NonNullable<DoorState['offer']>> => {
  const { mode, offer } = await door.state();
  return mode === 'open' ? change(door) : offer as NonNullable<DoorState['offer']>;
};

interface Protected { door: OwnerDoor; identity: Identity; phrase: string; passkey: NewPasskey }
async function protect(door: OwnerDoor, passkey = newPasskey(), password = PASSWORD): Promise<Protected> {
  const { phrase } = await offerOf(door);
  return { door, phrase, passkey, identity: await door.protect({ password, phrase: `  ${phrase.toUpperCase()} `, passkeys: [passkey] }) };
}
const isIdentity = (result: Identity | { compare: string }): result is Identity => 'keys' in result;
const files = (name: string): string => {
  const { directory } = server.store(name);
  return fs.readdirSync(directory).filter((file) => file.endsWith('.json')).map((file) => fs.readFileSync(path.join(directory, file), 'utf8')).join('\n');
};

describe('protecting the keys', () => {
  it('leaves no secret key on this computer or the server', async () => {
    const { identity, phrase, passkey, door } = await protect(await connect());
    const { sheet } = await offerOf(door);
    expect(sheet).toMatchObject({ server: server.address, serverFingerprint: server.fingerprint });
    const secrets = [...Object.values(identity.keys.secretKeys), phrase, PASSWORD, passkey.prf, ADMIN_KEY];
    const stored = files('owner') + JSON.stringify(server.db.getSetting('e2e_owner_vault'));
    for (const secret of secrets) expect(stored).not.toContain(secret);
    // The share of this computer never leaves it
    const { share } = server.store('owner').read('vault.json') as { share: string };
    expect(JSON.stringify([server.db.getSetting('e2e_owner_vault'), door.recoveryFile()])).not.toContain(share);
    const project = await door.workspaceOf(identity).create('Secret', '', DEFAULT_COLUMNS);
    expect(project.state.members).not.toHaveLength(0);
  });

  it('needs the words that were shown', async () => {
    const door = await connect();
    const { phrase } = await offerOf(door);
    await expect(door.protect({ password: PASSWORD, phrase: phrase.replace(/\w+$/, 'zoo zoo'), passkeys: [] })).rejects.toThrow(/not the words shown/);
    await expect(door.protect({ password: 'short', phrase, passkeys: [] })).rejects.toThrow(/at least/);
    expect(server.service.e2e.getOwner()).toBeNull();
    expect((await door.state()).mode).toBe('setup');
  });

  it.each([['the owner', 'PUT /owner'], ['the protected keys', 'PUT /owner/vault']])('continues after an interruption before the server has %s', async (_name, step) => {
    const door = await connect();
    const { phrase } = await offerOf(door);
    server.tamper = (req, answer): unknown => (`${req.method} ${req.path.replace('/api/e2e', '')}` === step ? null : answer);
    await expect(door.protect({ password: PASSWORD, phrase, passkeys: [] })).rejects.toThrow();
    server.tamper = undefined;
    // As a new program: the keys are on this disk already, so they are used
    const again = await connect();
    expect((await again.state()).mode).toBe('locked');
    const identity = await again.unlock({ phrase });
    expect(isIdentity(identity) && identity.owner).toEqual(server.service.e2e.getOwner());
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 1 } });
  });

  it('happens only once', async () => {
    const { phrase } = await protect(await connect());
    const door = OwnerDoor.open(server.store('owner'), announce);
    await expect(door.protect({ password: PASSWORD, phrase, passkeys: [] })).rejects.toThrow(/from the beginning/);
    const locked = await door.state();
    expect(locked).toMatchObject({ mode: 'locked', hasShare: true, warning: null });
    expect(locked.offer).toBeUndefined();
    expect(() => door.recoveryFile()).toThrow(/locked/);
  });
});

describe('unlocking', () => {
  it('needs only the passkey, or the phrase, on this computer', async () => {
    const { identity, phrase, passkey } = await protect(await connect());
    for (const factors of [{ passkey }, { phrase }, { password: PASSWORD, phrase }, { password: PASSWORD, passkey }, { phrase, passkey }]) {
      const door = OwnerDoor.open(server.store('owner'), announce);
      expect(await door.unlock(factors)).toEqual(identity);
      expect((await door.state()).mode).toBe('open');
      door.lock();
      expect((await door.state()).mode).toBe('locked');
    }
    const door = OwnerDoor.open(server.store('owner'), announce);
    // The password is what the share here stands for, so it is no second factor
    for (const factors of [{}, { password: PASSWORD }, { passkey: { ...passkey, prf: newPasskey().prf } }]) await expect(door.unlock(factors)).rejects.toThrow();
    expect((await door.state()).mode).toBe('locked');
  });

  it('works without the server', async () => {
    const { identity, passkey } = await protect(await connect());
    const door = OwnerDoor.open(server.store('owner'), announce);
    server.tamper = (): null => null;
    expect((await door.state()).warning).toBe('The server cannot be reached. Check your connection and try again');
    expect(await door.unlock({ passkey })).toEqual(identity);
  });

  it('needs two factors and a look at the fingerprint on a new computer', async () => {
    const { identity, phrase, passkey } = await protect(await connect());
    for (const [name, factors] of Object.entries({ one: { password: PASSWORD, phrase }, two: { password: PASSWORD, passkey }, three: { phrase, passkey } })) {
      const door = await connect(name);
      expect(await door.state()).toMatchObject({ mode: 'locked', hasShare: false, passkeys: [{ credentialId: passkey.credentialId }] });
      await expect(door.unlock({ phrase })).rejects.toThrow(/two/);
      expect(await door.unlock(factors)).toEqual({ compare: (await offerOf(await unlocked())).sheet.ownerFingerprint });
      // Nothing is kept before the person has compared
      expect(files(name)).toBe('');
      const confirmed = await door.confirm();
      expect({ ...confirmed, credential: '', computer: null }).toEqual({ ...identity, credential: '', computer: null });
      // Each computer has a key pair of its own
      expect(confirmed.computer?.id).not.toBe(identity.computer?.id);
      await expect(door.confirm()).rejects.toThrow(/nothing to confirm/);
      expect(isIdentity(await OwnerDoor.open(server.store(name), announce).unlock({ passkey }))).toBe(true);
    }
    async function unlocked(): Promise<OwnerDoor> { const door = OwnerDoor.open(server.store('owner'), announce); await door.unlock({ passkey }); return door; }
  });

  it('forgets a fingerprint that was not confirmed', async () => {
    const { phrase } = await protect(await connect());
    const door = await connect('new');
    await door.unlock({ password: PASSWORD, phrase });
    door.lock();
    await expect(door.confirm()).rejects.toThrow(/nothing to confirm/);
  });
});

describe('new factors', () => {
  it('replace all old ones, on every computer', async () => {
    const first = await protect(await connect());
    const other = await connect('other');
    await other.unlock({ password: PASSWORD, phrase: first.phrase });
    await other.confirm();
    const second = await protect(first.door, newPasskey(), `${PASSWORD} new`);
    expect(second.identity.owner).toEqual(first.identity.owner);
    expect(second.phrase).not.toBe(first.phrase);
    // The share of the other computer is outdated now
    const door = OwnerDoor.open(server.store('other'), announce);
    expect(await door.state()).toMatchObject({ mode: 'locked', hasShare: false, warning: expect.stringContaining('another computer') as unknown });
    for (const factors of [{ passkey: first.passkey, phrase: first.phrase }, { passkey: second.passkey }]) await expect(door.unlock(factors)).rejects.toThrow();
    expect(await door.unlock({ password: `${PASSWORD} new`, passkey: second.passkey })).toMatchObject({ owner: first.identity.owner });
    expect(await OwnerDoor.open(server.store('other'), announce).unlock({ passkey: second.passkey })).toMatchObject({ owner: first.identity.owner });
  });

  it('are kept by one of two computers only', async () => {
    const { door, phrase } = await protect(await connect());
    const other = await connect('other');
    await other.unlock({ password: PASSWORD, phrase });
    await other.confirm();
    const results = await Promise.allSettled([protect(door), protect(other)]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const loser = results[0].status === 'fulfilled' ? other : door;
    // It does not know the new factors, so it must not replace them
    await expect(protect(loser)).rejects.toThrow(/changed since this computer was unlocked/);
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 2 } });
  });
});

describe('an open board alone', () => {
  it('cannot choose new factors without the code from the terminal', async () => {
    const { door, phrase } = await protect(await connect());
    const before = server.db.getSetting('e2e_owner_vault');
    expect((await door.state()).offer).toBeUndefined();
    await expect(door.protect({ password: PASSWORD, phrase, passkeys: [] })).rejects.toThrow(/from the beginning/);
    expect(() => door.beginChange('')).toThrow(/not the code/);
    door.requestChange('factors');
    // Whoever is in the browser only sees that a code is needed
    expect(JSON.stringify(await door.state())).not.toContain('phrase":');
    const right = (/\d{3} \d{3}/.exec(announced.at(-1) ?? '') as RegExpExecArray)[0];
    const wrong = right.startsWith('1') ? '200000' : '100000';
    for (let n = 0; n < 2; n++) expect(() => door.beginChange(wrong)).toThrow(/not the code/);
    // Three wrong ones altogether: the right one is too late, and asking again does not help
    expect(() => door.beginChange(right)).toThrow(/not the code/);
    expect(() => { door.requestChange('factors'); }).toThrow(/Too many/);
    expect(server.db.getSetting('e2e_owner_vault')).toBe(before);
    door.lock();
    expect(() => { door.requestChange('factors'); }).toThrow(/locked/);
    await door.unlock({ phrase });
    expect(change(door).phrase).not.toBe(phrase);
  });

  it('uses a code and its words only once', async () => {
    const { door } = await protect(await connect());
    const { phrase } = change(door);
    const code = (/\d{3} \d{3}/.exec(announced.at(-1) ?? '') as RegExpExecArray)[0];
    expect(() => door.beginChange(code)).toThrow(/not the code/);
    await door.protect({ password: PASSWORD, phrase, passkeys: [] });
    await expect(door.protect({ password: PASSWORD, phrase, passkeys: [] })).rejects.toThrow(/from the beginning/);
  });
});

describe('locking', () => {
  it('stays, even if something was still under way', async () => {
    const { door, phrase, passkey } = await protect(await connect());
    const offer = change(door);
    const changing = door.protect({ password: PASSWORD, phrase: offer.phrase, passkeys: [passkey] });
    door.lock();
    await expect(changing).rejects.toThrow(/already apply/);
    expect((await door.state()).mode).toBe('locked');
    // The change itself had arrived, so the new words count
    await expect(door.unlock({ phrase })).rejects.toThrow();
    const opening = door.unlock({ phrase: offer.phrase });
    door.lock();
    await expect(opening).rejects.toThrow(/locked in the meantime/);
    expect(() => door.recoveryFile()).toThrow(/locked/);
    const other = await connect('new');
    const comparing = other.unlock({ password: PASSWORD, phrase: offer.phrase });
    other.lock();
    await expect(comparing).rejects.toThrow(/locked in the meantime/);
    await expect(other.confirm()).rejects.toThrow(/nothing to confirm/);
  });

  it('leaves no secret key in memory, also after the first setup', async () => {
    const { door, identity } = await protect(await connect());
    door.lock();
    expect(JSON.stringify(door, (name, value: unknown) => (name === 'store' ? undefined : value))).not.toContain(identity.keys.secretKeys.mldsa65);
  });
});

describe('a setup that never got to the server', () => {
  it('does not stand in the way of the one that did', async () => {
    const slow = await connect('slow');
    const { phrase: lost } = await offerOf(slow);
    const { e2e } = server.service;
    const setOwner = e2e.setOwner.bind(e2e);
    e2e.setOwner = (): never => { throw new Error('unreachable'); };
    await expect(slow.protect({ password: PASSWORD, phrase: lost, passkeys: [] })).rejects.toThrow();
    e2e.setOwner = setOwner;
    const { identity, phrase } = await protect(await connect());
    const again = await connect('slow');
    expect(await again.state()).toMatchObject({ mode: 'locked', hasShare: false });
    expect(await again.unlock({ password: PASSWORD, phrase })).toHaveProperty('compare');
    expect((await again.confirm()).owner).toEqual(identity.owner);
    // Put aside, not thrown away
    expect(fs.readdirSync(server.store('slow').directory).filter((name) => name.startsWith('vault-unfinished-'))).toHaveLength(1);
    expect(await OwnerDoor.open(server.store('slow'), announce).unlock({ phrase })).toHaveProperty('keys');
  });
});

describe('a server that cannot be trusted', () => {
  it('cannot bring back older protected keys', async () => {
    const first = await protect(await connect());
    const old = server.db.getSetting('e2e_owner_vault') as string;
    const second = await protect(first.door);
    server.db.setSetting('e2e_owner_vault', old);
    const door = OwnerDoor.open(server.store('owner'), announce);
    await expect(door.unlock({ passkey: first.passkey })).rejects.toThrow();
    await door.unlock({ passkey: second.passkey });
    // As after a restored backup: the current ones are on the server again
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 2 } });
  });

  it('cannot use up the numbers for changes', async () => {
    const { door } = await protect(await connect());
    const real = server.db.getSetting('e2e_owner_vault') as string;
    const { vault, signature } = JSON.parse(real) as { vault: object; signature: unknown };
    server.db.setSetting('e2e_owner_vault', JSON.stringify({ vault: { ...vault, number: Number.MAX_SAFE_INTEGER - 1 }, signature }));
    await expect(protect(door)).rejects.toThrow(/not from the owner/);
    server.db.setSetting('e2e_owner_vault', real);
    await protect(door);
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 2 } });
  });

  it('cannot offer keys of its own', async () => {
    const { passkey, identity } = await protect(await connect());
    const forger = await new TestServer().start();
    try {
      const { door } = await protect(await OwnerDoor.connect(forger.store('x'), forger.address, forger.fingerprint, ADMIN_KEY, announce));
      const { door: later } = await protect(door);
      server.db.setSetting('e2e_owner_vault', JSON.stringify(later.recoveryFile()));
      const own = OwnerDoor.open(server.store('owner'), announce);
      expect(await own.state()).toMatchObject({ hasShare: true, warning: expect.stringContaining('not from the owner') as unknown });
      expect(await own.unlock({ passkey })).toEqual(identity);
      await expect(own.unlock({ passkey }, later.recoveryFile())).rejects.toThrow(/not from the owner/);
    } finally {
      await forger.stop();
    }
  });

  it('cannot name another owner', async () => {
    const { phrase, door } = await protect(await connect());
    const file = door.recoveryFile();
    server.db.setSetting('e2e_owner_keys', JSON.stringify(server.foreignKeys().publicKeys));
    await expect(OwnerDoor.open(server.store('owner'), announce).unlock({ phrase })).rejects.toThrow(/another owner/);
    const other = await connect('new');
    await other.unlock({ password: PASSWORD, phrase }, file);
    await expect(other.confirm()).rejects.toThrow(/another owner/);
  });
});

describe('the recovery file', () => {
  it('opens on an empty computer although the server has lost everything', async () => {
    const { door, phrase, identity } = await protect(await connect());
    const file = JSON.parse(JSON.stringify(door.recoveryFile())) as unknown;
    server.db.deleteSetting('e2e_owner_vault');
    const other = await connect('new');
    expect(await other.state()).toMatchObject({ mode: 'locked', warning: expect.stringContaining('recovery file') as unknown });
    await expect(other.unlock({ password: PASSWORD, phrase })).rejects.toThrow(/nothing to unlock/);
    await other.unlock({ password: PASSWORD, phrase }, file);
    expect((await other.confirm()).owner).toEqual(identity.owner);
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 1 } });
  });

  it('is refused if it is older or broken', async () => {
    const { door } = await protect(await connect());
    const old = door.recoveryFile();
    const { phrase } = await protect(door);
    await expect(OwnerDoor.open(server.store('owner'), announce).unlock({ phrase }, old)).rejects.toThrow(/older/);
    for (const broken of [null, {}, { ...old, signature: undefined }]) await expect(OwnerDoor.open(server.store('owner'), announce).unlock({ phrase }, broken)).rejects.toThrow();
    // Nobody is known on a new computer, so the signature is checked with the opened keys
    const { vault } = door.recoveryFile();
    await expect((await connect('new')).unlock({ password: PASSWORD, phrase }, { vault, signature: old.signature })).rejects.toThrow(/not signed/);
  });
});

describe('the first admin key', () => {
  it('is shown during a setup on the computer of the server, and removed once that is finished', async () => {
    expect(await (await connect('typed')).state()).not.toHaveProperty('firstAdminKey');
    const setup = path.join(server.store('first').directory, 'setup');
    vi.stubEnv('AGENTBOARD_SETUP_DIR', setup);
    try {
      const id = server.fingerprint.replaceAll(' ', '').toLowerCase();
      keepFirstKey(id, ADMIN_KEY);
      const door = await OwnerDoor.connect(server.store('first'), server.address, server.fingerprint, readFirstKey(id) as string, announce, true);
      expect(await door.state()).toMatchObject({ mode: 'setup', firstAdminKey: ADMIN_KEY });
      // Whoever stops here can start again
      expect(readFirstKey(id)).toBe(ADMIN_KEY);
      await protect(door);
      expect(readFirstKey(id)).toBeUndefined();
      expect(await door.state()).not.toHaveProperty('firstAdminKey');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('signing in', () => {
  it('can be renewed without unlocking, but only for the same server', async () => {
    const { passkey, identity } = await protect(await connect());
    const door = await connect();
    const renewed = await door.unlock({ passkey });
    expect(isIdentity(renewed) && renewed.credential).not.toBe(identity.credential);
    const other = await new TestServer().start();
    try {
      await expect(OwnerDoor.connect(server.store('owner'), other.address, other.fingerprint, ADMIN_KEY, announce)).rejects.toThrow(/already set up for/);
    } finally {
      await other.stop();
    }
  });

  it('keeps owner and agents in separate directories', async () => {
    const owner = await server.owner();
    const project = await owner.create('Secret', '', DEFAULT_COLUMNS);
    await server.agent(owner, 'Hermes', [project.id]);
    await expect(connect('Hermes')).rejects.toThrow(/set up for an agent/);
    expect(() => OwnerDoor.open(server.store('Hermes'), announce)).toThrow(/for the owner/);
    expect(() => OwnerDoor.open(server.store('empty'), announce)).toThrow(/not set up yet/);
  });

  it('asks for a new sign-in if the server has forgotten the owner', async () => {
    const { passkey, identity } = await protect(await connect());
    server.db.deleteSetting('e2e_owner_keys');
    await expect(OwnerDoor.open(server.store('owner'), announce).unlock({ passkey })).rejects.toThrow(/Run "init" again/);
    await (await connect()).unlock({ passkey });
    expect(server.service.e2e.getOwner()).toEqual(identity.owner);
  });
});
