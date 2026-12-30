import { DIRECTORY_PURPOSE, PROJECT_ID, downgraded, parseDirectory, takenBack, type Decided, type ProjectDirectory, type ProjectMode } from '../../src/e2e/directory.js';
import type { Encodable } from '../../src/e2e/encoding.js';
import { isSigned, keyId, sign, type Signature } from '../../src/e2e/keys.js';
import { ServerError, type Api } from './api.js';
import { ownValue } from './own-value.js';
import { TamperError } from './project.js';
import type { Identity, Store } from './store.js';

interface Signed { readonly directory: ProjectDirectory; readonly signature: Signature }
/** Decided on this computer: projects this agent created itself, and projects a person allowed. */
interface Local {
  readonly created: readonly string[];
  readonly allowed: readonly string[];
  /** Under which name a project was allowed or, if only the owner's directory allows it without a name, first seen. */
  readonly names?: Readonly<Record<string, string>>;
  /** Other names the server has shown, also before anybody allowed the project. They stay until a person agrees, even if the server takes them back. */
  readonly renamed?: Readonly<Record<string, string>>;
  /** Names this agent has sent and got no answer for. The server may show them already. */
  readonly chosen?: Readonly<Record<string, readonly string[]>>;
}
interface Named { readonly id: string; readonly name: string }

const DIRECTORY_FILE = 'directory.json';
const LOCAL_FILE = 'plain-projects.json';
const FORMER_FILE = 'former-plain.json';

/** With the one name a person or this agent has chosen, or without any. */
function agreed(local: Local, id: string, name?: string): Local {
  const without = <T>(names: Readonly<Record<string, T>> = {}): Record<string, T> => Object.fromEntries(Object.entries(names).filter(([other]) => other !== id));
  return { ...local, names: { ...without(local.names), ...(name === undefined ? {} : { [id]: name }) }, renamed: without(local.renamed), chosen: without(local.chosen) };
}

const withoutChosen = ({ chosen }: Local, { id, name }: Named): Local['chosen'] & object => ({ ...chosen, [id]: (ownValue(chosen, id) ?? []).filter((other) => other !== name) });

/**
 * Tells which projects may be written to without encryption. The server cannot
 * decide that: the owner signs the list, and every client remembers the newest one.
 */
export class Directory {
  private isOutdated = false;

  constructor(private readonly api: Api, private readonly store: Store, private readonly identity: Identity) {}

  private get known(): Signed | undefined { return this.store.read(DIRECTORY_FILE) as Signed | undefined; }
  /** As far as it counts. Whoever stole earlier keys of the owner could have allowed or decided anything, but encrypted stays encrypted, and deleted deleted. */
  private get trusted(): ProjectDirectory | undefined {
    const directory = this.known?.directory;
    if (directory === undefined || directory.owner === keyId(this.identity.owner)) return directory;
    return { v: 1, owner: directory.owner, version: 0, projects: Object.fromEntries(Object.entries(directory.projects).filter(([, mode]) => mode !== 'plain')), names: {} };
  }
  private get local(): Local { return this.store.read(LOCAL_FILE) as Local | undefined ?? { created: [], allowed: [] }; }

  /** Once encrypted, always encrypted. */
  isEncrypted(id: string): boolean {
    return ownValue(this.known?.directory.projects, id) === 'encrypted' || this.store.projectIds().includes(id);
  }

  /** Removed for good after its takeover. An id is never used again. */
  isDeleted(id: string): boolean { return ownValue(this.known?.directory.projects, id) === 'deleted'; }

  /** Known here as readable, whatever the server says about it now. */
  isPlain(id: string): boolean {
    return !this.isEncrypted(id) && !this.isDeleted(id) && (ownValue(this.trusted?.projects, id) === 'plain' || this.local.created.includes(id) || this.local.allowed.includes(id));
  }

  /** What the owner has decided outside of the projects, see `Decided`. */
  get decided(): Readonly<Record<string, Decided>> { return this.trusted?.decided ?? {}; }
  /** Nothing waits for this project. Only counts as long as it cannot be checked. */
  isGivenUp(id: string): boolean { return ['uncheckable', 'givenUp'].includes(ownValue(this.decided, id)?.as ?? ''); }

  /** What the owner has signed as encrypted, without what was given up. */
  get encrypted(): string[] {
    return Object.entries(this.known?.directory.projects ?? {}).filter(([id, mode]) => mode === 'encrypted' && !this.isGivenUp(id)).map(([id]) => id);
  }

