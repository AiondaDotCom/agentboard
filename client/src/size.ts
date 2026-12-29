import { BLOCK_CAPACITY } from '../../src/e2e/block.js';
import { BoardRuleError, type BoardState, type BoardTicket } from '../../src/e2e/board.js';
import type { PackedChange } from '../../src/e2e/payload.js';

/** An entry has at most so many blocks. After a loss, the whole board has to fit into one. */
export const MOST_BLOCKS = 8192;
/** Room for what still grows afterwards: histories, moved tickets and what a repair adds. */
const FULL_AT = MOST_BLOCKS - 512;
/** Texts of one call, as in projects without encryption. */
export const MAX_TEXT = 12 * 1024 * 1024;
/** Kind, id, deletion and place of one ticket in the head of the written down board. */
const HEAD_BYTES = 300;
const POSITION_BYTES = 6;

const blocksFor = (bytes: number): number => Math.max(1, Math.ceil(bytes / BLOCK_CAPACITY));
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** Tickets never change, a change makes new ones. So only what is new has to be measured. */
const known = new WeakMap<object, number>();
function ticketBlocks(ticket: object): number {
  const size = known.get(ticket) ?? blocksFor(bytesOf(ticket));
  known.set(ticket, size);
  return size;
}

/** Blocks for so many tickets, written down at once. */
function blocksOfAll(tickets: Iterable<object>, project: number): number {
  let [content, count] = [blocksFor(project), 0];
  for (const ticket of tickets) {
    content += ticketBlocks(ticket);
    count++;
  }
  return content + blocksFor(count * HEAD_BYTES + content * POSITION_BYTES);
}

/** About so many blocks the board needs when it is written down, rather too many than too few. */
export function blocksOf({ tickets, columns, texts, usedIds }: BoardState): number {
  // An id has 36 characters, two quotes and a comma
  return blocksOfAll(tickets.values(), bytesOf({ columns, texts }) + 39 * usedIds.size);
}
export const isTooLarge = (board: BoardState): boolean => blocksOf(board) > FULL_AT;
/** The same for tickets that are to be taken over. */
export const isTooMuch = (tickets: readonly object[]): boolean => blocksOfAll(tickets, 0) > FULL_AT;

const GROWING = new Set(['ticket.create', 'comment.create', 'draft.save', 'draft.screenshot', 'draft.review', 'diagram.save', 'project.update']);
const TEXTS: readonly (keyof BoardTicket['texts'])[] = ['title', 'description', 'blockedReason'];
/** Whether they add something. Moving, assigning and deleting always has to be possible. */
export const isGrowing = (changes: readonly PackedChange[]): boolean =>
  changes.some(({ head: { kind }, content = {} }) => GROWING.has(kind as string) || (kind === 'ticket.update' && TEXTS.some((field) => content[field] !== undefined)));

/** Before anything is encrypted. `isLimited`: texts somebody sends in one call. */
export function checkSize(changes: readonly PackedChange[], isLimited: boolean, isState: boolean): void {
  const sizes = changes.map(({ content, file }) => [content === undefined ? null : bytesOf(content), file?.length ?? null]);
  const texts = changes.flatMap(({ content }) => Object.values(content ?? {})).filter((value) => typeof value === 'string');
  if (isLimited && texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) > MAX_TEXT) throw new BoardRuleError('invalid', 'One change can have at most 12 MB of text. Split it up');
  const content = sizes.flat().reduce<number>((sum, bytes) => sum + (bytes === null ? 0 : blocksFor(bytes)), 0);
  if (content + blocksFor(changes.reduce((sum, { head }) => sum + bytesOf(head), 0)) <= MOST_BLOCKS) return;
  throw new BoardRuleError('invalid', isState ? 'The board is too large to be written down in one entry, so this cannot be finished. Bring its tickets into new projects' : 'This change is too large for one entry. Split it up');
}
