import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KeyPair, PublicKeys } from '../../src/e2e/keys.js';
import { blockHash, SEALED_BLOCK_SIZE } from '../../src/e2e/block.js';
import { isObjectId } from '../../src/e2e/board.js';
import { entryHash, type ChainHead, type Entry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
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

/**
 * Relative to the directory of the client. The server chooses which ids it names. Ids of
 * encrypted projects are lower case: where case does not count, two would share a file.
 */
export function projectPath(projectId: string, end: string): string {
  if (!isObjectId(projectId)) throw new Error('Invalid project id');
  return path.join('projects', `${projectId}.${end}`);
}

const LINE_END = 10;
const CHAIN = '.chain';
const NO_BLOCK = Buffer.alloc(SEALED_BLOCK_SIZE);
function* linesOf(entries: readonly Entry[]): Generator<string> {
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

/** Another program has changed the copy since the caller has read it. Nothing was written: read it again first. */
export class OtherCopyError extends Error {
  constructor(projectId: string) { super(`Another program on this computer has changed the local copy of project ${projectId}. Try again`); }
}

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

/** Another program holds the lock and may still be running, so nothing may be taken from it. */
export class BusyError extends Error {
  constructor(lock: string, content: string) { super(`Another agentboard-client on this computer (process ${content.split(' ')[0] as string}) is busy and still holds ${lock}. Nothing was saved here. Try again, and end that program if it does not go on. If process ${content.split(' ')[0] as string} is something else, remove that file`); }
}

/** When a program began, in a way that never changes: numbers of programs are used again. Undefined if nobody can say. */
function startOf(pid: number): string | undefined {
  let found: string | undefined;
  try {
    // After its name, which can have spaces: the state, and as the 20th field the start since the computer was switched on
    if (process.platform === 'linux') found = [fs.readFileSync(`/proc/${String(pid)}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')].map(([state, ...rest]) => `${state as string} ${rest[18] as string}-${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}`)[0];
    else found = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).stdout;
  } catch {
    // Not on this system
  }
  const [state, ...start] = (found ?? '').trim().split(/\s+/);
  // One that has ended, and whose parent has not noticed yet, does nothing any more
  return start.length === 0 ? undefined : state?.startsWith('Z') === true ? 'ended' : start.join('_');
}
let ownStart: string | undefined;

/** Containers can share the directory, and the numbers of their programs mean nothing here. */
export const lockContent = (): string => `${String(process.pid)} ${os.hostname()} @${ownStart ??= startOf(process.pid) ?? ''} ${randomUUID()}`;

/**
 * `isThorough`: also whether it is still the same program. Too slow for every attempt. Only a proof ends it:
 * if nobody can say when a running program began, it counts as the same one.
 */
function stateOf(content: string, isThorough: boolean): 'ended' | 'running' | 'unknown' {
  const [pid, host, start = ''] = content.split(' ');
  if (host !== os.hostname()) return 'unknown';
  try {
    process.kill(Number(pid), 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'ended';
  }
  if (!isThorough) return 'unknown';
  // Older versions do not say when they began
  const now = /^@./.test(start) ? startOf(Number(pid)) : undefined;
  return now === undefined || start === `@${now}` ? 'running' : 'ended';
}

export const hasEnded = (content: string): boolean => stateOf(content, true) === 'ended';

/** After each failed attempt. A program of another computer had long enough after `limit` attempts, but nobody who is running loses the lock. */
function passOver(lock: string, content: string | undefined, attempts: number, limit: number): void {
  if (content === undefined) {
    if (attempts > 2 * limit) throw unreadableLock(lock);
    return;
  }
  const isDue = attempts > limit;
  const state = stateOf(content, isDue || attempts === 0);
  if (isDue && state === 'running') throw new BusyError(lock, content);
  if (isDue || state === 'ended') removeAbandoned(lock, content, attempts > 2 * limit);
}

/** Only one program may remove it: a second one could remove the lock of whoever came next. */
function removeAbandoned(lock: string, content: string, isLongOverdue: boolean): void {
  const cleaning = `${lock}.cleaning`;
  if (!createLock(cleaning, lockContent())) {
    // Left behind as well. Taking its place takes one more round
    const other = readLock(cleaning) ?? '';
    const state = stateOf(other, true);
    if (isLongOverdue && state === 'running') throw new BusyError(cleaning, other);
    if (isLongOverdue || state === 'ended') fs.rmSync(cleaning, { force: true });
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
 * Projects are kept as signed entries, one per line, and their encrypted blocks:
 * the copy that shows whether the server drops or changes something.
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
      passOver(lock, content, attempts, this.lockAttempts);
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY));
    }
    try {
      return await work(() => readLock(lock) === mine);
    } finally {
      if (readLock(lock) === mine) fs.rmSync(lock, { force: true });
    }
  }

  projectIds(): string[] {
    return fs.readdirSync(path.join(this.directory, 'projects')).filter((name) => name.endsWith(CHAIN)).map((name) => name.slice(0, -CHAIN.length));
  }

  // ---- Entries ----

  entries(projectId: string): Entry[] {
    const file = this.projectFile(projectId);
    if (!fs.existsSync(file)) return [];
    // Line by line, because all of it together can be longer than a string may be
    const bytes = fs.readFileSync(file);
    const entries: Entry[] = [];
    // A line without its end was interrupted while writing; the server still has it
    for (let start = 0, end = bytes.indexOf(LINE_END); end !== -1; start = end + 1, end = bytes.indexOf(LINE_END, start)) {
      entries.push(JSON.parse(bytes.toString('utf8', start, end)) as Entry);
    }
    return entries;
  }

  /** Several clients can share the directory: another one may have added the same entries already, but never others. `head` is where the copy ends then. */
  append(projectId: string, added: readonly StoredEntry[], head?: ChainHead): void {
    this.locked(projectId, (check) => {
      const known = this.entries(projectId);
      const missing = added.filter(({ entry }) => entry.seq > known.length);
      const isKnown = added.every(({ entry }) => entry.seq > known.length || entryHash(entry) === entryHash(known[entry.seq - 1] as Entry));
      const [next] = missing;
      const last = known.at(-1);
      if (!isKnown || (next !== undefined && (next.entry.seq !== known.length + 1 || next.entry.prev !== (last === undefined ? '' : entryHash(last))))) throw new OtherCopyError(projectId);
      const end = missing.at(-1)?.entry ?? last;
      if (head !== undefined && (head.seq !== (end?.seq ?? 0) || (end !== undefined && head.hash !== entryHash(end)))) throw new OtherCopyError(projectId);
      if (next === undefined) return;
      // First the blocks: an entry in the copy says that they are there
      this.saveBlocks(projectId, missing, check);
      const file = this.projectFile(projectId);
      const isComplete = (this.readBytes(file).at(-1) ?? LINE_END) === LINE_END;
      const entries = missing.map(({ entry }) => entry);
      if (isComplete) for (const line of linesOf(entries)) { check(); fs.appendFileSync(file, line, { mode: FILE_MODE }); }
      else this.replace(file, linesOf([...known, ...entries]), check);
    });
  }

  /** Removes the entries after `seq`, once `keep` has saved them. Their blocks stay. `head` is the end the caller has looked at. */
  shorten(projectId: string, seq: number, keep: (removed: readonly Entry[]) => void, head?: ChainHead): Entry[] {
    let removed: Entry[] = [];
    this.locked(projectId, (check) => {
      const known = this.entries(projectId);
      // Another program may have done the same, or this starts again after it
      if (known.length === seq || (head === undefined && known.length < seq)) return;
      if (head !== undefined && (known.length !== head.seq || entryHash(known.at(-1) as Entry) !== head.hash)) throw new OtherCopyError(projectId);
      removed = known.slice(seq);
      keep(removed);
      this.replace(this.projectFile(projectId), linesOf(known.slice(0, seq)), check);
    });
    return removed;
  }

  /** Changes a file next to the entries. Nothing another program adds at the same time gets lost. Undefined writes nothing. */
  update(projectId: string, name: string, change: (before: unknown) => unknown, isDurable = true): void {
    this.locked(projectId, (check) => {
      const after = change(this.read(name));
      if (after !== undefined) this.replace(path.join(this.directory, name), [JSON.stringify(after)], check, isDurable);
    });
  }

  // ---- Blocks: one file for each entry, named by its hash. A block that is not there is empty ----

  /** Null for each block that is gone or damaged. */
  blocks(projectId: string, { entry, hash = entryHash(entry) }: { readonly entry: Entry; readonly hash?: string }): (Buffer | null)[] {
    const bytes = this.readBytes(path.join(this.blocksOf(projectId), hash));
    return entry.blocks.map((block, index) => {
      const data = bytes.subarray(index * SEALED_BLOCK_SIZE, (index + 1) * SEALED_BLOCK_SIZE);
      return data.length === SEALED_BLOCK_SIZE && blockHash(data) === block.hash ? data : null;
    });
  }

  /** Adds what is missing. */
  fillBlocks(projectId: string, added: readonly StoredEntry[]): void {
    this.locked(projectId, (check) => { this.saveBlocks(projectId, added, check); });
  }

  private saveBlocks(projectId: string, added: readonly StoredEntry[], check: () => void): void {
    const directory = this.blocksOf(projectId);
    for (const { entry, blocks } of added) {
      if (blocks.every((data) => data === null)) continue;
      const file = path.join(directory, entryHash(entry));
      const known = fs.existsSync(file) ? this.blocks(projectId, { entry }) : [];
      if (blocks.every((data, index) => data === null || (known[index] ?? null) !== null)) continue;
      fs.mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
      this.replace(file, blocks.map((data, index) => data ?? known[index] ?? NO_BLOCK), check, false);
    }
  }

  /** Removes blocks for good, also from what was put aside. Returns whether anything was still there. */
  removeBlocks(projectId: string, entries: readonly Entry[], isGone: (id: string) => boolean): boolean {
    let isChanged = false;
    this.locked(projectId, (check) => {
      for (const entry of entries) {
        const file = path.join(this.blocksOf(projectId), entryHash(entry));
        if (!entry.blocks.some(({ id }) => isGone(id)) || !fs.existsSync(file)) continue;
        const known = this.blocks(projectId, { entry });
        const left = known.map((data, index) => (data === null || isGone(entry.blocks[index]?.id as string) ? null : data));
        if (left.every((data) => data === null)) fs.rmSync(file, { force: true });
        else if (left.some((data, index) => data !== known[index])) this.replace(file, left.map((data) => data ?? NO_BLOCK), check);
        else continue;
        isChanged = true;
      }
    });
    return isChanged;
  }

  removeAllBlocks(projectId: string): void {
    this.locked(projectId, () => { fs.rmSync(this.blocksOf(projectId), { recursive: true, force: true }); });
  }

  private readBytes(file: string): Buffer {
    try {
      return fs.readFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
      throw error;
    }
  }

  private blocksOf(projectId: string): string {
    return path.join(this.directory, projectPath(projectId, 'blocks'));
  }

  private projectFile(projectId: string): string {
    return path.join(this.directory, projectPath(projectId, CHAIN.slice(1)));
  }

  /** `isDurable`: the old content must not be back after a power failure. */
  private replace(file: string, texts: Iterable<string | Buffer>, check: () => void = () => undefined, isDurable = true): void {
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = fs.openSync(temporary, 'w', FILE_MODE);
    try {
      for (const text of texts) fs.writeFileSync(handle, text);
      if (isDurable) fs.fsyncSync(handle);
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
    if (isDurable) syncDirectory(path.dirname(file));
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
      passOver(lock, content, attempts, COPY_LOCK_ATTEMPTS);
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