  /** Loads the newest directory, and refuses an older, different or forged one. */
  async load(): Promise<ProjectDirectory | undefined> {
    const directory = await this.newest();
    await this.forgetDeleted();
    return directory;
  }

  /** Name and id of a project that is gone must not stay behind on any computer. */
  private async forgetDeleted(): Promise<void> {
    const isKept = (id: string): boolean => !this.isDeleted(id);
    const isClean = <T>(names: Readonly<Record<string, T>> = {}): boolean => Object.keys(names).every(isKept);
    const without = <T>(names: Readonly<Record<string, T>> = {}): Record<string, T> => Object.fromEntries(Object.entries(names).filter(([id]) => isKept(id)));
    const { created, allowed, names, renamed, chosen } = this.local;
    if (![...created, ...allowed].every(isKept) || !isClean(names) || !isClean(renamed) || !isClean(chosen)) {
      await this.changeLocal((local) => ({ created: local.created.filter(isKept), allowed: local.allowed.filter(isKept), names: without(local.names), renamed: without(local.renamed), chosen: without(local.chosen) }));
    }
    if (!isClean(this.former)) await this.changeFormer(without);
  }

  private newest(): Promise<ProjectDirectory | undefined> {
    return this.store.exclusively(DIRECTORY_FILE, async () => {
      const answer = await this.api.call<Signed | { directory: null }>('GET', '/directory');
      const { known } = this;
      this.isOutdated = false;
      if (answer.directory === null) {
        if (known !== undefined) this.outdated();
        await this.keepFormer();
        return this.trusted;
      }
      const owner = keyId(this.identity.owner);
      if (known?.directory.owner === owner && JSON.stringify(answer) === JSON.stringify(known)) return known.directory;
      const directory = this.check(answer);
      if (directory.owner !== owner) return this.fromFormerOwner(directory);
      if (known !== undefined && known.directory.owner !== owner) {
        // New keys, new numbers. Whoever stole the old ones could have used up all of them
        requireAll(known.directory, directory);
      } else if (known !== undefined) {
        const { version } = known.directory;
        if (directory.version < version) { this.outdated(); return known.directory; }
        if (directory.version === version && JSON.stringify(directory) !== JSON.stringify(known.directory)) throw new TamperError('it shows two different project directories with the same number');
        requireAll(known.directory, directory);
      }
      this.store.write(DIRECTORY_FILE, { directory, signature: answer.signature } satisfies Signed);
      return directory;
    });
  }

  /** Why nothing may be written to this readable project, or nothing if it may. Uses what the last `load` has found. */
  reason(id: string): string | undefined {
    if (this.isEncrypted(id)) return `Do not trust this server right now: it shows the encrypted project ${id} as readable. Nothing was sent`;
    if (this.isDeleted(id)) return `The owner has taken over project ${id} into an encrypted one and deleted it for good. Whatever the server shows under this id now is not that project. Nothing was sent`;
    if (this.isPlain(id)) return this.renaming(id);
    // A person is going to copy this into a terminal, and the server chooses the ids
    const name = PROJECT_ID.test(id) ? id : '<project id>';
    return `The server can read everything in project ${name}, and nobody has confirmed that this is intended. Nothing was sent. `
      + `Only a person can allow it, not you: the owner runs "agentboard-client allow-plain ${name}" for all agents, or a person runs the same command in a terminal on this computer for this agent alone. `
      + 'Until then, tell the person about it and write nothing of this into another project.';
  }

  /** Before the project is created, so that a lost answer leaves no project nobody may write to. */
  created(id: string, name: string): Promise<void> {
    return this.changeLocal((local) => agreed({ ...local, created: [...new Set([...local.created, id])] }, id, name));
  }

  /** The decision of a person, for this computer only. */
  allow({ id, name }: Named): Promise<void> {
    return this.changeLocal((local) => agreed({ ...local, allowed: [...local.allowed.filter((other) => other !== id), id] }, id, name));
  }

  revoke(id: string): Promise<void> {
    const without = (ids: readonly string[]): string[] => ids.filter((other) => other !== id);
    return this.changeLocal((local) => ({ ...agreed(local, id), created: without(local.created), allowed: without(local.allowed) }));
  }

  /** This agent has renamed the project itself. Other names it has sent can still arrive. A name nobody has chosen still needs a person. */
  renamed({ id, name }: Named): Promise<void> {
    return this.changeLocal((local) => {
      const shown = ownValue(local.renamed, id);
      const next = { ...agreed(local, id, name), chosen: withoutChosen(local, { id, name }) };
      return shown === undefined || shown === name ? next : { ...next, renamed: { ...next.renamed, [id]: shown } };
    });
  }

