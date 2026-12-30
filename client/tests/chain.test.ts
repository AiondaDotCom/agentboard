import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { blockHash } from '../../src/e2e/block.js';
import { signEntry } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { generateKeyPair } from '../../src/e2e/keys.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { Chain, parseStored } from '../src/chain.js';
import type { Project, Workspace } from '../src/project.js';
import { forged, keyOf } from './forge.js';
import { storedIn } from './losing.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let project: Project;
let ticket: string;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Shop', '', DEFAULT_COLUMNS);
  ticket = await project.createTicket({ title: 'T' });
  await project.addComment(ticket, 'C');
});
afterEach(() => server.stop());

const start = (identity = owner.identity): Chain => Chain.start(project.id, identity);

it('an entry from outside has exactly the blocks that were signed, or says which are missing', () => {
  const [stored] = storedIn(owner.store, project.id) as [StoredEntry];
  const [first, ...rest] = stored.blocks as Buffer[];
  expect(parseStored(stored)).toEqual(stored);
  expect(parseStored({ ...stored, blocks: stored.blocks.map(() => null) }).blocks.every((data) => data === null)).toBe(true);
  for (const blocks of [undefined, 'x', [], rest, [...rest, first], ['text', ...rest], [Buffer.alloc(first?.length ?? 0), ...rest]]) {
    expect(() => parseStored({ ...stored, blocks })).toThrow(/not the ones that were signed/);
  }
  for (const given of [null, undefined, {}, { entry: {}, blocks: [] }]) expect(() => parseStored(given)).toThrow();
});

it('checks entries one by one, never changes, and names the first one that is not valid', () => {
  const [first, second, third] = project.entries as [Project['entries'][number], Project['entries'][number], Project['entries'][number]];
  const chain = start().with([first]);
  const broken = { ...second, time: second.time + 1 };
  const { chain: reached, problem } = chain.extended([broken, third]);
  expect([reached.entries, problem?.entry]).toEqual([[first], broken]);
  expect(() => chain.with([broken])).toThrow(/Signature/);
  expect(() => chain.with([broken], ({ seq }) => { throw new Error(`Refused at ${String(seq)}`); })).toThrow('Refused at 2');
  const whole = chain.with([second, third]);
  expect([chain.entries.length, whole.entries.length]).toEqual([1, 3]);
  expect(whole.head).toEqual(project.state.head);
  expect(start().head).toEqual({ seq: 0, hash: '' });
});

it('knows the place of each block, also after going back', () => {
  const chain = start().with(project.entries);
  const [second, third] = [1, 2].map((index) => project.entries[index]?.blocks[1]?.id as string) as [string, string];
  expect([chain.placeOf(second), chain.placeOf(third)]).toEqual([{ seq: 2, index: 1 }, { seq: 3, index: 1 }]);
  const before = chain.until(2);
  expect([before.placeOf(second), before.placeOf(third)]).toEqual([{ seq: 2, index: 1 }, undefined]);
  expect(before.head.hash).toBe(project.entries[2]?.prev);
  expect(chain.until(3)).toBe(chain);
});

it('refuses a block that was used before', () => {
  const chain = start().with(project.entries);
  const again = forged(owner, project, { changes: [{ head: { kind: 'comment.create', objectId: randomUUID(), parentId: ticket }, content: { body: 'x' } }] });
  expect(chain.extended([again.entry]).problem).toBeUndefined();
  const next = chain.with([again.entry]);
  const repeated = forged(owner, project, { head: next.head });
  expect(next.extended([{ ...repeated.entry, blocks: again.entry.blocks }]).problem).toBeDefined();
});

it('explains a missing block only by a decision of the owner', async () => {
  const block = project.entries[1]?.blocks[1]?.id as string;
  expect(start().with(project.entries).isExplained(block)).toBe(false);
  await project.deleteTicket(ticket);
  await project.purgeTicket(ticket, project.state.head);
  const chain = start().with(project.entries);
  expect([chain.isExplained(block), chain.isExplained(project.entries[0]?.blocks[0]?.id as string)]).toEqual([true, false]);
  await project.delete();
  await project.purge(project.state.deleted as { seq: number; hash: string });
  expect(start().with(project.entries).isExplained(project.entries[0]?.blocks[0]?.id as string)).toBe(true);
});

it('says that it still belongs to a former key of the owner', () => {
  const next = generateKeyPair();
  const chain = start({ ...owner.identity, owner: next.publicKeys, former: [owner.identity.owner] }).with(project.entries);
  expect([chain.isOutdated, start().with(project.entries).isOutdated]).toEqual([true, false]);
});

it('opens the entries from one on, with the state after each', () => {
  const chain = start().with(project.entries);
  const steps = chain.steps((entry) => owner.store.blocks(project.id, { entry }), new Map([[1, keyOf(project)]]), 1);
  expect(steps.map(({ entry, access, content }) => [entry.seq, access.head.seq, content !== 'gone' && 'changes' in content])).toEqual([[2, 2, true], [3, 3, true]]);
  expect(chain.steps(() => [], new Map()).map(({ content }) => content)).toEqual(['gone', 'gone', 'gone']);
});

it('refuses content that is no whole block, although it is the one that was signed', () => {
  const head = { seq: 0, hash: '' };
  const [first] = storedIn(owner.store, project.id) as [StoredEntry];
  const blocks = [Buffer.from('a'), Buffer.from('b')];
  const { projectId, epoch, time, operationId, admin } = first.entry;
  const entry = signEntry(head, { projectId, epoch, time, operationId, blocks: blocks.map((data, index) => ({ id: String(index).repeat(64), hash: blockHash(data) })), ...(admin === undefined ? {} : { admin }) }, owner.identity.keys);
  expect(() => parseStored({ entry, blocks })).toThrow(/not the ones that were signed/);
  expect(parseStored({ entry, blocks: [null, null] }).blocks).toEqual([null, null]);
});

it('refuses the same operation twice, as the server does, also after going back', () => {
  const chain = start().with(project.entries);
  const next = forged(owner, project, { changes: [{ head: { kind: 'comment.create', objectId: randomUUID(), parentId: ticket }, content: { body: 'x' } }] }).entry;
  const { projectId, epoch, time, blocks } = next;
  const twice = signEntry(chain.head, { projectId, epoch, time, blocks, operationId: project.entries[2]?.operationId as string }, owner.identity.keys);
  expect(chain.extended([twice])).toMatchObject({ problem: { error: expect.objectContaining({ message: 'An operation is there twice' }) as unknown } });
  const before = chain.until(2);
  const again = signEntry(before.head, { projectId, epoch, time, blocks, operationId: twice.operationId }, owner.identity.keys);
  expect(before.extended([again]).problem).toBeUndefined();
});
