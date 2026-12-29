import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { signCard, type Entry } from '../../src/e2e/entry.js';
import { generateKeyPair, keyId } from '../../src/e2e/keys.js';
import { serverAddress } from '../src/api.js';
import { OwnerDoor } from '../src/owner.js';
import { ownerOf, TamperError, Workspace, type Project } from '../src/project.js';
import { projectView, refusedViews } from '../src/view.js';
import { Store } from '../src/store.js';
import { submit } from './forge.js';
import { ADMIN_KEY, TestServer, titles } from './server.js';

let server: TestServer;
let owner: Workspace;
let project: Project;

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', 'About', DEFAULT_COLUMNS);
});
afterEach(() => server.stop());

const isRead = (req: Request): boolean => req.method === 'GET' && req.path.endsWith('/entries');
/** Another start of the same client, so that it reads its copy from the disk. */
const restarted = async (name = 'owner'): Promise<Project> => {
  const store = server.store(name);
  return new Workspace(store.requireIdentity(), store).open(project.id);
};

describe('setting up', () => {
  it('keeps API keys away from readable connections', () => {
    expect(serverAddress('http://localhost:3000/x')).toBe('http://localhost:3000');
    expect(serverAddress('http://[::1]:3000')).toBe('http://[::1]:3000');
    expect(serverAddress('https://board.example/')).toBe('https://board.example');
    for (const wrong of ['http://board.example', 'http://127.0.0.1.example', 'ftp://localhost', 'x']) expect(() => serverAddress(wrong)).toThrow();
  });

  it('happens once and only with the admin key', async () => {
    await expect(OwnerDoor.connect(server.store('second'), server.address, server.fingerprint, 'wrong', () => undefined)).rejects.toThrow(/did not accept/);
    // The server has an owner already: nothing new can be set up, and nothing stays on this computer
    const second = await OwnerDoor.connect(server.store('second'), server.address, server.fingerprint, ADMIN_KEY, () => undefined);
    expect(await second.state()).toMatchObject({ mode: 'locked', passkeys: [] });
    expect(server.store('second').identity()).toBeUndefined();
    expect(() => server.store('second').requireIdentity()).toThrow(/not set up yet/);
    expect(await ownerOf(owner.api)).toEqual(owner.identity.owner);
  });

  it('keeps private files private', () => {
    for (const file of ['identity.json', `projects/${project.id}.chain`]) expect(fs.statSync(path.join(server.directory, 'owner', file)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(server.directory, 'owner')).mode & 0o777).toBe(0o700);
    expect(() => server.store('owner').entries('../identity')).toThrow(/Invalid project id/);
  });
});

