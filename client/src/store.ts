import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KeyPair, PublicKeys } from '../../src/e2e/keys.js';
import { isObjectId, type EntryContents } from '../../src/e2e/board.js';
import type { ChainEntry } from '../../src/e2e/chain.js';
import type { Computer } from './computer.js';

/** One setup: a computer of the owner, or an agent. */
export interface Identity {
  readonly role: 'owner' | 'agent';
  readonly server: string;
  /** Key id of the server. The client talks to no other one. */
  readonly serverKey: string;
  readonly owner: PublicKeys;
  /** Earlier keys of the owner, newest first. They count in each project up to the change to the current ones. */
  readonly former?: readonly PublicKeys[];
  /** For the owner, in memory only: they open old project keys and never sign. */
  readonly formerKeys?: readonly KeyPair[];
  /** For the owner: signs content on this computer. */
  readonly computer?: Computer;
  readonly keys: KeyPair;
  readonly agentId: string | null;
  readonly name: string;
  /** API key of an agent (counts only together with its keys), or browser session of the owner. */
  readonly credential: string;
}

export interface LocalEntry { readonly entry: ChainEntry; readonly contents: EntryContents }

/**
 * Relative to the directory of the client. The server chooses which ids it names. Ids of
 * encrypted projects are lower case: where case does not count, two would share a file.
 */
export function projectPath(projectId: string, end: string): string {
  if (!isObjectId(projectId)) throw new Error('Invalid project id');
  return path.join('projects', `${projectId}.${end}`);
}

