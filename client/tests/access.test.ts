import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OutdatedClaimError } from '../../src/services/e2e-projects.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { Workspace, type Project } from '../src/project.js';
import { Store } from '../src/store.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let project: Project;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', 'About', DEFAULT_COLUMNS);
  await server.agent(owner, 'Hermes', [project.id]);
});
afterEach(() => server.stop());

const again = (name = 'Hermes'): Workspace => { const store = server.store(name); return new Workspace(store.requireIdentity(), store); };
const version = (name = 'Hermes'): unknown => (server.store(name).read('access.json') as { version: number }).version;

describe('signing in', () => {
  it('happens for every connection, one after another', async () => {
    await Promise.all(Array.from({ length: 6 }, () => again().open(project.id)));
    expect(version()).toBe(7);
    server.forgetConnections();
    await again().open(project.id);
    expect(version()).toBe(8);
    expect(server.requests.filter((request) => request.includes('sign-in'))).toEqual([]);
  });

  it('makes the API key alone worthless', async () => {
    const { credential } = server.store('Hermes').requireIdentity();
    expect((await fetch(`${server.address}/api/e2e/projects`, { headers: { 'X-Api-Key': credential } })).status).toBe(403);
  });

  it('shows a copy of the files, and stops both sides without further attempts', async () => {
    const files = path.join(server.directory, 'Hermes');
    fs.cpSync(files, path.join(server.directory, 'Copy'), { recursive: true });
    const real = await again().open(project.id);
    await expect(again('Copy').open(project.id)).rejects.toThrow(/two copies/);
    // Also the running program learns the reason
    await expect(real.sync()).rejects.toThrow(/blocked since/);
    const before = version('Copy');
    server.service.devices.signIn = (): never => { throw new Error('asked again'); };
    await expect(again('Copy').open(project.id)).rejects.toThrow(/two copies/);
    expect(version('Copy')).toBe(before);
  });

  it('goes on after a lost answer', async () => {
    const { devices } = server.service;
    const signIn = devices.signIn.bind(devices);
    let lost = 0;
    devices.signIn = (...given): ReturnType<typeof signIn> => { const result = signIn(...given); if (lost++ < 2) server.cut(); return result; };
    // Reading is repeated once, so this loses both answers
    await expect(again().open(project.id)).rejects.toThrow();
    expect((server.store('Hermes').read('access.json') as { unanswered: unknown[] }).unanswered).toHaveLength(2);
    await again().open(project.id);
    expect(server.store('Hermes').read('access.json')).toMatchObject({ version: 2, unanswered: [] });
  });

  it('asks for a new code if there is no access value', async () => {
    server.store('Hermes').remove('access.json');
    await expect(again().open(project.id)).rejects.toThrow(/new code/);
  });

  it('works again after a new pairing', async () => {
    const { agentId } = server.store('Hermes').requireIdentity();
    server.store('Hermes').write('access.json', { version: 1, current: Buffer.alloc(32).toString('base64'), unanswered: [] });
    await expect(again().open(project.id)).rejects.toThrow(/two copies/);
    server.service.deactivateAgent(agentId as string);
    await server.agent(owner, 'Hermes 2', [project.id]);
    expect((await again('Hermes 2').open(project.id)).id).toBe(project.id);
  });
});

