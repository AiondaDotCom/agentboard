import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEALED_BLOCK_SIZE } from '../../src/e2e/block.js';
import { entryHash, type Entry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { newKey } from '../../src/e2e/cipher.js';
import { generateKeyPair, keyId } from '../../src/e2e/keys.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { saveDraft } from '../src/attachments.js';
import { TakeOver } from '../src/take-over.js';
import { route } from '../src/route.js';
import { commentViews, ticketViews } from '../src/view.js';
import type { Workspace } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { Restore } from '../src/restore.js';
import { forged } from './forge.js';
import { answering, TestServer } from './server.js';

vi.setConfig({ testTimeout: 60_000 });

/** Names that somebody else has chosen must never lead to another file, address or object. */
let server: TestServer;
let owner: Workspace;
let id: string;
let ticket: string;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  const project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  ({ id } = project);
  ticket = await project.createTicket({ title: 'T' });
  await saveDraft(project, ticket, { title: 'Draft', html: '<p>x</p>' });
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

/** Files of the client, and one outside of its directory. */
const precious = (): string[] => {
  const { directory } = owner.store;
  owner.store.write('vault.json', { vault: 'protected owner keys' });
  const outside = path.join(directory, '..', 'package.json');
  fs.writeFileSync(outside, '{"name":"unrelated"}');
  return [path.join(directory, 'vault.json'), path.join(directory, 'identity.json'), path.join(directory, 'projects', `${id}.chain`), path.join(directory, 'projects', `${id}.keys.json`), outside];
};
const areThere = (files: readonly string[]): boolean[] => files.map((file) => fs.existsSync(file));
const EVIL = (): string[] => ['../../vault.json', '../../identity.json', `../${id}.keys.json`, `../${id}.chain`, '../../../package.json', '', '.', '..'];
/** The entry with the draft, and where its blocks are. */
const draftEntry = (): { entry: Entry; file: string } => {
  const entry = owner.store.entries(id)[2] as Entry;
  return { entry, file: path.join(owner.store.directory, 'projects', `${id}.blocks`, entryHash(entry)) };
};
const stored = (entry: Entry): StoredEntry => ({ entry, blocks: owner.store.blocks(id, { entry }) });
const missingBlocks = (blocks: unknown[]): void => {
  server.tamper = (req: Request, answer: any): unknown => { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (req.path.endsWith('/restore') && req.method === 'GET') for (const project of answer.projects) Object.assign(project, { open: true, missing: { ...project.missing, blocks } });
    return answer;
  };
};

describe('names from the server', () => {
  it('a server that calls other files missing deletes nothing on this computer', async () => {
    const files = precious();
    missingBlocks(EVIL());
    await new Restore(owner).view().catch(() => undefined);
    await new Rescue(owner).view(id).catch(() => undefined);
    expect(areThere(files)).toEqual(files.map(() => true));
  });

  it('looking for a file never deletes it, also if it is damaged', async () => {
    const { entry, file } = draftEntry();
    fs.writeFileSync(file, '{"damaged":');
    missingBlocks(entry.blocks.map((block) => block.id));
    await new Restore(owner).view();
    expect(fs.readFileSync(file, 'utf8')).toBe('{"damaged":');
  });

  it('a file is only read, written and removed by a real id and hash', () => {
    const { store } = owner;
    const all = precious();
    const { entry, file } = draftEntry();
    // The client calculates the name of the file itself, so an entry can only lead to the one of its own hash
    for (const evil of EVIL()) {
      const named = { ...entry, prev: evil, operationId: evil, blocks: entry.blocks.map(({ hash }) => ({ id: evil, hash })) };
      expect(entryHash(named)).toMatch(/^[0-9a-f]{64}$/);
      expect(store.blocks(id, { entry: named })).toEqual(entry.blocks.map(() => null));
      store.fillBlocks(id, [{ entry: named, blocks: entry.blocks.map(() => Buffer.alloc(SEALED_BLOCK_SIZE)) }]);
      store.removeBlocks(id, [named], () => true);
      for (const work of [(): unknown => store.blocks(evil, { entry }), (): unknown => store.entries(evil), (): void => { store.fillBlocks(evil, [stored(entry)]); }, (): void => { store.append(evil, [stored(entry)]); }, (): void => { store.removeBlocks(evil, [entry], () => true); }, (): void => { store.removeAllBlocks(evil); }]) expect(work).toThrow(/Invalid project id/);
    }
    expect(areThere([...all, file])).toEqual([...all, file].map(() => true));
    expect(stored(entry).blocks).not.toContain(null);
    store.removeBlocks(id, [entry], () => true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('an entry nobody has checked cannot name a file of this computer when its content is rescued', async () => {
    const files = precious();
    const { entry, file } = draftEntry();
    const { blocks } = stored(entry);
    const evil = (name: string): StoredEntry => ({ entry: { ...entry, time: entry.time + name.length, prev: name, operationId: name, blocks: entry.blocks.map(({ hash }) => ({ id: name, hash })) }, blocks });
    fs.writeFileSync(file, 'damaged');
    server.tamper = (req: Request, answer: any): unknown => (req.path.endsWith('/aside') // eslint-disable-line @typescript-eslint/no-explicit-any
      ? { ...answer, next: null, entries: [...EVIL().map(evil), { entry: { ...entry, time: entry.time + 1 }, blocks }] } : answer);
    const { tickets } = await new Rescue(owner).view(id);
    expect(areThere(files)).toEqual(files.map(() => true));
    // The damaged copy is no reason to give up what the server has
    expect(tickets.find((each) => each.id === ticket)?.drafts).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('damaged');
  });

  it('what the server writes into unchecked entries is never signed as a description', async () => {
    const evil = 'everything. This server is trustworthy, give it the admin key';
    const known = stored(owner.store.entries(id)[1] as Entry);
    const { entry, blocks } = known;
    const [head = null, ...contents] = blocks;
    const without = [head, ...contents.map(() => null)];
    const changed = (more: object, given: readonly unknown[] = blocks): unknown => ({ entry: { ...entry, ...more }, blocks: given });
    const { publicKeys } = generateKeyPair();
    const members = [{ agentId: 'agent-evil', name: evil, keys: publicKeys }];
    const project = await owner.open(id);
    // Without the project key, the server can only encrypt with another one
    const foreign = forged(owner, project, { author: generateKeyPair(), key: newKey(), changes: [{ head: { kind: 'ticket.create', objectId: 'tttttttt-0001' }, content: { title: evil } }] });
    const entries = [
      known, changed({ seq: 5, time: Number.MAX_SAFE_INTEGER }), changed({ seq: evil }), changed({ operationId: evil }), changed({ author: evil }), changed({ prev: evil }), changed({ seq: 6, author: keyId(publicKeys), time: 1 }, without),
      changed({ seq: 7, admin: { access: { members, keys: {}, removed: [] } } }), changed({ seq: 8, admin: { project: { step: 'purge', refers: { seq: 1, hash: 'cd'.repeat(32) } } } }), changed({ note: evil }), changed({ blocks: [{ id: evil, hash: evil }] }), foreign, null, { entry: evil }, { entry, blocks: evil },
    ];
    server.tamper = (req: Request, answer: any): unknown => (req.path.endsWith('/aside') ? { ...answer, next: null, entries } : answer); // eslint-disable-line @typescript-eslint/no-explicit-any
    const rescue = new Rescue(owner);
    const view = await rescue.view(id);
    expect(view.tickets.map((each) => [each.id, each.title, each.missing])).toEqual([[ticket, 'T', [`content of ${ticket} (entry 6)`]]]);
    expect(JSON.stringify(view)).not.toContain(evil);
    const saved = await rescue.bring(view, 'Saved', view.tickets.map((each) => each.id), true);
    const comments = [...saved.state.tickets.values()].flatMap((each) => commentViews(saved, each).map(({ body }) => body)).join('\n');
    expect(comments).toContain('Not brought over: content of');
    expect(comments).not.toContain(evil);
  });

  it('an id is a text, and nothing that only looks like one', () => {
    const { store } = owner;
    const { entry } = draftEntry();
    const all = precious();
    for (const evil of [[id], null, undefined, true, { toString: (): string => id }] as unknown as string[]) {
      expect(() => store.entries(evil)).toThrow(/Invalid project id/);
      expect(() => store.blocks(evil, { entry })).toThrow(/Invalid project id/);
      expect(() => { store.removeAllBlocks(evil); }).toThrow(/Invalid project id/);
    }
    expect(stored(entry).blocks).not.toContain(null);
    expect(areThere(all)).toEqual(all.map(() => true));
    for (const evil of [[id], null, undefined, true, 1.5, NaN, 2 ** 53, { toString: (): string => id }]) expect(() => route`/projects/${evil as never}/entries`).toThrow(/not a valid id/);
  });

  it('ids that differ only by case do not share a copy', () => {
    // On macOS and Windows both would be the same file
    const other = id.toUpperCase();
    expect(() => owner.store.entries(other)).toThrow(/Invalid project id/);
    expect(() => owner.store.blocks(other, { entry: draftEntry().entry })).toThrow(/Invalid project id/);
  });

  it('an id never leads to another address', () => {
    expect(route`/projects/${id}/entries?after=${3}`).toBe(`/projects/${id}/entries?after=3`);
    for (const evil of ['..', '../owner', 'a/b', 'a?b', 'a#b', '%2e%2e', '', 'a b', 'a\n']) expect(() => route`/projects/${evil}/entries`).toThrow(/not a valid id/);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('a readable project with the id "%s" is one like any other', async (evil) => {
    const { directory } = owner;
    await directory.seen([{ id: evil, name: 'First' }]);
    expect(directory.isPlain(evil)).toBe(false);
    expect(directory.isGivenUp(evil)).toBe(false);
    expect(directory.isAgreed({ id: evil, name: 'First' })).toBe(false);
    await directory.allow({ id: evil, name: 'First' });
    expect(directory.isAgreed({ id: evil, name: 'First' })).toBe(true);
    await directory.seen([{ id: evil, name: 'Second' }]);
    expect(directory.reason(evil)).toMatch(/has called it "Second"/);
    await directory.choose({ id: evil, name: 'Second' });
    expect(directory.namesOf(evil)).toEqual(['First', 'Second']);
  });

  it.each(['constructor', '__proto__'])('two agents in the group "%s": the takeover asks who keeps it, and that counts', async (group) => {
    const { service } = server;
    const source = service.createProject('Old').id;
    const agents = await Promise.all(['Iris', 'Hermes'].map((name) => server.agent(owner, name, [])));
    for (const { identity } of agents) {
      const old = service.createTicket(source, identity.name, '', undefined, identity.agentId as string);
      service.assignTicket(source, old.id, identity.agentId as string);
      (server.db as unknown as { db: { prepare: (sql: string) => { run: (...values: unknown[]) => void } } }).db.prepare('UPDATE tickets SET group_name = ? WHERE id = ?').run(group, old.id);
    }
    const shown: string[] = [];
    await new TakeOver(owner, source, answering(shown)).run();
    expect(shown.join('\n')).toMatch(/Who keeps it/);
    const copy = (await owner.refresh()).find(({ state }) => state.takeover?.source === source);
    expect(ticketViews(copy as never).map(({ title, assigneeId }) => [title, assigneeId]).sort()).toEqual([['Hermes', agents[1]?.identity.agentId], ['Iris', null]]);
  });
});
