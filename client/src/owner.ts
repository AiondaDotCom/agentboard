import { randomBytes, randomInt } from 'node:crypto';
import type { Encodable } from '../../src/e2e/encoding.js';
import { E2eError } from '../../src/e2e/encoding.js';
import { fingerprint, generateKeyPair, isSigned, keyId, parsePublicKeys, sign, type KeyPair, type PublicKeys, type Signature } from '../../src/e2e/keys.js';
import { formerOwners, signOwnerChange, signOwnerLine } from '../../src/e2e/owner-change.js';
import { compareVaults, createVault, isPasswordOf, newPhrase, openVault, parseVault, splitsBefore, suggestPassword, type Factors, type OwnerKeys, type OwnerVault } from '../../src/e2e/vault.js';
import { Api, ServerError } from './api.js';
import { computerOf, forgetComputer } from './computer.js';
import { parseFingerprint, reasonOf } from './connection.js';
import { removeFirstKey } from '../../src/first-key.js';
import { ownerStatus } from './owner-projects.js';
import { Workspace } from './project.js';
import type { Identity, Store } from './store.js';

/** What this computer knows about the owner. The secret keys are never among it. */
interface OwnerSetup {
  readonly server: string;
  readonly serverKey: string;
  readonly owner: PublicKeys;
  /** Session of the signed-in person. */
  readonly credential: string;
}

export interface SignedVault { readonly vault: OwnerVault; readonly signature: Signature }
/** `share` is the one behind the password. With it, the passkey alone is enough on this computer. */
interface LocalVault extends SignedVault { readonly share?: string }

export interface NewPasskey { readonly credentialId: string; readonly name: string; readonly prfInput: string; readonly prf: string }

export interface DoorState {
  readonly mode: 'setup' | 'locked' | 'open';
  readonly server: string;
  /** Only for a setup: what the person may take over, and a value for each new passkey. */
  readonly offer?: { readonly password: string; readonly phrase: string; readonly prfInput: string; readonly sheet: Sheet };
  readonly passkeys: readonly { readonly credentialId: string; readonly name: string; readonly prfInput: string }[];
  /** Without a share here, two factors are needed. */
  readonly hasShare: boolean;
  readonly warning: string | null;
  /** Only for a setup on the computer of the server: the person has to save it. */
  readonly firstAdminKey?: string;
}

/** For the recovery sheet. */
/** Only the other of two owner keys opens it. */
export interface UnreadableProject { readonly id: string; readonly name: string }
export interface Comparison {
  readonly compare: string;
  /** The keys of this computer would replace others that were not joined. `confirm` needs an explicit yes. */
  readonly without?: readonly UnreadableProject[];
}
export interface Sheet { readonly server: string; readonly serverFingerprint: string; readonly ownerFingerprint: string; readonly date: string }

const SETUP_FILE = 'owner.json';
const VAULT_FILE = 'vault.json';
/** Protected keys that do not follow from the ones here, and the other way round. Both are kept until the owner decides. */
const OTHER_VAULT_FILE = 'vault-other.json';
/** The same, but with other owner keys inside. */
const OTHER_KEYS_FILE = 'vault-other-owner.json';
const NOT_FROM_OWNER = 'The server offers protected keys that are not from the owner. They were ignored';
const LOCKED_AFTER = 'It was locked in the meantime. The new password, passkey and phrase already apply';
const MAX_WRONG_CODES = 3;
const NOTHING_STORED = 'This server has an owner, but does not have their protected keys. Continue on the computer that was set up first, or choose the recovery file';
const OWNER_CHANGED = 'The owner keys were changed on another computer. Unlock with two of the new factors and compare the fingerprint with the new sheet. If nobody changed them, do not continue';
const OLD_STATE = 'The server names earlier keys of the owner. It may have been restored from a backup or shows an old state. Do not continue, and check the server. If you have restored a backup, run "npm run keys -- after-restore" there and then "init" here';
const NOT_CONFIRMED = 'The server was restored from a backup. Run "init" on this computer, with the new admin key, to confirm your keys';
const CONFLICT = 'Password, passkey or phrase were changed in two places after the same backup, here and on the server. Nothing was replaced. Unlock with the factors of one of them, then choose new ones: they replace both. Set up your other computers again afterwards';
const TWO_OWNERS = 'After the same backup, new owner keys were made in two places. The server has others than this computer. Nothing was replaced, and both protected copies are kept here. Projects changed to the other keys stay unreadable on this computer. Join both under "Owner keys and computers": you need two factors of each. If you do not have those of the other ones, keep this message, run "npm run keys -- forget-owner" on the server and "init" here: then the keys of this computer go on, and the other copy stays here for later';
const WITHOUT = 'The server has forgotten the other owner keys. If the keys of this computer go on now, these projects stay unreadable until both are joined. Confirm that first';
const UNCERTAIN = 'The answer of the server got lost, so it is not certain whether the keys were changed. Keep the old and the new sheet. Lock this computer and unlock it again: if the new factors work, the keys were changed, otherwise use the old ones';
const NEWER_THAN_OPEN = 'The protected keys were changed since this computer was unlocked. Lock it and unlock it with two of the new factors';
const NEWER = 'The password, passkey or phrase was changed on another computer. Unlock with two of the new ones';