describe('working together', () => {
  it('lets simultaneous writers all succeed, each once', async () => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    const theirs = await agent.open(project.id);
    const names = Array.from({ length: 6 }, (_, index) => `T${String(index)}`);
    await Promise.all(names.map((title, index) => (index % 2 === 0 ? project : theirs).createTicket({ title })));
    await Promise.all([project.sync(), theirs.sync()]);
    expect(titles(project).sort()).toEqual(names);
    expect(titles(theirs)).toEqual(titles(project));
  });

  it('writes once when the answer is lost', async () => {
    let cuts = 0;
    server.tamper = (req, answer): unknown => (req.method === 'POST' && cuts++ < 2 ? null : answer);
    await project.createTicket({ title: 'Once' });
    expect(cuts).toBe(3);
    server.tamper = undefined;
    expect(titles(await restarted())).toEqual(['Once']);
  });

  it('gives up without a connection, says what is open, and finds a change that had arrived', async () => {
    server.tamper = (req, answer): unknown => (req.method === 'POST' ? null : answer);
    await project.createTicket({ title: 'Lost answer' });
    let isLost = false;
    server.tamper = (req, answer): unknown => { isLost ||= req.method === 'POST'; return isLost ? null : answer; };
    await expect(project.createTicket({ title: 'Never answered' })).rejects.toThrow(/may have been saved or not/);
    server.tamper = undefined;
    await project.createTicket({ title: 'Next' });
    expect(titles(project)).toEqual(['Lost answer', 'Never answered', 'Next']);
  });

  it('receives entries as events, also after the connection was lost', async () => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    const theirs = await agent.open(project.id);
    const problems: unknown[] = [];
    const seen: number[] = [];
    const forget = theirs.onEntry((entry) => { seen.push(entry.seq); });
    const stop = theirs.follow((problem) => { problems.push(problem); });
    await expect.poll(() => server.requests.filter((request) => request.startsWith('GET') && request.endsWith('/entries')).length, { timeout: 4000 }).toBeGreaterThan(2);
    await project.createTicket({ title: 'Live' });
    await expect.poll(() => titles(theirs)).toEqual(['Live']);
    server.disconnect();
    await project.createTicket({ title: 'Missed' });
    await expect.poll(() => titles(theirs), { timeout: 6000 }).toEqual(['Live', 'Missed']);
    stop();
    forget();
    expect(problems).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  it('gives a new member the old content and a removed one nothing new', async () => {
    await project.createTicket({ title: 'Before' });
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    const theirs = await agent.open(project.id);
    expect(titles(theirs)).toEqual(['Before']);
    const id = await theirs.createTicket({ title: 'Theirs' });
    await theirs.updateTicket(id, { assignee: agent.identity.agentId });
    await project.setMembers([]);
    await project.createTicket({ title: 'After' });
    expect(project.state).toMatchObject({ epoch: 2 });
    expect(project.state.tickets.get(id)?.assignee).toBeNull();
    await expect(theirs.sync()).rejects.toThrow(/not found/);
    expect(await agent.refresh()).toEqual([]);
    expect(titles(await restarted())).toEqual(['Before', 'Theirs', 'After']);
  });

  it('changes only what is different', async () => {
    const id = await project.createTicket({ title: ' Title ', description: 'Text', group: 'web', priority: 'high' });
    const { seq } = project.state.head;
    await project.updateTicket(id, { title: 'Title', description: 'Text', group: 'web', priority: 'high' });
    await project.updateProject({ name: 'Secret', description: 'About' });
    expect(project.state.head.seq).toBe(seq);
    await project.updateTicket(id, { group: '' });
    expect(project.state.tickets.get(id)?.group).toBeNull();
    await expect(project.updateTicket(id, { title: ' ' })).rejects.toThrow(/needs a title/);
    await expect(project.addComment(id, ' ')).rejects.toThrow(/needs a text/);
    await expect(owner.create(' ', '', DEFAULT_COLUMNS)).rejects.toThrow(/needs a name/);
    expect(project.requireTicket(`#${id.slice(0, 8).toUpperCase()}`).id).toBe(id);
    expect(() => project.requireTicket('ffffffff-0000')).toThrow(/not found/);
  });

  it('removes content for good from the local copy too', async () => {
    const id = await project.createTicket({ title: 'Gone' });
    await project.createTicket({ title: 'Stays' });
    const entry = project.entries[1] as Entry;
    const blocks = (): (Buffer | null)[] => server.store('owner').blocks(project.id, { entry });
    expect(blocks()).not.toContain(null);
    await project.deleteTicket(id);
    await project.restoreTicket(id);
    await project.deleteTicket(id);
    await project.purgeTicket(id, project.state.head);
    // Only the head stays, which says that something was there
    expect(blocks().map((data) => data !== null)).toEqual([true, false]);
    expect(titles(await restarted())).toEqual(['Stays']);
    await project.delete();
    await project.restore();
    await project.delete();
    await project.purge(project.state.head);
    expect(await owner.refresh()).toEqual([]);
    expect((await restarted()).state.purged).toBe(true);
  });
});

describe('a malicious member', () => {
  it('cannot stop others with content nobody can decrypt, or that breaks a rule', async () => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    const other = await owner.create('Other', '', DEFAULT_COLUMNS);
    const theirs = await agent.open(project.id);
    const id = await theirs.createTicket({ title: 'Fine' });
    // Signed correctly, encrypted with a wrong key
    await submit(agent, theirs, { changes: [{ head: { kind: 'project.update', objectId: project.id }, content: { name: 'Broken' } }], key: new Uint8Array(32) });
    await theirs.sync();
    await submit(agent, theirs, { changes: [{ head: { kind: 'ticket.update', objectId: id }, content: { column: 'nowhere' } }] });
    const opened = await owner.refresh();
    expect(opened.map((found) => projectView(found).name).sort()).toEqual(['Other', 'Secret']);
    await theirs.sync();
    for (const each of [project, theirs]) {
      expect(titles(each)).toEqual(['Fine']);
      expect(refusedViews(each).map(({ seq, author }) => ({ seq, author }))).toEqual([{ seq: 5, author: 'Hermes' }, { seq: 4, author: 'Hermes' }]);
      expect(each.changesAt(5)).toEqual([]);
    }
    await project.updateTicket(id, { title: 'Goes on' });
    await theirs.sync();
    expect(titles(theirs)).toEqual(['Goes on']);
    expect(other.state.deleted).toBeNull();
  });

  it('cannot make a ticket unreachable with a similar id', async () => {
    const id = await project.createTicket({ title: 'Victim' });
    const similar = `${id}x`;
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.create', objectId: similar }, content: { title: 'Similar', column: 'backlog' } }] });
    await project.sync();
    expect(project.requireTicket(id).id).toBe(id);
    expect(project.requireTicket(similar).id).toBe(similar);
    expect(() => project.requireTicket(id.slice(0, 8))).toThrow(/not found/);
    expect(project.findTicket(id).id).toBe(id);
  });

  it('cannot get what was meant for another ticket by choosing the beginning of its id', async () => {
    const id = await project.createTicket({ title: 'Victim' });
    await submit(owner, project, { changes: [{ head: { kind: 'ticket.create', objectId: id.slice(0, 13).replace(/-$/, '') }, content: { title: 'Trap', column: 'backlog' } }] });
    await project.sync();
    expect(() => project.findTicket(id.slice(0, 13))).toThrow(/Several tickets begin with/);
    expect(project.findTicket(id).id).toBe(id);
  });
});

