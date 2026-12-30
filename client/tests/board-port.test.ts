import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startAtSamePort } from '../src/board-port.js';
import { Store } from '../src/store.js';
import { LocalUi } from '../src/ui.js';
import { openDoor, TestServer } from './server.js';

const root = path.resolve(import.meta.dirname, '../..');
const FILES = { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: path.join(root, 'node_modules/marked/lib/marked.umd.js'), dompurify: path.join(root, 'node_modules/dompurify/dist/purify.min.js') };
let server: TestServer;
let store: Store;
let directory: string;
const boards: LocalUi[] = [];
const board = async (): Promise<LocalUi> => { const ui = new LocalUi(openDoor(await server.owner()), FILES); boards.push(ui); return ui; };
const portOf = (address: string): number => Number(new URL(address).port);

beforeEach(async () => {
  server = await new TestServer().start();
  directory = path.join(os.tmpdir(), `agentboard-port-${randomUUID()}`);
  store = new Store(directory);
});
afterEach(async () => {
  for (const ui of boards.splice(0)) await ui.stop();
  await server.stop();
  fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('comes back at the same port, with a new token', async () => {
  const first = await board();
  const before = await startAtSamePort(first, store);
  await first.stop();
  const after = await startAtSamePort(await board(), store);
  expect(portOf(after)).toBe(portOf(before));
  expect(new URL(after).hash).not.toBe(new URL(before).hash);
});

it('takes another port while the known one is in use, and returns to it later', async () => {
  const first = await board();
  const known = portOf(await startAtSamePort(first, store));
  const second = await board();
  expect(portOf(await startAtSamePort(second, store))).not.toBe(known);
  await first.stop();
  expect(portOf(await startAtSamePort(await board(), store))).toBe(known);
});

it('uses the port a person names only this time', async () => {
  const first = await board();
  const known = portOf(await startAtSamePort(first, store));
  await first.stop();
  const free: Server = createServer();
  await new Promise<void>((resolve) => { free.listen(0, '127.0.0.1', resolve); });
  const named = (free.address() as AddressInfo).port;
  await new Promise((resolve) => { free.close(resolve); });
  expect(portOf(await startAtSamePort(await board(), store, named))).toBe(named);
  expect(portOf(await startAtSamePort(await board(), store))).toBe(known);
});

it('starts anyway if the note is damaged, and reports other errors', async () => {
  for (const damaged of ['{', 'null', '{"port":"x"}', '{"port":80}', '{"port":70000}']) {
    fs.writeFileSync(path.join(directory, 'board.json'), damaged);
    const start = vi.fn((port?: number) => Promise.resolve(`http://localhost:${String(port ?? 5000)}/`));
    await startAtSamePort({ start }, store);
    expect(start.mock.calls).toEqual([[]]);
    expect(store.read('board.json')).toEqual({ port: 5000 });
  }
  await expect(startAtSamePort({ start: () => Promise.reject(new Error('other')) }, store)).rejects.toThrow('other');
});

it('takes another port if somebody was faster, or has only the IPv6 address', async () => {
  store.write('board.json', { port: 45_671 });
  const start = vi.fn((port?: number) => (port === undefined ? Promise.resolve('http://localhost:5000/') : Promise.reject(Object.assign(new Error('taken'), { code: 'EADDRINUSE' }))));
  expect(await startAtSamePort({ start }, store)).toBe('http://localhost:5000/');
  expect(store.read('board.json')).toEqual({ port: 45_671 });
  await expect(startAtSamePort({ start: () => Promise.reject(new Error('other')) }, store)).rejects.toThrow('other');
});