/** How the first stands to the second. Before splits had an id, only their number told. */
function relationOf(a: OwnerVault, b: OwnerVault): ReturnType<typeof compareVaults> {
  if (a.id !== undefined && b.id !== undefined) return compareVaults(a, b);
  return a.number === b.number ? 'same' : a.number > b.number ? 'newer' : 'older';
}

const newOffer = (): { password: string; phrase: string; prfInput: string } => ({ password: suggestPassword(), phrase: newPhrase(), prfInput: randomBytes(32).toString('base64') });

function parseSigned(value: unknown): SignedVault {
  const { vault, signature } = (value ?? {}) as Record<string, unknown>;
  return { vault: parseVault(vault), signature: signature as Signature };
}

const isSignedBy = ({ vault, signature }: SignedVault, owner: PublicKeys): boolean => isSigned('owner-vault', vault as unknown as Encodable, signature, owner);

/** What a code from the terminal is good for. */
type Purpose = 'factors' | 'keys' | 'join';
const PURPOSES: Record<Purpose, string> = { factors: 'changing password, passkey and recovery phrase', keys: 'new owner keys, which replace the present ones in all projects', join: 'joining two different owner keys' };

/**
 * Lets the owner in. The secret keys exist in memory only, from unlocking until
 * locking; on the disk and on the server they are protected by two of three
 * factors: password, passkey, phrase.
 */
export class OwnerDoor {
  private keys: OwnerKeys | undefined;
  /** Opened on a new computer, but the fingerprint has not been compared yet. */
  private unconfirmed: { keys: OwnerKeys; vault: LocalVault; without: readonly UnreadableProject[] | null } | undefined;
  /** The person knows what cannot be read while the other owner keys are locked. */
  private isWithoutOther = false;
  /** Shown to the person, and used by the next `protect` only. */
  private offer: ReturnType<typeof newOffer> | undefined;
  /** For a first setup. Made early, because the sheet shows their fingerprint. */
  private fresh: KeyPair | undefined;
  private code: { readonly digits: string; readonly purpose: Purpose } | undefined;
  private wrongCodes = 0;
  /** Counts how often it was locked, so that work that was under way does not open it again. */
  private locks = 0;
  /** For a change of the keys, as long as its offer is shown. */
  private next: KeyPair | undefined;
  /** All keys of two splits, as long as the offer for it is shown. See `beginJoin`. */
  private joined: { keys: OwnerKeys; other: OwnerVault; approval: KeyPair } | undefined;

  /** `announce` reaches the person at the terminal of this program, and nobody in the browser. */
  private constructor(
    private readonly store: Store, private setup: Omit<OwnerSetup, 'owner'> & { owner?: PublicKeys },
    private readonly announce: (text: string) => void, private readonly adminKey?: string,
    /** The person has not typed the admin key, so they have to see it. */
    private readonly isFirstKey = false,
  ) {}

  /** On a computer that is set up. */
  static open(store: Store, announce: (text: string) => void): OwnerDoor {
    const setup = store.read(SETUP_FILE) as OwnerSetup | undefined;
    if (setup === undefined) throw new Error(store.identity() === undefined ? 'This computer is not set up yet. The owner runs "init <server>"' : 'The board is for the owner. Agents use "mcp"');
    return new OwnerDoor(store, setup, announce);
  }

