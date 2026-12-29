import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentboardDB } from '../../src/db/database.js';
import { protectDatabase } from '../../src/db/file-mode.js';

let directory: string;
let file: string;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-mode-'));
  file = path.join(directory, 'board.db');
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.chmodSync(directory, 0o700);
  fs.rmSync(directory, { recursive: true, force: true });
});
/** As the server does. */
const start = (): AgentboardDB => { protectDatabase(file); return new AgentboardDB(file); };
const modes = (): Record<string, string> => Object.fromEntries(fs.readdirSync(directory).map((name) => [name, (fs.statSync(path.join(directory, name)).mode & 0o777).toString(8)]));
const PRIVATE = { 'board.db': '600', 'board.db-shm': '600', 'board.db-wal': '600' };

it('creates the database and the files next to it for its own user only', () => {
  const db = start();
  db.createAgent('Hermes');
  expect(modes()).toEqual(PRIVATE);
  db.close();
  expect(warn).not.toHaveBeenCalled();
});

it('tightens existing files at the start', () => {
  const running = start();
  running.createAgent('Hermes');
  for (const name of Object.keys(PRIVATE)) fs.chmodSync(path.join(directory, name), 0o644);
  const db = start();
  expect(modes()).toEqual(PRIVATE);
  expect(db.getAllAgents()).toHaveLength(1);
  db.close();
  running.close();
});

it.each([
  ['refuses', (): void => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }],
  ['ignores', (): void => undefined],
])('starts with one warning where the volume %s a change', (_name, chmod) => {
  start().close();
  fs.chmodSync(file, 0o644);
  vi.spyOn(fs, 'chmodSync').mockImplementationOnce(chmod);
  const db = start();
  expect(db.getAllAgents()).toEqual([]);
  db.close();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(file));
});

it('leaves it to SQLite to say why a file cannot be created', () => {
  file = path.join(directory, 'missing', 'board.db');
  expect(start).toThrow(/directory does not exist/);
  file = path.join(directory, 'board.db');
  fs.chmodSync(directory, 0o500);
  if (process.getuid?.() !== 0) expect(start).toThrow(/unable to open/);
});

it('does nothing in memory and on Windows', () => {
  protectDatabase(':memory:');
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  protectDatabase(file);
  expect(fs.readdirSync(directory)).toEqual([]);
  expect(fs.existsSync(':memory:')).toBe(false);
});