const LINE_END = 10;
function* linesOf(entries: readonly LocalEntry[]): Generator<string> {
  for (const entry of entries) yield `${JSON.stringify(entry)}\n`;
}

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/** Without this, the old file can be back after a power failure. */
function syncDirectory(directory: string): void {
  // Windows cannot open directories
  if (process.platform === 'win32') return;
  const handle = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(handle);
  } catch (error) {
    // Some network drives cannot do this. The file itself is already in place
    if (!['EINVAL', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally {
    fs.closeSync(handle);
  }
}

/** Left behind by a crash. They can contain credentials or content that was deleted since. */
function removeOldDrafts(directory: string): void {
  for (const name of fs.readdirSync(directory).filter((each) => DRAFT_NAME.test(each))) {
    const file = path.join(directory, name);
    const written = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (written < Date.now() - DRAFT_LIFETIME) fs.rmSync(file, { recursive: true, force: true });
  }
}

/** Only names from `replace` and `readAgain`: the directory may hold files of others. */
const DRAFT_NAME = /\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;
const DRAFT_LIFETIME = 60 * 60 * 1000;
const LOCK_RETRY = 25;
/** More than any request can take. Counted in attempts, because a sleeping computer lets no time pass for anyone. */
const LOCK_ATTEMPTS = 3600;
/** The copy of a project is locked for one write only, and whoever waits for it blocks its whole program. */
const COPY_LOCK_ATTEMPTS = 400;

/** Another program has taken the lock over, because this one was stopped for too long. */
class LostLock extends Error {}

/** Appears with its content at once, or not at all if there is one already. */
function createLock(lock: string, content: string): boolean {
  const draft = `${lock}.${randomUUID()}`;
  fs.writeFileSync(draft, content, { mode: FILE_MODE });
  try {
    fs.linkSync(draft, lock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

function readLock(lock: string): string | undefined {
  try {
    return fs.readFileSync(lock, 'utf8');
  } catch {
    return undefined;
  }
}

const unreadableLock = (lock: string): Error => new Error(`Cannot read ${lock}, so it is not certain whether another program is writing. Nothing was changed. If no other agentboard-client is running, remove it`);

/** Containers can share the directory, and the numbers of their programs mean nothing here. */
export const lockContent = (): string => `${String(process.pid)} ${os.hostname()} ${randomUUID()}`;

export function hasEnded(content: string): boolean {
  const [pid, host] = content.split(' ');
  if (host !== os.hostname()) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Only one program may remove it: a second one could remove the lock of whoever came next. */
function removeAbandoned(lock: string, content: string, isLongOverdue: boolean): void {
  const cleaning = `${lock}.cleaning`;
  if (!createLock(cleaning, lockContent())) {
    // Left behind as well. Taking its place takes one more round
    if (isLongOverdue || hasEnded(readLock(cleaning) ?? '')) fs.rmSync(cleaning, { force: true });
    return;
  }
  try {
    if (readLock(lock) === content) fs.rmSync(lock, { force: true });
  } finally {
    fs.rmSync(cleaning, { force: true });
  }
}

/** Where the keys are. With a name, an agent has its own directory next to the one of the owner and of other agents. */
export function defaultDirectory(agent?: string): string {
  const directory = process.env['AGENTBOARD_CLIENT_HOME'] ?? path.join(os.homedir(), '.agentboard-client');
  if (agent === undefined) return directory;
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(agent)) throw new Error('The name after --as may only have small letters, digits and hyphens, at most 40');
  return `${directory}-${agent}`;
}

/**
 * Private files of the client. Everything here is readable for this user only.
 * Projects are kept as signed entries, one per line: the copy that shows
 * whether the server drops or changes something.
 */
export class Store {
  /** `lockAttempts`: how often to ask for the lock of a program that cannot be checked before taking it over. */
  constructor(readonly directory: string = defaultDirectory(), private readonly lockAttempts = LOCK_ATTEMPTS) {
    fs.mkdirSync(path.join(directory, 'projects'), { recursive: true, mode: DIRECTORY_MODE });
    fs.chmodSync(directory, DIRECTORY_MODE);
    for (const each of [directory, path.join(directory, 'projects')]) removeOldDrafts(each);
  }

  identity(): Identity | undefined {
    return this.read('identity.json') as Identity | undefined;
  }

  requireIdentity(): Identity {
    const identity = this.identity();
    if (identity === undefined) throw new Error('This computer is not set up yet. Agents run "pair <code>", the owner runs "init <server>"');
    return identity;
  }

  saveIdentity(identity: Identity): void {
    this.write('identity.json', identity);
  }

  read(name: string): unknown {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.directory, name), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  write(name: string, value: unknown): void {
    this.replace(path.join(this.directory, name), [JSON.stringify(value)]);
  }

  remove(name: string): void {
    fs.rmSync(path.join(this.directory, name), { force: true });
  }

  /**
   * Runs `work` while no other program on this computer runs its own. A lock left
   * behind by a program that ended is removed. A program that was stopped for long
   * can lose its lock, so it asks `isStillMine` before it saves anything.
   */
  async exclusively<T>(name: string, work: (isStillMine: () => boolean) => Promise<T>): Promise<T> {
    const lock = path.join(this.directory, `${name}.lock`);
    const mine = lockContent();
    let holder: string | undefined;
    for (let attempts = 0; !createLock(lock, mine); attempts++) {
      const content = readLock(lock);
      if (content !== holder) attempts = 0;
      holder = content;
      if (content === undefined && attempts > 2 * this.lockAttempts) throw unreadableLock(lock);
      if (content !== undefined && (attempts > this.lockAttempts || hasEnded(content))) removeAbandoned(lock, content, attempts > 2 * this.lockAttempts);
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY));
    }
    try {
      return await work(() => readLock(lock) === mine);
    } finally {
      if (readLock(lock) === mine) fs.rmSync(lock, { force: true });
    }
  }

  projectIds(): string[] {
    return fs.readdirSync(path.join(this.directory, 'projects')).filter((name) => name.endsWith('.jsonl')).map((name) => name.slice(0, -6));
  }

  entries(projectId: string): LocalEntry[] {
    const file = this.projectFile(projectId);
    if (!fs.existsSync(file)) return [];
    // Line by line, because all of it together can be longer than a string may be
    const bytes = fs.readFileSync(file);
    const entries: LocalEntry[] = [];
    // A line without its end was interrupted while writing; the server still has it
    for (let start = 0, end = bytes.indexOf(LINE_END); end !== -1; start = end + 1, end = bytes.indexOf(LINE_END, start)) {
      entries.push(JSON.parse(bytes.toString('utf8', start, end)) as LocalEntry);
    }
    return entries;
  }

  /** Several clients can share the directory, so only entries that follow the last one are added. */
  appendEntries(projectId: string, added: readonly LocalEntry[]): void {
    this.locked(projectId, (check) => {
      const known = this.entries(projectId);
      const last = known.at(-1)?.entry.seq ?? 0;
      const missing = added.filter(({ entry }) => entry.seq > last);
      if (missing.length === 0) return;
      const file = this.projectFile(projectId);
      if (missing[0]?.entry.seq !== last + 1) return;
      const complete = known.length === 0 || fs.readFileSync(file).at(-1) === LINE_END;
      if (complete) for (const line of linesOf(missing)) { check(); fs.appendFileSync(file, line, { mode: FILE_MODE }); }
      else this.replace(file, linesOf([...known, ...missing]), check);
    });
  }

  /** Removes the entries after `seq`, once `keep` has saved them. */
  shorten(projectId: string, seq: number, keep: (removed: readonly LocalEntry[]) => void): LocalEntry[] {
    let removed: LocalEntry[] = [];
    this.locked(projectId, (check) => {
      const known = this.entries(projectId);
      // Nothing any more if this starts again after another program has done the same
      if (known.length <= seq) return;
      removed = known.slice(seq);
      keep(removed);
      this.replace(this.projectFile(projectId), linesOf(known.slice(0, seq)), check);
    });
    return removed;
  }

  /** Removes content that was deleted for good from the copy as well. */
  removeContents(projectId: string, concerns: (entry: ChainEntry, index: number) => boolean): void {
    this.locked(projectId, (check) => {
      const known = this.entries(projectId);
      if (!known.some(({ entry, contents }) => contents.some((content, index) => content !== null && concerns(entry, index)))) return;
      const cleaned = known.map(({ entry, contents }) => ({
        entry, contents: contents.map((content, index) => (concerns(entry, index) ? null : content)),
      }));
      this.replace(this.projectFile(projectId), linesOf(cleaned), check);
    });
  }

  private projectFile(projectId: string): string {
    return path.join(this.directory, projectPath(projectId, 'jsonl'));
  }

  private replace(file: string, texts: Iterable<string>, check: () => void = () => undefined): void {
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = fs.openSync(temporary, 'w', FILE_MODE);
    try {
      for (const text of texts) fs.writeFileSync(handle, text);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    try {
      check();
      fs.renameSync(temporary, file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    syncDirectory(path.dirname(file));
  }

  /**
   * Short exclusive section across processes. A program that was stopped for long can lose its
   * lock, so `work` calls `check` before each write. It then starts again with what is there now.
   */
  private locked(projectId: string, work: (check: () => void) => void): void {
    const lock = `${this.projectFile(projectId)}.lock`;
    const mine = lockContent();
    let holder: string | undefined;
    for (let attempts = 0; !createLock(lock, mine); attempts++) {
      const content = readLock(lock);
      if (content !== holder) attempts = 0;
      holder = content;
      if (content === undefined && attempts > 2 * COPY_LOCK_ATTEMPTS) throw unreadableLock(lock);
      if (content !== undefined && (attempts > COPY_LOCK_ATTEMPTS || hasEnded(content))) removeAbandoned(lock, content, attempts > 2 * COPY_LOCK_ATTEMPTS);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY);
    }
    const isMine = (): boolean => readLock(lock) === mine;
    try {
      work(() => { if (!isMine()) throw new LostLock(); });
      return;
    } catch (error) {
      if (!(error instanceof LostLock)) throw error;
    } finally {
      if (isMine()) fs.rmSync(lock, { force: true });
    }
    this.locked(projectId, work);
  }
}
