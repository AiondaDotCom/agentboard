import { boundsOf, revise, titleField, type BoardState, type BoardTicket } from '../../src/e2e/board.js';
import type { Member } from '../../src/e2e/entry.js';
import { keyId, type KeyPair } from '../../src/e2e/keys.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';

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

/** If even the start of the project is gone, the columns the tickets name are all that is left. */
function columnsOf({ projectId, columns, texts }: BoardState, tickets: readonly BoardTicket[]): Pick<BoardState, 'columns' | 'texts'> {
  if (columns.length >= 2) return { columns, texts };
  const named = [...new Set([...DEFAULT_COLUMNS.map(({ id }) => id), ...tickets.map(({ column }) => column)])].filter((id) => id !== '').slice(0, 20);
  const titles = new Map(DEFAULT_COLUMNS.map(({ id, title }) => [id, title]));
  return { columns: named, texts: { ...Object.fromEntries(named.map((id) => [titleField(id), titles.get(id) ?? id])), name: projectId, ...texts } };
}
