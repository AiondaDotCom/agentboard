import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blockHash, SEALED_BLOCK_SIZE } from '../../src/e2e/block.js';
import { entryHash, signEntry, type ChainHead, type Entry } from '../../src/e2e/entry.js';
import { generateKeyPair } from '../../src/e2e/keys.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { hasEnded, lockContent, OtherCopyError, Store } from '../src/store.js';

const ID = 'project-0001';
const keys = generateKeyPair();
let directory: string;
let store: Store;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-store-')); store = new Store(directory); });
afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

/** Entries that follow each other, with this many blocks each. */
const chainOf = (...counts: number[]): StoredEntry[] => followersOf({ seq: 0, hash: '' }, ...counts);
function followersOf(start: ChainHead, ...counts: number[]): StoredEntry[] {
  let head = start;
  return counts.map((count) => {
    const blocks = Array.from({ length: count }, () => randomBytes(SEALED_BLOCK_SIZE));
    const entry = signEntry(head, {
      projectId: ID, epoch: 1, time: 1, operationId: `operation-${randomBytes(4).toString('hex')}`, blocks: blocks.map((data) => ({ id: randomBytes(32).toString('hex'), hash: blockHash(data) })), ...(count === 0 ? { admin: { project: { step: 'delete' as const } } } : {}),
    }, keys);
    head = { seq: entry.seq, hash: entryHash(entry) };
    return { entry, blocks };
  });
}
const headOf = ({ entry }: StoredEntry): ChainHead => ({ seq: entry.seq, hash: entryHash(entry) });
const fileOf = (entry: Entry): string => path.join(directory, 'projects', `${ID}.blocks`, entryHash(entry));
const blocks = ({ entry }: StoredEntry): (Buffer | null)[] => store.blocks(ID, { entry });
const [first, second, third] = chainOf(2, 4, 2) as [StoredEntry, StoredEntry, StoredEntry];
const without = ({ entry, blocks: all }: StoredEntry, ...gone: number[]): StoredEntry => ({ entry, blocks: all.map((data, index) => (gone.includes(index) ? null : data)) });

