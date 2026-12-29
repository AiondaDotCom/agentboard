import { boundsOf, isObjectId, MAX_COLUMNS, newTicket, revise, titleField, type BoardState, type BoardTicket, type Change } from '../../src/e2e/board.js';
import type { Member } from '../../src/e2e/entry.js';
import { applyEntry } from '../../src/e2e/history.js';
import { keyId, type KeyPair } from '../../src/e2e/keys.js';
import { COLUMN_ID_RE, DEFAULT_COLUMNS } from '../../src/types.js';
import { changesIn, ticketOf } from './reading.js';

/**
 * The board as the owner is going to write it down after a loss. Whatever is known stays. Where a
 * value is gone, the last known or a usual one takes its place, so that the rules hold again.
 * `purged` are tickets that were deleted for good in another history.
 */
export function repaired(board: BoardState, members: readonly Member[], away: ReadonlySet<string>, author: KeyPair, purged: ReadonlySet<string> = new Set()): BoardState {
  const kept = [...board.tickets.values()].filter(({ id }) => !purged.has(id));
  const { columns, texts } = columnsOf(board, kept);
  const mark = { seq: board.head.seq + 1, hash: '', time: Date.now(), author: keyId(author.publicKeys) };
  const ids = new Set(kept.map(({ id }) => id));
  const isAssignable = (id: string): boolean => away.has(id) || members.some(({ agentId, computer }) => agentId === id && computer !== true);
  const { last } = boundsOf({ columns });
  const holders = new Map<string, string>();
  const tickets = kept.map((ticket): BoardTicket => {
    const column = ticket.deleted !== null || columns.includes(ticket.column) ? ticket.column : columns[0] as string;
    const dependsOn = ticket.dependsOn.filter((id) => ids.has(id));
    const { group } = ticket;
    let { assignee } = ticket;
    if (ticket.deleted === null && assignee !== null) {
      const isOpen = group !== null && column !== last;
      if (!isAssignable(assignee) || (isOpen && (holders.get(group) ?? assignee) !== assignee)) assignee = null;
      else if (isOpen) holders.set(group, assignee);
    }
    const changes = Object.entries({ column, dependsOn, assignee }).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(ticket[field as 'column']));
    return changes.length === 0 ? ticket : { ...ticket, column, dependsOn, assignee, updatedAt: mark.time, revisions: [...ticket.revisions, ...changes.map(([field, value]) => revise(mark, field, ticket[field as 'column'], value))] };
  });
  return { ...board, columns, texts, tickets: new Map(tickets.map((ticket) => [ticket.id, ticket])), usedIds: new Set([...board.usedIds, ...purged]) };
}

/** Whether a text is gone, or something that had one. */
function isLess(written: unknown, shown: unknown): boolean {
  if (typeof shown === 'string') return typeof written !== 'string';
  if (typeof shown !== 'object' || shown === null) return false;
  if (typeof written !== 'object' || written === null) return true;
  return Object.entries(shown).some(([field, value]) => isLess((written as Record<string, unknown>)[field], value));
}

/** Whether `written` lacks a ticket or a text that `shown` has. `purged` were deleted for good. */
export function hasLess(written: BoardState, shown: BoardState, purged: ReadonlySet<string>): boolean {
  const textsOf = ({ texts, comments, drafts, diagrams }: BoardTicket): unknown => ({ texts, comments, drafts, diagrams });
  return isLess(written.texts, shown.texts) || [...shown.tickets.values()].some((ticket) => {
    const there = written.tickets.get(ticket.id);
    return !purged.has(ticket.id) && (there === undefined || isLess(textsOf(there), textsOf(ticket)));
  });
}

/** If even the start of the project is gone, the usual columns and those the tickets name are all that is left. */
function columnsOf({ projectId, columns, texts }: BoardState, tickets: readonly BoardTicket[]): Pick<BoardState, 'columns' | 'texts'> {
  return columns.length >= 2 ? { columns, texts } : withColumns({ projectId, columns, texts }, tickets.map(({ column }) => column));
}