describe('the lock', () => {
  const lock = (): string => path.join(server.directory, 'Hermes', 'x.lock');

  it('lets programs work one after another', async () => {
    const counter = path.join(server.directory, 'counter');
    fs.writeFileSync(counter, '0');
    const module = path.resolve('client/src/store.ts');
    const program = `import { Store } from ${JSON.stringify(module)}; import fs from 'node:fs';
      const store = new Store(${JSON.stringify(path.join(server.directory, 'Hermes'))});
      for (let n = 0; n < 10; n++) await store.exclusively('x', async () => { const v = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')); await new Promise((r) => setTimeout(r, 3)); fs.writeFileSync(${JSON.stringify(counter)}, String(v + 1)); });`;
    const programs = Array.from({ length: 4 }, () => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { stdio: 'ignore' }));
    expect(await Promise.all(programs.map(async (child) => (await once(child, 'exit') as [number])[0]))).toEqual([0, 0, 0, 0]);
    expect(fs.readFileSync(counter, 'utf8')).toBe('40');
    expect(fs.existsSync(lock())).toBe(false);
  });

  it('does not wait for programs that have ended', async () => {
    const child = spawn(process.execPath, ['-e', '']);
    await once(child, 'exit');
    const store = new Store(path.join(server.directory, 'Hermes'));
    const ended = `${String(child.pid)} ${os.hostname()} x`;
    fs.writeFileSync(lock(), ended);
    fs.writeFileSync(`${lock()}.cleaning`, ended);
    expect(await store.exclusively('x', () => Promise.resolve('done'))).toBe('done');
    await expect(store.exclusively('x', () => Promise.reject(new Error('failed')))).rejects.toThrow('failed');
    expect(fs.readdirSync(store.directory).filter((name) => name.includes('.lock'))).toEqual([]);
  });

  it('respects a program in another container, whose number means nothing here', async () => {
    const store = new Store(path.join(server.directory, 'Hermes'));
    fs.writeFileSync(lock(), '999999 other-container x');
    let entered = false;
    const waiting = store.exclusively('x', () => { entered = true; return Promise.resolve(); });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(entered).toBe(false);
    fs.rmSync(lock());
    await waiting;
    expect(entered).toBe(true);
  });

  it('saves nothing for a program that has lost it', async () => {
    const { devices } = server.service;
    const signIn = devices.signIn.bind(devices);
    const file = path.join(server.directory, 'Hermes', 'access.json');
    devices.signIn = (...given): ReturnType<typeof signIn> => { const result = signIn(...given); fs.writeFileSync(`${file}.lock`, '1 other x'); return result; };
    await expect(again().open(project.id)).rejects.toThrow(/Another program has signed in/);
    expect(server.store('Hermes').read('access.json')).toMatchObject({ version: 1 });
    expect(fs.readFileSync(`${file}.lock`, 'utf8')).toBe('1 other x');
    fs.rmSync(`${file}.lock`);
    devices.signIn = signIn;
    await again().open(project.id);
    expect(version()).toBe(2);
  });

  it('is taken over after long enough, even if it cannot be checked', async () => {
    const store = new Store(path.join(server.directory, 'Hermes'), 10);
    fs.writeFileSync(lock(), '999999 other-container x');
    fs.writeFileSync(`${lock()}.cleaning`, '999999 other-container y');
    const since = Date.now();
    expect(await store.exclusively('x', () => Promise.resolve('done'))).toBe('done');
    // Not before the holder has had its time, twice for the lock of the cleaning
    expect(Date.now() - since).toBeGreaterThan(20 * 20);
  });
});

describe('collecting the access', () => {
  it('works although an earlier attempt arrived without an answer', async () => {
    const { e2e } = server.service;
    const claimPairing = e2e.claimPairing.bind(e2e);
    const seen: string[] = [];
    e2e.claimPairing = (id, input): ReturnType<typeof claimPairing> => {
      seen.push('claim');
      // The first one counts already, and arrives once more
      if (seen.length === 1) claimPairing(id, input);
      return claimPairing(id, input);
    };
    const agent = await server.agent(owner, 'Iris', [project.id]);
    expect(seen).toHaveLength(2);
    expect((await agent.open(project.id)).id).toBe(project.id);
  });

  it('gives up if the server refuses every time', async () => {
    let attempts = 0;
    server.service.e2e.claimPairing = (): never => { attempts++; throw new OutdatedClaimError('newer'); };
    await expect(server.agent(owner, 'Iris', [project.id])).rejects.toThrow('newer');
    expect(attempts).toBe(3);
  });
});

it('removes what a crash left behind, but nothing that is being written', () => {
  const directory = path.join(server.directory, 'Hermes');
  const files = [path.join(directory, 'projects', `x.${randomUUID()}.tmp`), path.join(directory, `y.${randomUUID()}.tmp`), path.join(directory, 'foreign.tmp')];
  for (const file of files) fs.writeFileSync(file, 'secret');
  const long = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const file of [files[0], files[2]]) fs.utimesSync(file as string, long, long);
  expect(new Store(directory).requireIdentity().name).toBe('Hermes');
  expect(files.map((file) => fs.existsSync(file))).toEqual([false, true, true]);
});