  /** Signs in with the admin key. Also renews the session of a computer that is set up. */
  static async connect(store: Store, server: string, serverFingerprint: string, adminKey: string, announce: (text: string) => void, isFirstKey = false): Promise<OwnerDoor> {
    if (store.identity() !== undefined) throw new Error('This computer is already set up for an agent. Use another directory in AGENTBOARD_CLIENT_HOME');
    const known = store.read(SETUP_FILE) as OwnerSetup | undefined;
    const api = new Api(server, parseFingerprint(serverFingerprint));
    const serverKey = await api.serverKey();
    if (known !== undefined && known.serverKey !== serverKey) throw new Error(`This computer is already set up for ${known.server}. Use another directory in AGENTBOARD_CLIENT_HOME`);
    const login = await api.send('POST', '/api/auth/login', { key: adminKey });
    const credential = /agentboard_session=([^;]+)/.exec(String(login.headers['set-cookie']))?.[1];
    if (login.status !== 200 || credential === undefined) throw new ServerError(login.status, 'The server did not accept the admin key');
    const setup = { server: api.server, serverKey, credential };
    if (known !== undefined) store.write(SETUP_FILE, { ...setup, owner: known.owner } satisfies OwnerSetup);
    return new OwnerDoor(store, { ...setup, ...(known === undefined ? {} : { owner: known.owner }) }, announce, adminKey, isFirstKey);
  }

  workspaceOf(identity: Identity): Workspace { return new Workspace(identity, this.store); }

  async state(): Promise<DoorState> {
    const { server } = this.setup;
    if (this.keys !== undefined) return { mode: 'open', server, passkeys: this.allPasskeys(this.local(), this.otherKeys()), hasShare: true, warning: this.otherKeys() !== undefined ? TWO_OWNERS : this.other() === undefined ? null : CONFLICT };
    const { current, warning } = await this.find();
    if (current !== undefined) return { mode: 'locked', server, passkeys: this.allPasskeys(current, this.other()), hasShare: current.share !== undefined, warning };
    if (await this.serverOwner() !== null) return { mode: 'locked', server, passkeys: [], hasShare: false, warning: NOTHING_STORED };
    this.offer ??= newOffer();
    this.fresh ??= generateKeyPair();
    return { mode: 'setup', server, offer: this.fullOffer(this.offer, this.fresh), passkeys: [], hasShare: false, warning, ...(this.isFirstKey ? { firstAdminKey: this.adminKey as string } : {}) };
  }

  /**
   * New factors would let in whoever chooses them. An open board alone must not be
   * enough, so the person needs a code that only the terminal shows.
   */
  requestChange(purpose: Purpose): void {
    this.requireOpen();
    if (this.wrongCodes >= MAX_WRONG_CODES) throw new E2eError('Too many wrong codes. Lock and unlock first');
    this.offer = undefined;
    const digits = String(randomInt(1_000_000)).padStart(6, '0');
    this.code = { digits, purpose };
    this.announce(`Code for ${PURPOSES[purpose]}: ${digits.slice(0, 3)} ${digits.slice(3)}. If you did not ask for it, lock the board now`);
  }

  /** New factors for the same keys. */
  beginChange(code: string): NonNullable<DoorState['offer']> {
    const { current } = this.requireOpen();
    this.requireCode(code, 'factors');
    this.next = undefined;
    this.offer = newOffer();
    return this.fullOffer(this.offer, current);
  }

  /** New factors for new keys, with the fingerprint of these. */
  prepareChange(code: string): NonNullable<DoorState['offer']> {
    this.requireOpen();
    this.requireCode(code, 'keys');
    this.next = generateKeyPair();
    this.offer = newOffer();
    return this.fullOffer(this.offer, this.next);
  }

  /**
   * After a restore, new owner keys can have been made in two places. Unlocks the
   * other ones with two of their factors. Together they open every project, and
   * `keep` says which keys go on. The others only open what they have opened before.
   */
  async beginJoin(code: string, factors: Factors, keep: 'own' | 'other'): Promise<NonNullable<DoorState['offer']>> {
    const own = this.requireOpen();
    const other = this.otherKeys();
    if (other === undefined) throw new E2eError('There are no other owner keys to join');
    this.requireCode(code, 'join');
    const { keys } = await openVault(other.vault, factors);
    if (!isSignedBy(other, keys.current.publicKeys)) throw new E2eError('The protected keys are not signed by the owner');
    const known = await this.serverOwner();
    const isOwnStored = known !== null && keyId(known.keys) === keyId(own.current.publicKeys);
    // The line the server knows has to be the end of the new one
    const [here, there] = (isOwnStored ? [keys, own] : [own, keys]).map(({ current, former }) => [current, ...former]) as [KeyPair[], KeyPair[]];
    const isIn = (pair: KeyPair, list: readonly KeyPair[]): boolean => list.some(({ publicKeys }) => keyId(publicKeys) === keyId(pair.publicKeys));
    const current = keep === 'own' ? own.current : keys.current;
    const former = [...here.filter((pair) => !isIn(pair, there)), ...there].filter((pair) => !isIn(pair, [current]));
    this.next = undefined;
    this.offer = newOffer();
    this.joined = { keys: { current, former }, other: other.vault, approval: there[0] as KeyPair };
    return this.fullOffer(this.offer, current);
  }

