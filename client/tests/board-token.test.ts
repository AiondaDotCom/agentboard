import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rememberedToken } from '../src/board-token.js';
import { Store } from '../src/store.js';

let store: Store;
let file: string;
beforeEach(() => {
  store = new Store(path.join(os.tmpdir(), `agentboard-token-${randomUUID()}`));
  file = path.join(store.directory, 'board-access.json');
});
afterEach(() => { fs.rmSync(store.directory, { recursive: true, force: true }); });

it('stays the same after a restart, and only this user can read it', () => {
  const token = rememberedToken(store);
  expect(token).toMatch(/^[\w-]{43}$/);
  expect(rememberedToken(new Store(store.directory))).toBe(token);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it('is replaced if the file is damaged or the token too short', () => {
  for (const damaged of ['{', 'null', '{"token":7}', '{"token":""}', '{"token":"short"}']) {
    fs.writeFileSync(file, damaged);
    const token = rememberedToken(store);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(rememberedToken(store)).toBe(token);
  }
});
