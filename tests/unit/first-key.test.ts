import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepFirstKey, readFirstKey, removeFirstKey } from '../../src/first-key.js';

const SERVER = 'a'.repeat(64);
let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-key-'));
  env = { AGENTBOARD_SETUP_DIR: path.join(dir, 'setup') };
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('hands over the key of this server only, and only to the same user', () => {
  expect(readFirstKey(SERVER, env)).toBeUndefined();
  expect(keepFirstKey(SERVER, 'old', env)).toBe(true);
  expect(keepFirstKey(SERVER, 'admin-1', env)).toBe(true);
  const setup = path.join(dir, 'setup');
  expect(fs.statSync(setup).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(setup, fs.readdirSync(setup)[0] as string)).mode & 0o777).toBe(0o600);
  expect(readFirstKey(SERVER.slice(0, 40), env)).toBe('admin-1');
  expect(readFirstKey('b'.repeat(64), env)).toBeUndefined();
  removeFirstKey(SERVER, env);
  removeFirstKey(SERVER, env);
  expect(readFirstKey(SERVER, env)).toBeUndefined();
});

it('does not stop the start if the file cannot be written', () => {
  fs.writeFileSync(path.join(dir, 'setup'), 'a file, not a directory');
  expect(keepFirstKey(SERVER, 'admin-1', env)).toBe(false);
});

it('uses the home directory of the user', () => {
  vi.spyOn(os, 'homedir').mockReturnValue(dir);
  keepFirstKey(SERVER, 'admin-1', {});
  expect(fs.readdirSync(path.join(dir, '.agentboard-setup'))).toHaveLength(1);
});