  /** New factors for the keys of both. The factors of either split open nothing current afterwards. */
  async join({ password, phrase, passkeys, adminKey }: { password: string; phrase: string; passkeys: readonly NewPasskey[]; adminKey: string }): Promise<Identity> {
    const { joined, locks } = this;
    const local = this.local();
    if (joined === undefined || local === undefined) throw new E2eError('Start again from the beginning');
    const offer = this.requireShown(phrase);
    const { keys, other, approval } = joined;
    const former = keys.former.map(({ publicKeys }) => publicKeys);
    const { vault, share } = await createVault(Math.max(local.vault.number, other.number) + 1, { password, phrase: offer.phrase, passkeys }, keys, splitsBefore(local.vault, other));
    const signed = { vault, signature: sign('owner-vault', vault as unknown as Encodable, keys.current.secretKeys) };
    const owner = keys.current.publicKeys;
    await this.sendChange({ ...signed, keys: owner, line: signOwnerLine(keys.current, former), approval: signOwnerChange(approval, owner, former) }, adminKey);
    this.store.write(VAULT_FILE, { ...signed, share } satisfies LocalVault);
    this.store.remove(OTHER_KEYS_FILE);
    if (locks !== this.locks) throw new E2eError(LOCKED_AFTER);
    return this.enter(keys, locks);
  }

  /** Only for what the terminal has named. */
  private requireCode(code: string, purpose: Purpose): void {
    const isRight = this.code?.purpose === purpose && this.wrongCodes < MAX_WRONG_CODES && code.replace(/\s/g, '') === this.code.digits;
    if (!isRight) {
      this.wrongCodes++;
      throw new E2eError('This is not the code from the terminal');
    }
    this.code = undefined;
    this.wrongCodes = 0;
  }

  /**
   * First setup, or new factors for the same keys. All shares are new every time,
   * so every factor has to be entered again.
   */
  async protect({ password, phrase, passkeys }: { password: string; phrase: string; passkeys: readonly NewPasskey[] }): Promise<Identity> {
    const { locks } = this;
    const offer = this.requireShown(phrase);
    // Taken now: it can be locked while this waits
    const open = this.keys;
    const isNew = open === undefined;
    if (await this.isTwice()) throw new E2eError(TWO_OWNERS);
    if (isNew && (await this.state()).mode !== 'setup') throw new E2eError('This computer is locked. Unlock it first');
    const keys = open ?? { current: this.fresh as KeyPair, former: [] };
    const before = isNew ? [] : [(await this.newest(keys)).vault, ...[this.other()?.vault ?? []].flat()];
    const { vault, share } = await createVault(Math.max(0, ...before.map(({ number }) => number)) + 1, { password, phrase: offer.phrase, passkeys }, keys, splitsBefore(...before));
    const signed = { vault, signature: sign('owner-vault', vault as unknown as Encodable, keys.current.secretKeys) };
    if (isNew) {
      // First on this disk: once the server knows the owner, the keys must not get lost
      this.store.write(VAULT_FILE, { ...signed, share } satisfies LocalVault);
    } else {
      // First on the server: only one of two computers can win
      await this.api().call('PUT', '/owner/vault', signed);
      this.store.write(VAULT_FILE, { ...signed, share } satisfies LocalVault);
      this.store.remove(OTHER_VAULT_FILE);
      if (locks !== this.locks) throw new E2eError(LOCKED_AFTER);
    }
    return this.enter(keys, locks);
  }

