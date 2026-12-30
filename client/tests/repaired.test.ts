import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { titleField, type BoardState } from '../../src/e2e/board.js';
import { buildBoard, type Step } from '../../src/e2e/history.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import type { Project, Workspace } from '../src/project.js';
import { recovering, repaired } from '../src/repaired.js';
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

const here = (): number => project.state.head.seq;
/** What the owner can still save if nobody can read these entries any more. */
const without = (...lost: readonly number[]): BoardState => {
  const { steps } = project as unknown as { steps: readonly Step[] };
  return buildBoard(project.id, owner.identity.owner, steps.map((step) => (lost.includes(step.entry.seq) ? { ...step, content: 'gone' } : step)), recovering(project.state.removed));
};
const written = (board: BoardState): BoardState => repaired(board, board.members, new Set(), owner.identity.keys);

describe('what is saved behind a loss', () => {
  it('is the same board if nothing is lost, and what did not count stays out', async () => {
    const ticket = await project.createTicket({ title: 'T' });
    await project.addComment(ticket, 'C');
    expect(without()).toEqual(project.state);
    expect(written(without())).toEqual(project.state);
  });

  it('is every later ticket, also without the start of the project and its columns', async () => {
    const ticket = await project.createTicket({ title: 'T' });
    const { columns, tickets, texts } = without(1);
    expect(columns).toEqual(DEFAULT_COLUMNS.map(({ id }) => id));
    expect(tickets.get(ticket)).toEqual(project.state.tickets.get(ticket));
    expect(texts).toMatchObject({ name: project.id, [titleField('done')]: 'Done' });
    await project.updateProject({ name: 'New name', columns: [{ id: 'first', title: 'First' }, ...DEFAULT_COLUMNS] });
    expect(without(1)).toMatchObject({ columns: ['first', ...columns], texts: { name: 'New name', [titleField('first')]: 'First' } });
    // Not even a ticket says anything
    expect(written(without(1, 2, 3)).columns).toEqual(columns);
  });

  it('is a ticket in a column whose beginning is gone, and the last column stays the last one', async () => {
    await project.updateProject({ columns: [...DEFAULT_COLUMNS.slice(0, -1), { id: 'extra', title: 'Extra' }, ...DEFAULT_COLUMNS.slice(-1)] });
    const lost = here();
    const ticket = await project.createTicket({ title: 'T', column: 'extra' });
    const board = without(lost);
    expect(board.tickets.get(ticket)?.column).toBe('extra');
    expect(board.columns.slice(-2)).toEqual(['extra', 'done']);
    expect(board.texts[titleField('extra')]).toBe('extra');
  });

  it('is what was written about a ticket whose beginning is gone', async () => {
    const ticket = await project.createTicket({ title: 'T' });
    const lost = here();
    const other = await project.createTicket({ title: 'Other', dependsOn: [ticket] });
    await project.addComment(ticket, 'C');
    await project.updateTicket(ticket, { priority: 'high' });
    const board = without(lost);
    expect(board.refused.size).toBe(0);
    expect(board.tickets.get(ticket)).toMatchObject({ texts: { title: null }, author: '', priority: 'high', comments: [{ body: 'C' }], incomplete: true });
    expect(board.tickets.get(other)?.dependsOn).toEqual([ticket]);
  });

  it('is not what was deleted for good, although the deletion before it is gone', async () => {
    const [ticket, kept] = [await project.createTicket({ title: 'T' }), await project.createTicket({ title: 'Kept' })];
    await project.updateTicket(ticket, { priority: 'high' });
    await project.addComment(kept, 'C');
    await project.deleteTicket(ticket);
    const deletion = here();
    await project.purgeTicket(ticket, project.state.head);
    // From here on, nothing before the order is judged any more
    const board = without(2, 3, deletion);
    expect([...board.tickets.keys()]).toEqual([kept]);
    expect(board.tickets.get(kept)?.comments).toHaveLength(1);
    expect(board.usedIds.has(ticket)).toBe(true);
  });
});

it('a ticket stays although another one from the same lost entry was deleted for good', async () => {
  await project.together(async (staged) => { for (const title of ['Gone', 'Kept']) await staged.createTicket({ title }); });
  const [gone, kept] = [...project.state.tickets.keys()] as [string, string];
  const lost = here();
  await project.deleteTicket(gone);
  await project.purgeTicket(gone, project.state.head);
  await project.updateTicket(kept, { title: 'New title' });
  const board = without(lost);
  expect([...board.tickets.values()].map(({ id, texts }) => [id, texts['title']])).toEqual([[kept, 'New title']]);
  expect(board.usedIds.has(gone)).toBe(true);
});