it('opens the other projects when one fails', async () => {
  const other = await owner.create('Other', '', DEFAULT_COLUMNS);
  const file = path.join(server.directory, 'owner/projects', `${project.id}.chain`);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, [JSON.stringify({ ...JSON.parse(lines[0] as string), time: 1 }), ...lines.slice(1)].join('\n'));
  const store = server.store('owner');
  const again = new Workspace(store.requireIdentity(), store);
  expect((await again.refresh()).map(({ id }) => id)).toEqual([other.id]);
  expect(again.problems.get(project.id)?.message).toMatch(/local copy .* is damaged/);
});

describe('a server that cannot be trusted', () => {
  /** Every manipulation: a new client and a running one refuse it and write nothing. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const manipulations: [string, (answer: any) => unknown][] = [
    ['drops the last entry', (answer): unknown => ({ ...answer, entries: answer.entries.slice(0, -1) })],
    ['drops an entry in between', (answer): unknown => ({ ...answer, entries: answer.entries.filter((stored: { entry: { seq: number } }) => stored.entry.seq !== 3) })],
    ['exchanges the order', (answer): unknown => ({ ...answer, entries: [...answer.entries].reverse() })],
    ['hides content', (answer): unknown => ({ ...answer, entries: answer.entries.map((stored: object) => ({ ...stored, blocks: [null, null] })) })],
    ['changes the content', (answer): unknown => { answer.entries.at(-1).blocks[1][100] ^= 1; return answer; }],
    ['exchanges two blocks', (answer): unknown => { answer.entries.at(-1).blocks.reverse(); return answer; }],
    ['changes the time', (answer): unknown => { answer.entries.at(-1).entry.time += 1; return answer; }],
    ['sends something else', (answer): unknown => { answer.entries.at(-1).entry = { seq: 9 }; return answer; }],
  ];

  it.each(manipulations)('is caught when it %s', async (_name, manipulate) => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    const theirs = await agent.open(project.id);
    await project.createTicket({ title: 'One' });
    await project.createTicket({ title: 'Two' });
    const before = theirs.state.head;
    const writes = server.requests.filter((request) => request.startsWith('POST')).length;
    server.tamper = (req, answer): unknown => (isRead(req) ? manipulate(answer) : answer);
    await expect(theirs.sync()).rejects.toThrow(TamperError);
    await expect(theirs.createTicket({ title: 'x' })).rejects.toThrow(TamperError);
    expect(server.requests.filter((request) => request.startsWith('POST'))).toHaveLength(writes);
    expect(theirs.state.head.seq).toBeGreaterThanOrEqual(before.seq);
    // Nothing of it got into the copy: with an honest server everything is fine again
    server.tamper = undefined;
    expect(titles(await restarted('Hermes'))).toEqual(['One', 'Two']);
  });

  it('is caught when it turns back or forks the project', async () => {
    await project.createTicket({ title: 'One' });
    server.tamper = (req, answer): unknown => (isRead(req) ? { entries: [], keys: [], head: { seq: 1, hash: 'a'.repeat(64) } } : answer);
    await expect(project.sync()).rejects.toThrow(/no longer has the last known entry/);
    server.tamper = (req, answer): unknown => (isRead(req) ? { ...answer as object, head: { ...project.state.head, hash: 'a'.repeat(64) } } : answer);
    await expect(restarted()).rejects.toThrow(/no longer has the last known entry/);
    server.tamper = (req, answer): unknown => (req.path.endsWith('/projects') ? [] : answer);
    await expect(owner.refresh()).rejects.toThrow(/no longer lists the project/);
  });

  it('is caught when it slips in a project key', async () => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => { if (isRead(req)) answer.keys[0].ct = 'AAAA'; return answer; };
    await expect(agent.open(project.id)).rejects.toThrow(/key the owner did not sign/);
  });

  it('is caught when it holds back a project key', async () => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => (isRead(req) ? { ...answer, keys: [] } : answer);
    await expect(agent.open(project.id)).rejects.toThrow(/holds back a project key/);
    // The owner already has it, and does not depend on the server for it
    expect(projectView(await restarted()).name).toBe('Secret');
    owner.store.remove(`projects/${project.id}.keys.json`);
    await expect(restarted()).rejects.toThrow(/holds back a project key/);
    server.tamper = undefined;
    expect(projectView(await agent.open(project.id)).name).toBe('Secret');
  });

  it('cannot put itself in the place of the owner', async () => {
    const agent = await server.agent(owner, 'Hermes', [project.id]);
    const other = await new TestServer().start();
    try {
      const attacker = await other.owner();
      const fake = await attacker.create('Fake', '', DEFAULT_COLUMNS);
      const identity = { ...agent.identity, server: other.address, owner: agent.identity.owner };
      other.service.e2e.canRead = (): boolean => true;
      // Already refused by its key. Even with the right one it cannot invent an owner
      await expect(new Workspace({ ...identity, role: 'owner', credential: attacker.identity.credential }, other.store('victim')).open(fake.id)).rejects.toThrow(/not the server this client was set up with/);
      const victim = new Workspace({ ...{ ...identity, role: 'owner', credential: attacker.identity.credential }, serverKey: keyId(other.service.e2e.serverKeys().publicKeys) }, other.store('victim'));
      await expect(victim.open(fake.id)).rejects.toThrow(TamperError);
    } finally {
      await other.stop();
    }
    await expect(agent.create('x', '', DEFAULT_COLUMNS)).rejects.toThrow(/Only the owner/);
    expect(generateKeyPair().publicKeys).not.toEqual(owner.identity.owner);
  });
});

describe('the local copy', () => {
  it('survives an interruption while writing', async () => {
    await project.createTicket({ title: 'One' });
    const file = path.join(server.directory, 'owner/projects', `${project.id}.chain`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -20));
    const again = await restarted();
    expect(titles(again)).toEqual(['One']);
    await again.createTicket({ title: 'Two' });
    expect(server.store('owner').entries(project.id).map(({ seq }) => seq)).toEqual([1, 2, 3]);
  });

  it('is shared by several clients of one computer', async () => {
    const second = await restarted();
    await Promise.all(['A', 'B', 'C', 'D'].map((title, index) => (index % 2 === 0 ? project : second).createTicket({ title })));
    expect(server.store('owner').entries(project.id).map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('takes over a lock that a crash left behind', async () => {
    const lock = path.join(server.directory, 'owner/projects', `${project.id}.chain.lock`);
    const { pid } = spawnSync(process.execPath, ['--version']);
    fs.writeFileSync(lock, `${String(pid)} ${os.hostname()} x`);
    await project.createTicket({ title: 'One' });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('says which lock it cannot read instead of waiting forever', async () => {
    const store = server.store('locked');
    const lock = path.join(store.directory, 'projects', `${project.id}.chain.lock`);
    fs.mkdirSync(lock);
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    try {
      expect(() => { store.append(project.id, []); }).toThrow(/Cannot read .*lock/);
    } finally {
      wait.mockRestore();
    }
    fs.mkdirSync(path.join(store.directory, 'x.lock'));
    await expect(new Store(store.directory, 1).exclusively('x', () => Promise.resolve())).rejects.toThrow(/Cannot read .*lock/);
  });

  it('does not write twice after another program has taken over, because this one was stopped for long', async () => {
    await project.createTicket({ title: 'One' });
    await project.createTicket({ title: 'Two' });
    const all = server.store('owner').entries(project.id);
    const store = server.store('sleeper');
    const file = path.join(store.directory, 'projects', `${project.id}.chain`);
    const other = `${String(process.pid)} ${os.hostname()} other`;
    const append = fs.appendFileSync;
    const stopped = vi.spyOn(fs, 'appendFileSync').mockImplementationOnce((...given) => {
      append(...given);
      // Stopped after the first line: the other one takes the lock over and writes the rest
      fs.writeFileSync(`${file}.lock`, other);
      append(file, all.slice(1).map((each) => `${JSON.stringify(each)}\n`).join(''));
      vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => { fs.rmSync(`${file}.lock`); return 'timed-out'; });
    });
    try {
      store.append(project.id, all.map((entry) => ({ entry, blocks: entry.blocks.map(() => null) })));
    } finally {
      stopped.mockRestore();
      vi.restoreAllMocks();
    }
    expect(store.entries(project.id).map(({ seq }) => seq)).toEqual([1, 2, 3]);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });

  it('reports a damaged file instead of ignoring it', () => {
    fs.writeFileSync(path.join(server.directory, 'owner/identity.json'), '{');
    expect(() => server.store('owner').identity()).toThrow();
  });
});

describe('what the server can read', () => {
  it('has no group, priority, column, kind of work or title in it', async () => {
    const base = await project.createTicket({ title: 'Base-title' });
    const id = await project.createTicket({ title: 'Secret-title', group: 'geheime-gruppe', priority: 'critical', workType: 'judgment', blockedReason: 'Secret-reason', dependsOn: [base] });
    await project.updateTicket(id, { group: 'andere-gruppe', priority: 'high' });
    await project.addComment(id, 'Secret-comment');
    await project.updateProject({ columns: [...DEFAULT_COLUMNS, { id: 'secret-column', title: 'Secret-column', instruction: 'Secret-instruction' }] });
    const { db } = server.db as unknown as { db: { prepare: (sql: string) => { all: () => Record<string, unknown>[] } } };
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => String(name));
    const contentOf = (table: string): string => db.prepare(`SELECT * FROM "${table}"`).all().flatMap((row) => Object.values(row)).map((value) => (Buffer.isBuffer(value) ? value.toString('latin1') : String(value))).join('\n');
    const sealed = tables.filter((name) => name.startsWith('sealed_')).map(contentOf).join('\n');
    expect(sealed).toContain(project.id);
    for (const hidden of ['critical', 'judgment', 'ticket.create', 'comment.create', id, base]) expect(sealed).not.toContain(hidden);
    const everything = tables.map(contentOf).join('\n');
    for (const hidden of ['geheime-gruppe', 'andere-gruppe', 'secret-column', 'Secret-', 'Base-title', 'About']) expect(everything).not.toContain(hidden);
    // Neither does the number of blocks tell what it was
    expect(new Set(project.entries.slice(1, 5).map(({ blocks }) => blocks.length)).size).toBe(1);
  });
});

describe('a project with another format', () => {
  const named = async (name: string, changed: object): Promise<Error | undefined> => {
    server.tamper = (req, answer): unknown => (req.method === 'GET' && req.originalUrl === '/api/e2e/projects' ? (answer as object[]).map((each) => ({ ...each, ...changed })) : answer);
    const store = server.store(name);
    const workspace = new Workspace(owner.identity, store);
    await workspace.refresh();
    return workspace.problems.get(project.id);
  };

  it('needs an update only if the owner has signed that', async () => {
    const card = signCard(project.id, owner.identity.keys, 3);
    const newer = await named('new', { format: 3, card });
    expect(newer).toMatchObject({ format: 3, isConfirmed: true });
    expect(newer?.message).toBe('This project uses format 3. Update agentboard-client');
    const wrong = [
      undefined, null, {}, 'x', project.entries[0]?.admin?.card, { ...card, format: 4 }, signCard(randomUUID(), owner.identity.keys, 3), signCard(project.id, generateKeyPair(), 3), signCard(project.id, owner.identity.keys, 4),
    ];
    for (const each of wrong) {
      const problem = await named('new', { format: 3, card: each });
      expect(problem).toMatchObject({ format: 3, isConfirmed: false });
      expect(problem?.message).toMatch(/nothing confirms it/);
    }
    // Nothing of it was opened or kept
    expect(server.store('new').projectIds()).toEqual([]);
  });

  it('is not opened if it is older or no format at all', async () => {
    for (const format of [1, 0, -1, 2.5, '2', null, undefined]) expect((await named('new', { format }))?.message).toMatch(/early version of the encryption.*not supported/);
  });

  it('cannot be one that this computer knows, whatever is signed', async () => {
    for (const format of [1, 3]) {
      const problem = await named('owner', { format, card: signCard(project.id, owner.identity.keys, format) });
      expect(problem).toBeInstanceOf(TamperError);
      expect(problem?.message).toMatch(/names another format/);
    }
    server.tamper = undefined;
    expect((await owner.refresh()).map(({ id }) => id)).toEqual([project.id]);
  });
});