  /** This agent is about to rename the project. */
  choose({ id, name }: Named): Promise<void> {
    return this.changeLocal((local) => ({ ...local, chosen: { ...local.chosen, [id]: [...new Set([...ownValue(local.chosen, id) ?? [], name])] } }));
  }

  /** The server has refused the name. */
  discard({ id, name }: Named): Promise<void> {
    return this.changeLocal((local) => ({ ...local, chosen: withoutChosen(local, { id, name }) }));
  }

  /** The names the server shows. An allowed project under another one could be meant to pass for a different project. */
  async seen(projects: readonly Named[]): Promise<void> {
    const news = projects.filter(({ id, name }) => !this.isEncrypted(id) && !this.isDeleted(id) && !this.namesOf(id).includes(name) && (ownValue(this.local.renamed, id) !== name || this.isPlain(id)));
    if (news.length === 0) return;
    await this.changeLocal((local) => news.reduce((changed, { id, name }) => (this.isPlain(id) && this.agreedNames(id).length === 0 ? { ...agreed(changed, id, name), chosen: changed.chosen ?? {} } : { ...changed, renamed: { ...changed.renamed, [id]: name } }), local));
  }

  /** Whether a person still has to decide about the project under this name. */
  isAgreed({ id, name }: Named): boolean {
    const names = this.namesOf(id);
    return this.isPlain(id) && this.renaming(id) === undefined && (this.agreedNames(id).length === 0 || names.includes(name));
  }

  /** Under which names writing is allowed: the agreed ones, and those this agent has just chosen. */
  namesOf(id: string): string[] {
    return [...this.agreedNames(id), ...ownValue(this.local.chosen, id) ?? []];
  }

  /** The one the owner signed, and the one agreed here. */
  private agreedNames(id: string): string[] {
    return [ownValue(this.trusted?.names, id), ownValue(this.local.names, id)].filter((name) => name !== undefined);
  }

  private renaming(id: string): string | undefined {
    const shown = ownValue(this.local.renamed, id);
    const names = this.namesOf(id);
    if (shown === undefined || names.length === 0 || names.includes(shown)) return undefined;
    return `Project ${id} was allowed under the name ${names.map((name) => JSON.stringify(name)).join(' or ')}, but the server has called it ${JSON.stringify(shown)} since. It could be passing it off as another project. Nothing was sent. `
      + `If a person has renamed it, a person confirms that with "agentboard-client allow-plain ${id}": the owner for all agents, or somebody in a terminal on this computer. You cannot do that yourself. Tell the person about it`;
  }