const USUAL = new Map(DEFAULT_COLUMNS.map(({ id, title }) => [id, title]));

/** The last column stays the last one: there, tickets are finished. */
function withColumns({ projectId, columns, texts }: Pick<BoardState, 'projectId' | 'columns' | 'texts'>, named: readonly string[]): Pick<BoardState, 'columns' | 'texts'> {
  const known = columns.length >= 2 ? columns : DEFAULT_COLUMNS.map(({ id }) => id);
  const added = [...new Set(named)].filter((id) => COLUMN_ID_RE.test(id) && !known.includes(id)).slice(0, MAX_COLUMNS - known.length);
  const all = [...known.slice(0, -1), ...added, known.at(-1) as string];
  return { columns: all, texts: { name: projectId, ...Object.fromEntries(all.map((id) => [titleField(id), USUAL.get(id) ?? id])), ...texts } };
}

/**
 * Behind a loss, entries that count can name columns and tickets nobody knows any more. The rules
 * refuse them, and what they say would be gone with the rest. So whatever they need is assumed to have been there.
 * `removed` was deleted on purpose and explains nothing: what did not count because of that still does not.
 */
export function recovering(removed: ReadonlySet<string> = new Set()): typeof applyEntry {
  // Only without a head, nobody knows which tickets an entry was about
  let [isIncomplete, isHeadless] = [false, false];
  return (state, access, opened) => {
    const { seq, time, admin } = opened.entry;
    const next = applyEntry(state, access, opened);
    const changes = changesIn(opened);
    const [isLacking, isWithoutHead] = [isIncomplete, isHeadless];
    const { content } = opened;
    const isLost = (blocks: readonly string[]): boolean => !blocks.some((id) => removed.has(id));
    // A ticket deleted for good takes its content from the entry. The head only goes with an entry that never counted
    isHeadless ||= content === 'gone' && isLost(opened.entry.blocks.slice(0, 1).map(({ id }) => id));
    isIncomplete ||= isHeadless || (content !== 'gone' && 'changes' in content && content.changes.some((change) => change.content === null && isLost(change.blocks)));
    // Up to the border nothing is refused: what does not fit is only left out
    if (!isLacking || access.purged || (!next.refused.has(seq) && seq > access.border)) return next;
    const again = applyEntry(withNamed(state, changes, time, isWithoutHead), access, opened);
    if (!again.refused.has(seq)) return again;
    // Even if the deletion before it is gone: this order counts
    const purged = admin?.remove === undefined ? [] : changes.filter(({ kind }) => kind === 'ticket.purge').map(({ objectId }) => objectId);
    return { ...next, tickets: new Map([...next.tickets].filter(([id]) => !purged.includes(id))), usedIds: new Set([...next.usedIds, ...purged]) };
  };
}

/** `changes` as if everything they name had been there before. */
function withNamed(state: BoardState, changes: readonly Change[], time: number, isWithTickets: boolean): BoardState {
  const created = new Set(changes.filter(({ kind }) => kind === 'ticket.create').map(({ objectId }) => objectId));
  const strings = (field: string): string[] => changes.flatMap(({ content }) => content?.[field] ?? []).filter((value) => typeof value === 'string');
  const { columns, texts } = withColumns(state, strings('column'));
  const titles = Object.fromEntries(strings('columns').map((id) => [titleField(id), USUAL.get(id) ?? id]));
  const tickets = new Map(state.tickets);
  const named = !isWithTickets ? [] : [...changes.flatMap((change) => ticketOf(change) ?? []), ...strings('dependsOn')];
  const mark = { seq: 0, hash: '', time, author: '' };
  for (const id of named) {
    if (created.has(id) || state.usedIds.has(id) || !isObjectId(id)) continue;
    tickets.set(id, { ...newTicket({ draft: { ...state, columns, tickets, usedIds: new Set() }, change: { kind: 'ticket.create', objectId: id }, mark }), texts: { title: null }, incomplete: true });
  }
  return { ...state, columns, texts: { ...titles, ...texts }, tickets, usedIds: new Set([...state.usedIds, ...tickets.keys()]) };
}