describe('the copy of a project', () => {
  it('gives back entries and blocks as they were, only for this user', () => {
    store.append(ID, [first, second]);
    store.append(ID, [third]);
    expect(store.entries(ID)).toEqual([first.entry, second.entry, third.entry]);
    expect([first, second, third].map(blocks)).toEqual([first.blocks, second.blocks, third.blocks]);
    expect(store.blocks(ID, { entry: second.entry, hash: entryHash(second.entry) })).toEqual(second.blocks);
    expect(store.projectIds()).toEqual([ID]);
    for (const { entry } of [first, second, third]) expect(fs.statSync(fileOf(entry)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(directory, 'projects', `${ID}.blocks`)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.join(directory, 'projects')).filter((name) => /\.(tmp|lock)$/.test(name))).toEqual([]);
  });

  it('takes nothing that does not follow, and an entry it has only once', () => {
    expect(() => { store.append(ID, [second]); }).toThrow(OtherCopyError);
    expect(store.entries(ID)).toEqual([]);
    store.append(ID, [first, second]);
    store.append(ID, [second, third]);
    expect(store.entries(ID)).toHaveLength(3);
  });

  it('goes on after a line that was interrupted while writing', () => {
    store.append(ID, [first]);
    fs.appendFileSync(path.join(directory, 'projects', `${ID}.chain`), JSON.stringify(second.entry).slice(0, 100));
    expect(store.entries(ID)).toEqual([first.entry]);
    store.append(ID, [second, third]);
    expect(store.entries(ID)).toEqual([first.entry, second.entry, third.entry]);
  });

  it('starts again after the very first line was interrupted while writing', () => {
    fs.writeFileSync(path.join(directory, 'projects', `${ID}.chain`), '{"seq":');
    store.append(ID, [first, second]);
    expect(store.entries(ID)).toEqual([first.entry, second.entry]);
    // Nothing was written yet, only the file is there
    fs.writeFileSync(path.join(directory, 'projects', `${ID}.chain`), '');
    store.append(ID, [first]);
    expect(store.entries(ID)).toEqual([first.entry]);
  });

  it('never mixes two histories, whichever another program has saved in between', () => {
    store.append(ID, [first, second]);
    const [other, next] = followersOf(headOf(first), 2, 2) as [StoredEntry, StoredEntry];
    for (const added of [[other, next], [next], [other], [first, other]]) expect(() => { store.append(ID, added); }).toThrow(OtherCopyError);
    expect(store.entries(ID)).toEqual([first.entry, second.entry]);
    // The other program was only faster
    store.append(ID, [second, third]);
    store.append(ID, [second]);
    expect(store.entries(ID)).toHaveLength(3);
  });

  it('is shortened only if it still is what the caller has looked at', () => {
    store.append(ID, [first, second, third]);
    const keep = (): never => { throw new Error('Not to be kept'); };
    expect(() => store.shorten(ID, 1, keep, headOf(second))).toThrow(OtherCopyError);
    expect(store.entries(ID)).toHaveLength(3);
    store.shorten(ID, 1, () => undefined, headOf(third));
    // Another program has done the same, or has gone on already
    expect(store.shorten(ID, 1, keep, headOf(third))).toEqual([]);
    store.append(ID, followersOf(headOf(first), 2));
    expect(() => store.shorten(ID, 1, keep, headOf(third))).toThrow(OtherCopyError);
  });

  it('changes a file of the project only while no other program can', () => {
    const lock = path.join(directory, 'projects', `${ID}.chain.lock`);
    store.update(ID, `projects/${ID}.keys.json`, (before) => { expect([before, fs.existsSync(lock)]).toEqual([undefined, true]); return [1]; });
    store.update(ID, `projects/${ID}.keys.json`, (before) => [...before as number[], 2]);
    expect(store.read(`projects/${ID}.keys.json`)).toEqual([1, 2]);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('makes no file for entries without blocks or whose blocks are all gone', () => {
    const [created, deleted] = chainOf(2, 0) as [StoredEntry, StoredEntry];
    store.append(ID, [without(created, 0, 1), deleted]);
    expect([created, deleted].map(blocks)).toEqual([[null, null], []]);
    expect(fs.existsSync(path.join(directory, 'projects', `${ID}.blocks`))).toBe(false);
  });

  it('is shortened only after the rest was saved, and keeps its blocks', () => {
    store.append(ID, [first, second, third]);
    expect(() => store.shorten(ID, 1, () => { throw new Error('Disk full'); })).toThrow('Disk full');
    expect(store.entries(ID)).toHaveLength(3);
    const kept: Entry[] = [];
    expect(store.shorten(ID, 1, (removed) => { kept.push(...removed); })).toEqual([second.entry, third.entry]);
    expect(kept).toEqual([second.entry, third.entry]);
    expect(store.entries(ID)).toEqual([first.entry]);
    expect(blocks(second)).toEqual(second.blocks);
    expect(store.shorten(ID, 1, () => { throw new Error('Not needed'); })).toEqual([]);
  });
});

describe('blocks', () => {
  beforeEach(() => { store.append(ID, [first, second, third]); });

  it('that are damaged count as missing, and the others stay', () => {
    const bytes = fs.readFileSync(fileOf(second.entry));
    bytes.writeUInt8(bytes.readUInt8(SEALED_BLOCK_SIZE + 7) ^ 1, SEALED_BLOCK_SIZE + 7);
    fs.writeFileSync(fileOf(second.entry), bytes);
    expect(blocks(second)).toEqual(without(second, 1).blocks);
    // Cut off in the middle of the last one
    fs.writeFileSync(fileOf(second.entry), bytes.subarray(0, 4 * SEALED_BLOCK_SIZE - 1));
    expect(blocks(second)).toEqual(without(second, 1, 3).blocks);
    fs.rmSync(fileOf(third.entry));
    expect(blocks(third)).toEqual([null, null]);
    // Whatever cannot be read for another reason is not called missing
    fs.mkdirSync(fileOf(third.entry));
    expect(() => blocks(third)).toThrow(/EISDIR/);
  });

  it('that are missing are filled in, without losing those that are there', () => {
    fs.rmSync(fileOf(second.entry));
    store.fillBlocks(ID, [without(second, 0, 1)]);
    expect(blocks(second)).toEqual(without(second, 0, 1).blocks);
    store.fillBlocks(ID, [without(second, 1, 2, 3)]);
    expect(blocks(second)).toEqual(without(second, 1).blocks);
    const { mtimeMs, ino } = fs.statSync(fileOf(second.entry));
    // Nothing new, so nothing is written
    store.fillBlocks(ID, [without(second, 1), without(second, 0, 1, 2, 3)]);
    expect(fs.statSync(fileOf(second.entry))).toMatchObject({ mtimeMs, ino });
    store.fillBlocks(ID, [second]);
    expect(blocks(second)).toEqual(second.blocks);
  });

  it('are removed for good one by one, and with the last one the file', () => {
    const names = second.entry.blocks.map(({ id }) => id);
    const entries = store.entries(ID);
    store.removeBlocks(ID, entries, (id) => id === names[1] || id === names[2]);
    expect(blocks(second)).toEqual(without(second, 1, 2).blocks);
    expect([blocks(first), blocks(third)]).toEqual([first.blocks, third.blocks]);
    // The bytes are gone as well, and not only skipped
    const left = fs.readFileSync(fileOf(second.entry));
    expect(left.includes((second.blocks[1] as Buffer).subarray(0, 32))).toBe(false);
    expect(left.includes((second.blocks[2] as Buffer).subarray(0, 32))).toBe(false);
    const { ino } = fs.statSync(fileOf(second.entry));
    store.removeBlocks(ID, entries, (id) => id === names[1]);
    expect(fs.statSync(fileOf(second.entry)).ino).toBe(ino);
    store.removeBlocks(ID, entries, (id) => names.includes(id));
    expect(fs.existsSync(fileOf(second.entry))).toBe(false);
    store.removeBlocks(ID, entries, () => true);
    expect(fs.readdirSync(path.join(directory, 'projects', `${ID}.blocks`))).toEqual([]);
  });

  it('are removed together with the project, and its entries stay', () => {
    store.removeAllBlocks(ID);
    expect(fs.existsSync(path.join(directory, 'projects', `${ID}.blocks`))).toBe(false);
    expect(store.entries(ID)).toHaveLength(3);
    store.removeAllBlocks(ID);
  });
});

describe('a lock', () => {
  const lock = (): string => path.join(directory, 'projects', `${ID}.chain.lock`);
  beforeEach(() => { vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out'); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('of a program that is still running is never taken over, and whoever waits says so in the end', async () => {
    const mine = lockContent();
    fs.writeFileSync(lock(), mine);
    expect(() => { store.append(ID, [first]); }).toThrow(new RegExp(`process ${String(process.pid)}.* is busy`));
    expect(fs.readFileSync(lock(), 'utf8')).toBe(mine);
    expect(store.entries(ID)).toEqual([]);
    fs.writeFileSync(path.join(directory, 'x.lock'), mine);
    await expect(new Store(directory, 1).exclusively('x', () => Promise.resolve())).rejects.toThrow(/is busy/);
    fs.rmSync(lock());
    store.append(ID, [first]);
    expect(store.entries(ID)).toEqual([first.entry]);
  });

  it('of a program that has ended does not count, also if another one has its number now', () => {
    const [pid, host, start, nonce] = lockContent().split(' ') as [string, string, string, string];
    expect(start).toMatch(/^@./);
    fs.writeFileSync(lock(), [pid, host, '@earlier', nonce].join(' '));
    const wait = vi.mocked(Atomics.wait);
    wait.mockClear();
    store.append(ID, [first]);
    expect(wait.mock.calls.length).toBeLessThan(3);
    expect(store.entries(ID)).toEqual([first.entry]);
  });

  it('of a running program counts also if nobody can say when it began', () => {
    const { pid } = process;
    // An older version, a system without that answer, and both next to a program that is just removing it
    for (const content of [`${String(pid)} ${os.hostname()} x`, `${String(pid)} ${os.hostname()} @ x`]) {
      fs.writeFileSync(lock(), content);
      expect(() => { store.append(ID, [first]); }).toThrow(`process ${String(pid)}) is busy and still holds ${lock()}`);
      expect(fs.readFileSync(lock(), 'utf8')).toBe(content);
      expect(hasEnded(content)).toBe(false);
      fs.writeFileSync(lock(), '1 other-container x');
      fs.writeFileSync(`${lock()}.cleaning`, content);
      expect(() => { store.append(ID, [first]); }).toThrow(`${lock()}.cleaning`);
      fs.rmSync(`${lock()}.cleaning`);
    }
    expect(store.entries(ID)).toEqual([]);
  });

  it('is not removed next to a program that is just doing that', () => {
    fs.writeFileSync(lock(), `1 other-container x`);
    fs.writeFileSync(`${lock()}.cleaning`, lockContent());
    expect(() => { store.append(ID, [first]); }).toThrow(/is busy/);
    expect(fs.existsSync(lock())).toBe(true);
  });
});

it('says so if the copy does not end where the caller thinks', () => {
  store.append(ID, [first, second], headOf(second));
  for (const added of [[], [first]]) expect(() => { store.append(ID, added, headOf(first)); }).toThrow(OtherCopyError);
  store.append(ID, [], headOf(second));
  store.append(ID, [second, third], headOf(third));
});