  /**
   * New keys behind new factors. The server exchanges everything together or
   * nothing. From then on the projects are changed one after the other, on any
   * computer that is unlocked with the new factors.
   */
  async change({ password, phrase, passkeys, adminKey }: { password: string; phrase: string; passkeys: readonly NewPasskey[]; adminKey: string }): Promise<Identity> {
    const { keys, next, locks } = this;
    if (keys === undefined || next === undefined) throw new E2eError('Open the page for new keys again, it was not prepared');
    const offer = this.requireShown(phrase);
    if (await this.isTwice()) throw new E2eError(TWO_OWNERS);
    const local = await this.newest(keys);
    if (this.other() !== undefined) throw new E2eError(CONFLICT);
    if (passkeys.some(({ credentialId }) => local.vault.passkeys.some((known) => known.credentialId === credentialId))) throw new E2eError('Create a new passkey. The current one may be known to somebody else');
    if (await isPasswordOf(local.vault, local.share, password)) throw new E2eError('Choose a new password. The current one may be known to somebody else');
    const renewed: OwnerKeys = { current: next, former: [keys.current, ...keys.former] };
    const former = renewed.former.map(({ publicKeys }) => publicKeys);
    const { vault, share } = await createVault(local.vault.number + 1, { password, phrase: offer.phrase, passkeys }, renewed, splitsBefore(local.vault));
    const signed = { vault, signature: sign('owner-vault', vault as unknown as Encodable, next.secretKeys) };
    await this.sendChange({ ...signed, keys: next.publicKeys, line: signOwnerLine(next, former), approval: signOwnerChange(keys.current, next.publicKeys, former) }, adminKey);
    // Somebody with this folder and two old factors knows the key pair of this computer. If it ends here, `confirm` does the same
    forgetComputer(this.store);
    this.store.write(VAULT_FILE, { ...signed, share } satisfies LocalVault);
    if (locks !== this.locks) throw new E2eError(LOCKED_AFTER);
    return this.enter(renewed, locks);
  }

  /** A new key pair for this computer after it was removed, for example by mistake. */
  renewComputer(): Promise<Identity> {
    const keys = this.requireOpen();
    forgetComputer(this.store);
    return this.enter(keys, this.locks);
  }

  /**
   * Opens with the passkey and the share kept here, or with any two factors.
   * On a new computer the person has to compare the fingerprint before `confirm`.
   */
  async unlock(factors: Factors, recoveryFile?: unknown): Promise<Identity | Comparison> {
    const { locks } = this;
    const { current } = recoveryFile === undefined ? await this.find() : { current: await this.recovered(recoveryFile) };
    if (current === undefined) throw new E2eError('There is nothing to unlock yet');
    const { password, passkey, phrase } = factors;
    const given = { ...(password === undefined ? {} : { password }), ...(passkey === undefined ? {} : { passkey }), ...(phrase === undefined ? {} : { phrase }) };
    // Exactly two count. The share kept here stands for the password
    const isShareNeeded = password === undefined && Object.keys(given).length === 1 && current.share !== undefined;
    const other = this.other();
    const { opened, keys, share } = await openVault(current.vault, isShareNeeded ? { ...given, share: current.share } : given).then((result) => ({ ...result, opened: current as SignedVault }), async (error: unknown) => {
      if (other === undefined) throw error;
      return { ...await openVault(other.vault, given), opened: other };
    });
    if (!isSignedBy(opened, keys.current.publicKeys)) throw new E2eError('The protected keys are not signed by the owner');
    const vault = { vault: opened.vault, signature: opened.signature, share };
    const replaced = this.local();
    // Neither of two may get lost before new factors replace both
    if (replaced !== undefined && relationOf(vault.vault, replaced.vault) === 'conflict') this.store.write(OTHER_VAULT_FILE, { vault: replaced.vault, signature: replaced.signature } satisfies SignedVault);
    const { owner } = this.setup;
    const isKnown = owner !== undefined && keyId(owner) === keyId(keys.current.publicKeys);
    if (owner !== undefined && !isKnown && !keys.former.some(({ publicKeys }) => keyId(publicKeys) === keyId(owner))) throw new E2eError('These protected keys are not from the owner of this computer');
    // New here, or new keys: only the person can know whether they are the right ones
    const without = await this.lostWithout(keys);
    if (without !== null || (owner === undefined ? current.share === undefined : !isKnown)) {
      this.requireSame(locks);
      this.unconfirmed = { keys, vault, without };
      return { compare: fingerprint(keys.current.publicKeys), ...(without === null ? {} : { without }) };
    }
    this.store.write(VAULT_FILE, vault satisfies LocalVault);
    return this.enter(keys, locks);
  }