  /** For the owner: signs a new version if anything changes. `null` takes a readable project out again. */
  async sign(changes: Readonly<Record<string, ProjectMode | null>>, names: Readonly<Record<string, string>> = {}, added: Readonly<Record<string, Decided>> = {}): Promise<void> {
    const { keys } = this.identity;
    const owner = keyId(keys.publicKeys);
    for (let attempt = 1; ; attempt++) {
      const current = await this.load();
      const merged = { ...current?.projects, ...changes };
      const projects = Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, ProjectMode] => entry[1] !== null));
      const decided = { ...current?.decided, ...added };
      const directory = parseDirectory({
        v: 1, owner, version: (current?.version ?? 0) + 1, projects,
        names: Object.fromEntries(Object.entries({ ...current?.names, ...names }).filter(([id]) => projects[id] === 'plain')),
        ...(Object.keys(decided).length === 0 ? {} : { decided }),
      });
      const contentOf = (each: ProjectDirectory): string => JSON.stringify([each.projects, each.names, each.decided]);
      if (current?.owner === owner && !this.isOutdated && contentOf(current) === contentOf(directory)) return;
      if (current !== undefined && downgraded(current, directory).length > 0) throw new Error('An encrypted project cannot become readable again, and one that was deleted for good cannot come back');
      const signed: Signed = { directory, signature: sign(DIRECTORY_PURPOSE, directory as unknown as Encodable, keys.secretKeys) };
      try {
        await this.api.call('PUT', '/directory', signed);
      } catch (error) {
        if (!(error instanceof ServerError) || error.code !== 'directory_outdated' || attempt === 5) throw error;
        continue;
      }
      // It counts from now on, whatever the server shows next
      await this.keep(signed);
      await this.load();
      if (this.isOutdated) throw new TamperError('it confirms a project directory and does not show it');
      return;
    }
  }

  private keep(signed: Signed): Promise<void> {
    return this.store.exclusively(DIRECTORY_FILE, () => {
      const known = this.known?.directory;
      // Another computer may have been faster
      if (known?.owner !== signed.directory.owner || known.version < signed.directory.version) this.store.write(DIRECTORY_FILE, signed);
      return Promise.resolve();
    });
  }

  /** The server has less than this computer. The owner replaces it, for everyone else it is a warning. */
  private outdated(): void {
    if (this.identity.role !== 'owner') throw new TamperError('it shows an older project directory than before');
    this.isOutdated = true;
  }

  /**
   * After a change of the owner's keys, until it is signed again. A thief may have
   * signed it with the old keys, also before the change: encrypted projects stay
   * encrypted, but what may be readable needs a new decision, and so does what was decided after a restore.
   */
  private async fromFormerOwner(found: ProjectDirectory): Promise<ProjectDirectory> {
    this.isOutdated = true;
    await this.keepFormer(found);
    const { trusted } = this;
    const settled = Object.fromEntries(Object.entries(found.projects).filter(([, mode]) => mode !== 'plain'));
    const { decided } = trusted ?? {};
    return { v: 1, owner: found.owner, version: trusted?.version ?? 0, projects: { ...trusted?.projects, ...settled }, names: trusted?.names ?? {}, ...(decided === undefined ? {} : { decided }) };
  }

  /** What earlier keys had allowed, with every name, until the person has decided. The new directory no longer contains it. */
  private async keepFormer(...found: readonly ProjectDirectory[]): Promise<void> {
    const known = this.known?.directory;
    // Signed again already, so this was asked before
    if (known?.owner === keyId(this.identity.owner)) return;
    await this.changeFormer((former) => {
      const all = new Map(Object.entries(former));
      for (const { projects, names } of [...found, ...(known === undefined ? [] : [known])]) {
        for (const [id, mode] of Object.entries(projects)) if (mode === 'plain') all.set(id, [...new Set([...all.get(id) ?? [], ...[ownValue(names, id)].filter((name) => name !== undefined)])]);
      }
      return Object.fromEntries(all);
    });
  }

  /** For the owner: projects without encryption that only earlier keys had allowed, with the names they were allowed under. */
  formerPlain(): Readonly<Record<string, readonly string[]>> {
    return Object.fromEntries(Object.entries(this.former).filter(([id]) => !this.isEncrypted(id) && !this.isDeleted(id) && !this.isPlain(id)));
  }

  /** The person has seen these, whatever the answer was. */
  settled(ids: readonly string[]): Promise<void> {
    return this.changeFormer((former) => Object.fromEntries(Object.entries(former).filter(([id]) => !ids.includes(id))));
  }

  private get former(): Record<string, string[]> { return this.store.read(FORMER_FILE) as Record<string, string[]> | undefined ?? {}; }

  private changeFormer(change: (former: Record<string, string[]>) => Record<string, string[]>): Promise<void> {
    return this.store.exclusively(FORMER_FILE, () => {
      this.store.write(FORMER_FILE, change(this.former));
      return Promise.resolve();
    });
  }

  private check({ directory, signature }: Signed): ProjectDirectory {
    try {
      const parsed = parseDirectory(directory);
      const { owner, former = [], role } = this.identity;
      // Only the owner may go on from an earlier one, to sign it again
      const signer = [owner, ...(role === 'owner' ? former : [])].find((keys) => keyId(keys) === parsed.owner);
      if (signer !== undefined && isSigned(DIRECTORY_PURPOSE, parsed as unknown as Encodable, signature, signer)) return parsed;
    } catch (error) {
      throw new TamperError(`its project directory is not valid. ${(error as Error).message}`, { cause: error });
    }
    throw new TamperError('its project directory is not signed by the owner');
  }

  private changeLocal(change: (local: Local) => Local): Promise<void> {
    return this.store.exclusively(LOCAL_FILE, () => {
      this.store.write(LOCAL_FILE, change(this.local));
      return Promise.resolve();
    });
  }
}

/** What was decided for good must still be there. */
function requireAll(before: ProjectDirectory, after: ProjectDirectory): void {
  const readable = downgraded(before, after);
  if (readable.length > 0) throw new TamperError(`the project directory no longer names these projects as encrypted or deleted: ${readable.join(', ')}`);
  // What earlier keys had decided needs a new decision
  const back = before.owner === after.owner ? takenBack(before, after) : [];
  if (back.length > 0) throw new TamperError(`the project directory no longer has what was decided about these projects: ${back.join(', ')}`);
}
