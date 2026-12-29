import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stateChanges } from '../../src/e2e/history.js';
import { pack } from '../../src/e2e/payload.js';
import { newKey } from '../../src/e2e/cipher.js';
import { BLOCK_CAPACITY, MAX_BLOCKS, paddedCount } from '../../src/e2e/block.js';
import type { BoardState } from '../../src/e2e/board.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import type { Project, Workspace } from '../src/project.js';
import { blocksOf, isFull, isGrowing, isTooMuch } from '../../src/e2e/size.js';
import { checkSize, MAX_TEXT } from '../src/size.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let project: Project;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Shop', '', DEFAULT_COLUMNS);
});
afterEach(() => server.stop());

/** The same ticket so many times. */
const boardWith = (count: number, description = ''): BoardState => {
  const [ticket] = [...project.state.tickets.values()];
  const ids = Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  return { ...project.state, usedIds: new Set(ids), tickets: new Map(ids.map((id) => [id, { ...ticket as NonNullable<typeof ticket>, id, texts: { title: 'T', description } }])) };
};

describe('the size of a board', () => {
  it('is at least what it needs once it is written down', async () => {
    await project.createTicket({ title: 'T' });
    for (const board of [boardWith(1), boardWith(300), boardWith(40, 'x'.repeat(3 * BLOCK_CAPACITY))]) {
      const real = pack(stateChanges(board), { projectId: project.id, epoch: 1 }, newKey()).length;
      expect(paddedCount(blocksOf(board))).toBe(real);
    }
  });

  it('stops new content before nobody could finish a restore any more, but not moving and deleting', async () => {
    const id = await project.createTicket({ title: 'T' });
    const { state } = project;
    const full = boardWith(7850);
    expect(isFull(state, full, [{ kind: 'ticket.create', objectId: id }])).toBe(true);
    expect(isFull(state, full, [{ kind: 'ticket.update', objectId: id, content: { column: 'done' } }])).toBe(true);
    // Room for work with what is there
    expect(isFull(state, boardWith(7400), [{ kind: 'ticket.update', objectId: id, content: { column: 'done' } }])).toBe(false);
    expect(isTooMuch([...full.tickets.values()])).toBe(true);
    expect(isTooMuch([...state.tickets.values()])).toBe(false);
    (project as unknown as { current: BoardState }).current = { ...state, tickets: new Map([...state.tickets, ...full.tickets]) };
    await expect(project.createTicket({ title: 'One more' })).rejects.toThrow(/This project is full/);
    await project.updateTicket(id, { column: 'done' });
    await project.deleteTicket(id);
    expect(project.entries).toHaveLength(4);
  });

  it('counts only what adds something', () => {
    const change = (kind: string, content?: Record<string, unknown>): boolean => isGrowing([{ kind, ...(content === undefined ? {} : { content }) }]);
    expect([change('ticket.create', {}), change('ticket.update', { title: 'x' }), change('comment.create', {})]).toEqual([true, true, true]);
    expect([change('ticket.update', { column: 'done' }), change('ticket.delete'), change('ticket.restore')]).toEqual([false, false, false]);
  });
});

describe('the size of a change', () => {
  it('is limited like in projects without encryption', async () => {
    await expect(project.createTicket({ title: 'T', description: 'x'.repeat(MAX_TEXT + 1) })).rejects.toThrow(/at most 12 MB of text/);
    expect(project.entries).toHaveLength(1);
  });

  it('is checked before anything is encrypted', () => {
    const large = [{ head: { kind: 'draft.save' }, file: new Uint8Array(MAX_BLOCKS * BLOCK_CAPACITY) }];
    expect(() => { checkSize(large, true, false); }).toThrow(/too large for one entry/);
    expect(() => { checkSize(large, false, true); }).toThrow(/too large to be written down/);
    expect(() => { checkSize([{ head: { kind: 'draft.save' }, file: new Uint8Array(BLOCK_CAPACITY) }], true, false); }).not.toThrow();
  });
});