  /** `isWithoutOther`: go on although `without` of the comparison stays unreadable. The other copy is kept, so both can still be joined. */
  async confirm(isWithoutOther = false): Promise<Identity> {
    if (this.unconfirmed === undefined) throw new E2eError('There is nothing to confirm');
    const { locks, unconfirmed: { keys, vault, without } } = this;
    if (without !== null && !isWithoutOther) throw new E2eError(`${WITHOUT}: ${without.map(({ id, name }) => `${name} (${id})`).join(', ')}`);
    this.isWithoutOther = without !== null;
    await this.checkOwner(keys);
    this.requireSame(locks);
    // From a setup here that never got to the server
    const unfinished = this.local();
    if (this.setup.owner === undefined && unfinished !== undefined && !isSignedBy(unfinished, keys.current.publicKeys)) this.store.write(`vault-unfinished-${String(Date.now())}.json`, unfinished);
    if (this.setup.owner === undefined || keyId(this.setup.owner) !== keyId(keys.current.publicKeys)) forgetComputer(this.store);
    this.store.write(VAULT_FILE, vault satisfies LocalVault);
    this.unconfirmed = undefined;
    return this.enter(keys, locks);
  }

  lock(): void {
    this.locks++;
    this.keys = undefined;
    this.next = undefined;
    this.joined = undefined;
    this.unconfirmed = undefined;
    this.isWithoutOther = false;
    this.offer = undefined;
    this.fresh = undefined;
    this.code = undefined;
    this.wrongCodes = 0;
  }

  /** The same protected keys as on the server, for keeping elsewhere. Without the share of this computer. */
  recoveryFile(): SignedVault {
    const local = this.local();
    if (this.keys === undefined || local === undefined) throw new E2eError('This computer is locked');
    return { vault: local.vault, signature: local.signature };
  }

  // ---- Inside ----

  private requireOpen(): OwnerKeys {
    if (this.keys === undefined) throw new E2eError('This computer is locked');
    return this.keys;
  }

  private requireSame(locks: number): void {
    if (locks !== this.locks) throw new E2eError('It was locked in the meantime. Unlock again');
  }

  private fullOffer(offer: ReturnType<typeof newOffer>, { publicKeys }: KeyPair): NonNullable<DoorState['offer']> {
    const { server, serverKey } = this.setup;
    // The fingerprint for people is the start of the key id
    const serverFingerprint = (serverKey.slice(0, 40).toUpperCase().match(/.{4}/g) as string[]).join(' ');
    return { ...offer, sheet: { server, serverFingerprint, ownerFingerprint: fingerprint(publicKeys), date: new Date().toISOString().slice(0, 10) } };
  }

  private api(): Api {
    return new Api(this.setup.server, this.setup.serverKey, { Cookie: `agentboard_session=${this.setup.credential}` }, this.setup.credential);
  }

  private local(): LocalVault | undefined {
    return this.store.read(VAULT_FILE) as LocalVault | undefined;
  }

  private other(): SignedVault | undefined {
    return this.store.read(OTHER_VAULT_FILE) as SignedVault | undefined;
  }

  private otherKeys(): SignedVault | undefined {
    return this.store.read(OTHER_KEYS_FILE) as SignedVault | undefined;
  }

  /** The server has the other of two owner keys, both made after the same backup. */
  private async isTwice(): Promise<boolean> {
    const other = this.otherKeys();
    const named = other === undefined ? null : await this.serverOwner();
    return named !== null && isSignedBy(other as SignedVault, named.keys);
  }

  private async remote(): Promise<SignedVault | undefined> {
    const answer = await this.api().call<{ vault: unknown }>('GET', '/owner/vault');
    return answer.vault === null ? undefined : parseSigned(answer);
  }

  private requireShown(phrase: string): ReturnType<typeof newOffer> {
    const { offer } = this;
    if (offer === undefined) throw new E2eError('Start again from the beginning');
    if (phrase.trim().toLowerCase().split(/\s+/).join(' ') !== offer.phrase) throw new E2eError('These are not the words shown before. Compare them with your sheet');
    return offer;
  }

  /**
   * The protected keys that belong to the ones in memory, if there are no newer
   * ones. Otherwise a computer that was left open would bring the old keys back.
   */
  private async newest({ current }: OwnerKeys): Promise<LocalVault & { share: string }> {
    const local = this.local();
    const remote = await this.remote();
    // A server could name any number, and after the highest possible one no further change would ever work
    if (remote !== undefined && !isSignedBy(remote, current.publicKeys) && !await this.isChanged(remote)) throw new E2eError(NOT_FROM_OWNER);
    if (local?.share === undefined || !isSignedBy(local, current.publicKeys) || (remote !== undefined && relationOf(remote.vault, local.vault) === 'newer')) throw new E2eError(NEWER_THAN_OPEN);
    if (remote !== undefined && relationOf(remote.vault, local.vault) === 'conflict') this.store.write(OTHER_VAULT_FILE, remote);
    return { ...local, share: local.share };
  }

