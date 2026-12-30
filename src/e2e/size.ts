import { BLOCK_CAPACITY, MAX_BLOCKS } from './block.js';
import type { BoardState, BoardTicket, Change } from './board.js';

/** After a loss, the whole board has to fit into one entry. Room for what still grows afterwards, such as histories and moved tickets. */
const FULL_AT = MAX_BLOCKS - 512;
/** From here on nothing counts that makes the board larger. The rest is for what the owner adds when writing it down. */
const CLOSED_AT = MAX_BLOCKS - 256;
/** Kind, id, deletion and place of one ticket in the head of the written down board. */
const HEAD_BYTES = 300;
const POSITION_BYTES = 6;

export const blocksFor = (bytes: number): number => Math.max(1, Math.ceil(bytes / BLOCK_CAPACITY));
export const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** Tickets and their parts never change, a change makes new ones. So only what is new has to be measured, not a long history again and again. */
const known = new WeakMap<object, number>();
function measured(value: object, measure: () => number): number {
  const size = known.get(value) ?? measure();
  known.set(value, size);
  return size;
}
const PARTS = { comments: [], drafts: [], diagrams: [], revisions: [] };
const ticketBlocks = (ticket: BoardTicket): number => measured(ticket, () => {
  const parts = [ticket.comments, ticket.drafts, ticket.diagrams, ticket.revisions].flat();
  // Each with its comma
  return blocksFor(parts.reduce((sum, part) => sum + measured(part, () => bytesOf(part)) + 1, bytesOf({ ...ticket, ...PARTS })));
});

/** Blocks for so many tickets, written down at once. */
function blocksOfAll<T>(tickets: Iterable<T>, blocks: (ticket: T) => number, project: number): number {
  let [content, count] = [blocksFor(project), 0];
  for (const ticket of tickets) {
    content += blocks(ticket);
    count++;
  }
  return content + blocksFor(count * HEAD_BYTES + content * POSITION_BYTES);
}

/** About so many blocks the board needs when it is written down, rather too many than too few. The same for everybody. */
export function blocksOf({ tickets, columns, texts, usedIds }: Pick<BoardState, 'tickets' | 'columns' | 'texts' | 'usedIds'>): number {
  // An id has at most 64 characters, two quotes and a comma
  return blocksOfAll(tickets.values(), ticketBlocks, bytesOf({ columns, texts }) + 67 * usedIds.size);
}
/** For tickets that are to be taken over. */
export const isTooMuch = (tickets: readonly object[]): boolean => blocksOfAll(tickets, (ticket) => blocksFor(bytesOf(ticket)), 0) > FULL_AT;

const GROWING = new Set(['ticket.create', 'comment.create', 'draft.save', 'draft.screenshot', 'draft.review', 'diagram.save', 'project.update']);
const TEXTS: readonly string[] = ['title', 'description', 'blockedReason'];
/** Whether they add something. Moving, assigning and deleting stays possible for longer. */
export const isGrowing = (changes: readonly Pick<Change, 'kind' | 'content'>[]): boolean =>
  changes.some(({ kind, content }) => GROWING.has(kind) || (kind === 'ticket.update' && TEXTS.some((field) => content?.[field] !== undefined)));

/** Whether changes lead to a board that nobody could write down any more. */
export function isFull(before: BoardState, after: BoardState, changes: readonly Change[]): boolean {
  const size = blocksOf(after);
  return size > (isGrowing(changes) ? FULL_AT : CLOSED_AT) && size > blocksOf(before);
}
