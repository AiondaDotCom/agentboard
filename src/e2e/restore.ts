import { filesOf } from './attachments.js';
import { rule, type BoardState, type BoardTicket, type Step } from './board.js';
import { isEntrySigned, type ChainChange, type ChainEntry, type Closing } from './chain.js';
import type { Envelope } from './envelope.js';
import type { PublicKeys } from './keys.js';

/**
 * After a server backup was restored. One entry of the owner, the closing entry,
 * says which history goes on: the one it continues. Without it, a server that
 * drops entries and one that was restored look the same, so nobody writes.
 */
export const CLOSE = 'restore.close';

/** Values the rules of the board need. If one of them is lost, the owner has to choose a new one. */
const NEEDED = new Set(['column', 'group', 'assignee', 'dependsOn', 'columns']);

/** Content of a change that is not there, and that nobody deleted for good. */
export interface MissingPart {
  readonly seq: number;
  readonly index: number;
  readonly kind: string;
  readonly objectId: string;
  /** Null for the project itself. */
  readonly ticketId: string | null;
  readonly fields: readonly string[];
  /** Those of the fields that need a new value. */
  readonly needed: readonly string[];
}

export const partKey = ({ seq, index }: { readonly seq: number; readonly index: number }): string => `${String(seq)}/${String(index)}`;

export function closingOf({ changes }: Pick<ChainEntry, 'changes'>): Closing | undefined {
  const [first] = changes;
  return first?.kind === CLOSE ? first.closing : undefined;
}

/** What an entry deletes for good. A closing entry counts with all orders it carries. */
export function purgedBy({ changes }: Pick<ChainEntry, 'changes'>): { tickets: Set<string>; project: boolean } {
  const tickets = new Set(changes.filter(({ kind }) => kind === 'ticket.purge').map(({ objectId }) => objectId));
  let project = changes.some(({ kind }) => kind === 'project.purge');
  for (const carried of changes.flatMap(({ closing }) => closing?.purges ?? [])) {
    const inner = purgedBy(carried);
    for (const id of inner.tickets) tickets.add(id);
    project ||= inner.project;
  }
  return { tickets, project };
}

/** Everything a list of entries deletes for good. */
export function purgedIn(entries: readonly ChainEntry[]): { tickets: Set<string>; project: boolean } {
  const all = entries.map(purgedBy);
  return { tickets: new Set(all.flatMap(({ tickets }) => [...tickets])), project: all.some(({ project }) => project) };
}

/** Stands for a text that is gone. It has the version of the lost one, so that later versions still fit. */
export function lostEnvelope({ entry }: Pick<Step, 'entry'>, before: Pick<Envelope, 'version'> | undefined): Envelope {
  return { v: 1, epoch: entry.epoch, version: (before?.version ?? 0) + 1, author: entry.author, salt: '', nonce: '', ct: '', sig: { ed25519: '', mldsa65: '' } };
}
export const isLost = (envelope: Envelope): boolean => envelope.ct === '';

export function lostTexts(step: Pick<Step, 'entry' | 'change'>, before: Readonly<Record<string, Envelope>> = {}): Record<string, Envelope> {
  return Object.fromEntries(Object.keys({ ...step.change.sealed }).map((field) => [field, lostEnvelope(step, before[field])]));
}

export function missingPart({ seq }: Pick<ChainEntry, 'seq'>, { kind, objectId, sealed, plain }: ChainChange, index: number, ticketId: string | null): MissingPart | null {
  const fields = Object.keys({ ...sealed, ...plain });
  return fields.length === 0 ? null : { seq, index, kind, objectId, ticketId, fields, needed: Object.keys(plain ?? {}).filter((field) => NEEDED.has(field)) };
}

/** Why the changes of an entry do not form a closing entry, or null. */
export function closingProblem({ changes, takeover }: ChainEntry, before: Pick<BoardState, 'epoch' | 'purged'>, epoch: number): string | null {
  const [, members, ...rest] = changes;
  // Nothing is left to read there, so nobody needs a key
  if (before.purged) return changes.length === 1 && takeover !== true ? null : 'In a project that was deleted for good, a closing entry has nothing but its decision';
  if (closingOf({ changes }) === undefined || takeover === true || members?.kind !== 'members.update' || changes.filter(({ kind }) => kind === CLOSE).length > 1) return 'A closing entry starts with its decision and a new member list';
  if (rest.some(({ kind }) => kind !== 'ticket.update' && kind !== 'project.update')) return 'A closing entry only adds values for lost ones';
  return epoch === before.epoch + 1 ? null : 'A closing entry needs a new epoch';
}