  /** Repeats after a lost connection. The same request counts once. */
  private async sendChange(body: object, adminKey: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.api().call('PUT', '/owner/change', body, { 'X-Admin-Key': adminKey });
        return;
      } catch (error) {
        if (error instanceof ServerError) throw error;
        if (attempt === 3) throw new E2eError(UNCERTAIN);
      }
    }
  }

  /** The owner as the server names it, with the former keys the owner has signed. */
  private async serverOwner(): Promise<{ keys: PublicKeys; former: PublicKeys[]; unconfirmed: boolean } | null> {
    const { keys, line, unconfirmed = false } = await this.api().call<{ keys: unknown; line?: unknown; unconfirmed?: boolean }>('GET', '/owner');
    if (keys === null) return null;
    const owner = parsePublicKeys(keys);
    try {
      return { keys: owner, former: formerOwners(owner, line), unconfirmed };
    } catch {
      // It only counts with the signature of the owner. Without it, nobody follows anyone
      return { keys: owner, former: [], unconfirmed };
    }
  }

  /** The server names new keys that say they follow the known ones. Whether that is true, only the person can tell. */
  private async isChanged(found: SignedVault): Promise<boolean> {
    const named = await this.serverOwner();
    return named !== null && isSignedBy(found, named.keys) && named.former.some((keys) => keyId(keys) === keyId(this.setup.owner as PublicKeys));
  }

  /** Of both splits, if there are two. One that was kept is in both. */
  private allPasskeys(...found: readonly (SignedVault | undefined)[]): DoorState['passkeys'] {
    const all = found.flatMap((each) => each?.vault.passkeys ?? []).map(({ credentialId, name, prfInput }) => [credentialId, { credentialId, name, prfInput }] as const);
    return [...new Map(all).values()];
  }

  /** The newest protected keys. The server can neither bring back older ones nor invent some. */
  private async find(): Promise<{ current: LocalVault | undefined; warning: string | null }> {
    let local = this.local();
    let remote: SignedVault | undefined;
    let isChanged = false;
    try {
      remote = await this.remote();
      if (local !== undefined && this.setup.owner === undefined) {
        // A setup that never got to the server, and another computer was faster
        const owner = await this.serverOwner();
        if (owner !== null && !isSignedBy(local, owner.keys)) local = undefined;
      }
      if (remote !== undefined && this.setup.owner !== undefined && !isSignedBy(remote, this.setup.owner)) {
        isChanged = await this.isChanged(remote);
        if (!isChanged && local !== undefined && await this.isForked(local, remote)) {
          this.store.write(OTHER_KEYS_FILE, remote);
          throw new E2eError(TWO_OWNERS);
        }
        if (!isChanged && (await this.serverOwner())?.unconfirmed === true) throw new E2eError(NOT_CONFIRMED);
        if (!isChanged) throw new E2eError(NOT_FROM_OWNER);
      }
    } catch (error) {
      if (local === undefined) throw error;
      return { current: local, warning: reasonOf(error) };
    }
    if (isChanged) return { current: remote, warning: OWNER_CHANGED };
    if (remote === undefined) return { current: local, warning: null };
    if (local === undefined) return { current: remote, warning: null };
    switch (relationOf(remote.vault, local.vault)) {
      case 'newer': return { current: remote, warning: NEWER };
      case 'conflict': this.store.write(OTHER_VAULT_FILE, remote); return { current: local, warning: CONFLICT };
      case 'same': case 'older': return { current: local, warning: null };
    }
  }

  private async recovered(file: unknown): Promise<LocalVault> {
    const found = parseSigned(file);
    const local = this.local();
    if (this.setup.owner !== undefined && !isSignedBy(found, this.setup.owner) && !await this.isChanged(found)) throw new E2eError('This recovery file is not from the owner of this computer');
    if (local !== undefined && relationOf(local.vault, found.vault) === 'newer') throw new E2eError('This recovery file is older than the protected keys on this computer');
    return found;
  }

  /** Both sides changed the same earlier keys, each to other ones. */
  private async isForked({ vault }: SignedVault, remote: SignedVault): Promise<boolean> {
    const named = await this.serverOwner();
    const [own = '', ...earlier] = vault.owners ?? [];
    const theirs = remote.vault.owners ?? [];
    return named !== null && isSignedBy(remote, named.keys) && !theirs.includes(own) && !earlier.includes(theirs[0] ?? '') && theirs.some((id) => earlier.includes(id));
  }

  private async checkOwner({ current, former }: OwnerKeys): Promise<void> {
    const known = await this.serverOwner();
    const [owner, earlier] = [current.publicKeys, former.map(({ publicKeys }) => publicKeys)];
    const isIn = (keys: PublicKeys, list: readonly PublicKeys[]): boolean => list.some((other) => keyId(other) === keyId(keys));
    const isSame = known !== null && keyId(known.keys) === keyId(owner);
    // Everything of the own keys can be read, but nothing goes on before both are joined
    if (await this.isTwice()) return;
    // The admin key and the keys of this computer together make them count again, or replace the earlier ones of the backup
    if (known?.unconfirmed === true && (isSame || isIn(known.keys, earlier))) {
      if (this.adminKey === undefined) throw new E2eError(NOT_CONFIRMED);
      // The backup can have an earlier key. That one agrees to the current one
      await this.storeOwner(current, earlier, former.find(({ publicKeys }) => keyId(publicKeys) === keyId(known.keys)));
      return;
    }
    if (known !== null && isIn(known.keys, earlier)) throw new E2eError(OLD_STATE);
    if (known !== null && isIn(owner, known.former)) throw new E2eError(OWNER_CHANGED);
    if (known !== null && !isSame) throw new E2eError('The server names another owner. Do not continue, and check the server');
    if (known !== null) return;
    await this.storeOwner(current, earlier);
  }

  /** What nobody could read any more once these keys replace the other ones. Null if they do not, or the server cannot be asked. */
  private async lostWithout(keys: OwnerKeys): Promise<UnreadableProject[] | null> {
    try {
      if (this.otherKeys() === undefined || await this.serverOwner() !== null) return null;
      const { projects } = await ownerStatus(this.workspaceOf(this.identityOf(keys)));
      // What the server does not know is in the copy of this computer
      return projects.filter(({ problem, hidden }) => problem !== null && !hidden).map(({ id, name }) => ({ id, name }));
    } catch {
      // Then nothing is replaced either, see `storeOwner`
      return null;
    }
  }

  private identityOf(keys: OwnerKeys): Identity {
    const { server, serverKey, credential } = this.setup;
    const former = { former: keys.former.map(({ publicKeys }) => publicKeys), formerKeys: keys.former };
    return { role: 'owner', server, serverKey, owner: keys.current.publicKeys, ...former, keys: keys.current, agentId: null, name: 'Owner', credential };
  }

  private async storeOwner(current: KeyPair, earlier: readonly PublicKeys[], stored?: KeyPair): Promise<void> {
    const owner = current.publicKeys;
    if (this.otherKeys() !== undefined && !this.isWithoutOther) throw new E2eError(`${WITHOUT}. Lock this computer and unlock it again`);
    if (this.adminKey === undefined) throw new E2eError('The server does not know the owner any more. Run "init" again');
    await this.api().call('PUT', '/owner', { keys: owner, ...(earlier.length === 0 ? {} : { line: signOwnerLine(current, earlier) }), ...(stored === undefined ? {} : { approval: signOwnerChange(stored, owner, earlier) }) }, { 'X-Admin-Key': this.adminKey });
  }

  /** Finishes whatever an interruption left open. Everything in here can be repeated. */
  private async enter(keys: OwnerKeys, locks: number): Promise<Identity> {
    const owner = keys.current.publicKeys;
    const { server, serverKey, credential } = this.setup;
    const isFirst = this.setup.owner === undefined;
    try {
      await this.checkOwner(keys);
      const local = this.local() as LocalVault;
      const remote = await this.remote();
      if (remote === undefined || (!await this.isTwice() && relationOf(local.vault, remote.vault) === 'newer')) await this.api().call('PUT', '/owner/vault', { vault: local.vault, signature: local.signature });
    } catch (error) {
      // Without the server, the local copies can still be read
      if (isFirst || error instanceof E2eError) throw error;
    }
    this.setup = { server, serverKey, credential, owner };
    this.store.write(SETUP_FILE, { server, serverKey, credential, owner } satisfies OwnerSetup);
    this.requireSame(locks);
    this.keys = keys;
    // The words and keys are in use now. The next time needs others
    this.offer = undefined;
    this.fresh = undefined;
    this.next = undefined;
    this.joined = undefined;
    if (this.isFirstKey) removeFirstKey(serverKey);
    return { ...this.identityOf(keys), computer: computerOf(this.store, keys) };
  }
}