function removeForGood({ draft, entry, deletion }: Step, purges: readonly ChainEntry[]): void {
  const { tickets, project } = purgedIn(purges);
  for (const id of tickets) {
    draft.tickets.delete(id);
    // Never again, also not by an entry that comes later
    draft.usedIds.add(id);
  }
  for (const other of [...draft.tickets.values()]) {
    const dependsOn = other.dependsOn.filter((id) => !tickets.has(id));
    if (dependsOn.length === other.dependsOn.length) continue;
    draft.tickets.set(other.id, { ...other, dependsOn, updatedAt: entry.time, revisions: [...other.revisions, { seq: entry.seq, time: entry.time, author: entry.author, field: 'dependsOn', before: other.dependsOn, after: dependsOn }] });
  }
  draft.missing = new Map([...draft.missing].filter(([, { ticketId }]) => !tickets.has(ticketId ?? '')));
  if (!project) return;
  draft.deleted ??= deletion;
  draft.purged = true;
  draft.tickets = new Map();
  draft.sealed = {};
  draft.incomplete = false;
  draft.missing = new Map();
}

/** Accepts the history before this entry, with what is lost in it. `line` are the owners, the current one first. */
export function applyClosing(step: Step, line: readonly PublicKeys[]): void {
  const { draft, entry, change } = step;
  const { number, lost, epochs = [], dropped, purges } = change.closing as Closing;
  rule([draft.closing?.number ?? 0, ...dropped.map((other) => other.number)].every((known) => number > known), 'invalid', 'The number of a closing entry must be higher than all known ones');
  rule(dropped.every(({ common }) => common.seq < entry.seq), 'invalid', 'The common entry of another history must be an earlier one');
  for (const carried of purges) {
    rule(carried.projectId === draft.projectId, 'invalid', 'A deletion belongs to another project');
    const { tickets, project } = purgedBy(carried);
    rule(project || tickets.size > 0, 'invalid', 'A closing entry can only delete what an earlier order deleted for good');
    rule(line.some((owner) => isEntrySigned(carried, owner)), 'forbidden', 'A deletion is not signed by the owner');
  }
  removeForGood(step, purges);

  const accepted = new Set(lost.filter(({ file }) => file === undefined).map(partKey));
  const files = lost.flatMap(({ file }) => file ?? []);
  const known = filesOf(draft);
  rule(files.every((file) => known.has(file)), 'invalid', 'A lost file does not belong to this project');
  for (const [key, { objectId, ticketId, needed }] of draft.missing) {
    if (!accepted.has(key)) continue;
    if (ticketId !== null && (draft.tickets.get(ticketId) as BoardTicket).deleted !== null) continue;
    const replaced = entry.changes.filter((other) => other.kind !== CLOSE && other.objectId === objectId).flatMap(({ plain }) => Object.keys(plain ?? {}));
    rule(needed.every((field) => replaced.includes(field)), 'invalid', `A lost value of ${objectId} needs a new one: ${needed.join(', ')}`);
  }
  draft.missing = new Map([...draft.missing].filter(([key]) => !accepted.has(key)));
  const open = [...draft.missing.values()];
  draft.incomplete = open.some(({ ticketId }) => ticketId === null);
  for (const ticket of [...draft.tickets.values()]) if (ticket.incomplete) draft.tickets.set(ticket.id, { ...ticket, incomplete: open.some(({ ticketId }) => ticketId === ticket.id) });
  rule(epochs.every((epoch) => epoch >= 1 && epoch < entry.epoch), 'invalid', 'Only the key of an earlier epoch can be lost');
  draft.lostEpochs = new Set([...draft.lostEpochs, ...epochs]);
  draft.lost = new Set([...draft.lost, ...accepted, ...files]);
  draft.closing = { number, seq: step.deletion.seq, hash: step.deletion.hash };
  // Agents that are not set up again yet keep their tickets, unlike those the owner removes
  draft.away = new Set([...draft.away, ...[...draft.tickets.values()].flatMap(({ assignee }) => assignee ?? [])]);
  if (draft.takeover?.status !== 'running') return;
  // Another confirmed history, or its deletion for good, may have ended it already. So the owner's decision ends it too
  const isEnded = draft.purged || dropped.length > 0;
  draft.takeover = { ...draft.takeover, ...(isEnded ? { status: 'rejected' } : { interrupted: true }) };
  if (isEnded) draft.deleted ??= step.deletion;
}
