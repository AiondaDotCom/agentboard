import { waitingColumns } from '../columns.js';
import { COLUMN_ID_RE, PRIORITIES, WORK_TYPES } from '../types.js';
import { emptyAccess, type AccessState, type Mark } from './access.js';
import { applyAttachment, isAttachment, type BoardDiagram, type BoardDraft } from './attachments.js';
import type { Encodable } from './encoding.js';
import type { ChainHead } from './entry.js';
import type { PublicKeys } from './keys.js';
import type { OpenedChange, PlacedFile } from './payload.js';

/**
 * The rules of the board, applied to decrypted changes. Only clients can do that.
 * Every client comes to the same result, see `history.ts` for the entries that do not count.
 */

/** The change can be read but is not allowed on this board. */
export class BoardRuleError extends Error {
  constructor(readonly code: 'forbidden' | 'invalid' | 'not_found' | 'group_claimed' | 'dependencies_open' | 'project_deleted' | 'changed' | 'takeover_running' | 'outdated', message: string) {
    super(message);
    this.name = 'BoardRuleError';
  }
}

/** Null if the text is gone. */
export type Text = string | null;
export type Texts = Readonly<Record<string, Text>>;

export interface Revision { readonly seq: number; readonly time: number; readonly author: string; readonly field: string; readonly before: Encodable; readonly after: Encodable }
export interface BoardComment { readonly id: string; readonly author: string; readonly time: number; readonly body: Text; readonly origin: Text }
export type Deletion = Mark;

export interface BoardTicket {
  readonly id: string;
  readonly author: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly column: string;
  readonly priority: string;
  readonly workType: string | null;
  readonly group: string | null;
  readonly assignee: string | null;
  readonly dependsOn: readonly string[];
  readonly texts: Texts;
  readonly comments: readonly BoardComment[];
  readonly drafts: readonly BoardDraft[];
  readonly diagrams: readonly BoardDiagram[];
  readonly revisions: readonly Revision[];
  readonly deleted: Deletion | null;
  /** Parts are gone. Fine only if the ticket is removed for good later in the chain. */
  readonly incomplete: boolean;
}

/** Where a file is. The blocks belong to the entry `seq`. */
export interface FileRef extends PlacedFile { readonly seq: number; readonly epoch: number }

/** One change as its author wrote it. */
export interface Change {
  readonly kind: string;
  readonly objectId: string;
  /** The ticket, for whatever belongs to one. */
  readonly parentId?: string;
  /** The version or deletion it is about. */
  readonly refers?: ChainHead;
  readonly content?: Readonly<Record<string, unknown>> | null;
  readonly file?: FileRef;
}

export interface BoardState extends AccessState {
  readonly columns: readonly string[];
  /** Project fields such as `name`, `description`, `column:<id>` and `instruction:<id>`. */
  readonly texts: Texts;
  readonly tickets: ReadonlyMap<string, BoardTicket>;
  readonly usedIds: ReadonlySet<string>;
  /** What a running takeover has written. It counts all together with the release. */
  readonly pending: readonly Change[];
  /** Entries that do not count, by number, with the reason. They stay in the chain and change nothing. */
  readonly refused: ReadonlyMap<number, string>;
  /** Entries nobody can read any more. */
  readonly gaps: ReadonlySet<number>;
  /** The entry in which the owner has written down the whole board after a loss. Nothing before it counts. */
  readonly since: number;
  /** Why nothing after this point can be shown, or null. */
  readonly stuck: string | null;
}

export const TICKET_TEXTS = ['title', 'description', 'blockedReason'] as const;
/** Text that says where taken over content came from: original author, times and ids. Nobody signed these. */
export const ORIGIN = 'origin';
/** Text with the changes a taken over ticket had before. Nobody signed these either. */
export const HISTORY = 'history';
/** Project fields with a title or an instruction for agents, by column. */
export const titleField = (column: string): string => `column:${column}`;
export const instructionField = (column: string): string => `instruction:${column}`;
const TICKET_VALUES = ['column', 'priority', 'workType', 'group', 'assignee', 'dependsOn'] as const;
type ValueField = (typeof TICKET_VALUES)[number];
/** Removing for good needs an order of the owner around it anyway, see `history.ts`. */
const OWNER_KINDS = new Set(['project.create', 'ticket.restore', 'draft.approve']);
const REFERRING = new Set(['ticket.purge', 'draft.screenshot', 'draft.review', 'draft.approve', 'diagram.delete']);
export const MAX_COLUMNS = 20;
/** One spelling only, so that people and agents can use ids without regard to case. */
const ID = /^[a-z0-9-]{8,64}$/;
export const isObjectId = (id: unknown): id is string => typeof id === 'string' && ID.test(id);

export function emptyBoard(projectId: string, owner: PublicKeys): BoardState {
  return {
    ...emptyAccess(projectId, owner), columns: [], texts: {}, tickets: new Map(), usedIds: new Set([projectId]),
    pending: [], refused: new Map(), gaps: new Set(), since: 0, stuck: null,
  };
}

/** Column where new tickets arrive, and the one that counts as finished. */
export function boundsOf(state: Pick<BoardState, 'columns'>): { first: string; last: string } {
  return { first: state.columns[0] ?? '', last: state.columns.at(-1) ?? '' };
}

export function rule(ok: boolean, code: BoardRuleError['code'], message: string): asserts ok {
  if (!ok) throw new BoardRuleError(code, message);
}

/** The ticket a change belongs to. Its content goes when that ticket is removed for good, and only then. */
export function ticketIdOf({ kind, objectId, parentId }: Pick<Change, 'kind' | 'objectId' | 'parentId'>): string | null {
  if (kind === 'comment.create' || isAttachment(kind)) return parentId ?? null;
  return kind.startsWith('ticket.') ? objectId : null;
}

/** The change of an opened head. Anything unknown in it is refused: another client could understand it differently. */
export function parseChange({ head, content, file }: OpenedChange, seq: number, epoch: number): Change {
  const { kind, objectId, parentId, refers, ...rest } = head;
  const { seq: number, hash, ...more } = (refers ?? {}) as Record<string, unknown>;
  const isReference = refers === undefined || (Number.isSafeInteger(number) && typeof hash === 'string' && Object.keys(more).length === 0);
  rule(typeof kind === 'string' && typeof objectId === 'string' && (parentId === undefined || typeof parentId === 'string') && isReference && Object.keys(rest).length === 0, 'invalid', 'Malformed change');
  return {
    kind, objectId, ...(parentId === undefined ? {} : { parentId }), ...(refers === undefined ? {} : { refers: { seq: number as number, hash: hash as string } }),
    ...(content === undefined ? {} : { content }), ...(file === undefined ? {} : { file: { ...file, seq, epoch } }),
  };
}

export type Draft = { -readonly [K in keyof BoardState]: BoardState[K] } & { tickets: Map<string, BoardTicket>; usedIds: Set<string> };

export interface Step {
  readonly draft: Draft;
  readonly change: Change;
  /** The entry, as it is noted at whatever it deletes or saves. */
  readonly mark: Mark;
  /** Part of a takeover: with what the owner states about the origin. */
  readonly isTakenOver: boolean;
}

export function claimId(draft: Draft, id: string): void {
  rule(isObjectId(id), 'invalid', 'Invalid id');
  rule(!draft.usedIds.has(id), 'invalid', 'This id was already used');
  draft.usedIds.add(id);
}

export function ticketOf({ draft, change }: Step, id = change.objectId): BoardTicket {
  const ticket = draft.tickets.get(id);
  rule(ticket !== undefined, 'not_found', 'Ticket not found');
  return ticket;
}

const isTextOrNull = (value: unknown): boolean => value === null || (typeof value === 'string' && value.trim() !== '' && value.length <= 200);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isMember = (draft: Draft, agentId: unknown): boolean => draft.members.some((member) => member.agentId === agentId && member.computer !== true);

function checkValue(draft: Draft, ticketId: string, field: ValueField, value: unknown): void {
  switch (field) {
    case 'column': rule(draft.columns.includes(value as string), 'invalid', 'Unknown column'); break;
    case 'priority': rule((PRIORITIES as readonly unknown[]).includes(value), 'invalid', `"priority" must be one of ${PRIORITIES.join(', ')}`); break;
    case 'workType': rule(value === null || (WORK_TYPES as readonly unknown[]).includes(value), 'invalid', `"work_type" must be one of ${WORK_TYPES.join(', ')}`); break;
    case 'group': rule(isTextOrNull(value), 'invalid', 'Invalid group name'); break;
    case 'assignee': rule(value === null || isMember(draft, value), 'invalid', 'Tickets can only be assigned to members of the project'); break;
    case 'dependsOn':
      rule(isStrings(value) && value.length <= 100 && new Set(value).size === value.length, 'invalid', 'Dependencies must be a list of different tickets');
      for (const id of value) rule(id !== ticketId && draft.tickets.get(id)?.deleted === null, 'invalid', 'A dependency must be another ticket of this project');
  }
}

/** A ticket as the owner has written it down. The same rules as for a change, except for what a taken over ticket or an agent that is not back yet may do. */
export function checkTicket(draft: Draft, ticket: BoardTicket): void {
  const { id, assignee, texts } = ticket;
  checkValue(draft, id, 'priority', ticket.priority);
  checkValue(draft, id, 'workType', ticket.workType);
  checkValue(draft, id, 'group', ticket.group);
  rule(texts['title'] !== undefined && texts['title'] !== '' && Object.keys(texts).every((field) => [...TICKET_TEXTS, ORIGIN, HISTORY].includes(field)), 'invalid', 'A ticket needs a title');
  rule(isStrings(ticket.dependsOn) && new Set(ticket.dependsOn).size === ticket.dependsOn.length && ticket.dependsOn.length <= 100 && ticket.dependsOn.every((each) => draft.tickets.has(each)) && !dependsOnItself(draft, id), 'invalid', 'Dependencies must be other tickets and not form a circle');
  rule(ticket.deleted !== null || (draft.columns.includes(ticket.column) && (assignee === null || draft.away.has(assignee) || isMember(draft, assignee))), 'invalid', 'A ticket is in an unknown column or assigned to nobody of the project');
}

/** Of the ticket and everything in it. */
export function idsOf({ id, comments, drafts, diagrams }: BoardTicket): string[] {
  return [id, ...comments.map((comment) => comment.id), ...drafts.flatMap((draft) => [draft.id, ...draft.versions.flatMap(({ screenshots }) => screenshots.map((shot) => shot.id))]), ...diagrams.map((diagram) => diagram.id)];
}

/** Fields that may be there, and only with text in them. */
export function textsOf(content: Readonly<Record<string, unknown>>, allowed: readonly string[], message: string): Record<string, string> {
  rule(Object.entries(content).every(([field, value]) => allowed.includes(field) && typeof value === 'string'), 'invalid', message);
  return content as Record<string, string>;
}

export const newTicket = ({ draft, change, mark }: Pick<Step, 'draft' | 'change' | 'mark'>): BoardTicket => ({
  id: change.objectId, author: mark.author, createdAt: mark.time, updatedAt: mark.time, column: boundsOf(draft).first, priority: 'medium',
  workType: null, group: null, assignee: null, dependsOn: [], texts: {}, comments: [], drafts: [], diagrams: [], revisions: [], deleted: null, incomplete: false,
});

export const revise = ({ seq, time, author }: Mark, field: string, before: Encodable, after: Encodable): Revision => ({ seq, time, author, field, before, after });

function changeTicket(step: Step, before: BoardTicket | null): void {
  const { draft, change: { content = {} }, mark, isTakenOver } = step;
  const base = before ?? newTicket(step);
  if (content === null) {
    // What it changed is gone with its content. A new ticket has at least its place
    draft.tickets.set(base.id, { ...base, updatedAt: mark.time, texts: before === null ? { title: null } : base.texts, incomplete: true });
    return;
  }
  const isValue = (field: string): field is ValueField => (TICKET_VALUES as readonly string[]).includes(field);
  const given = Object.entries(content);
  const values = Object.fromEntries(given.filter(([field]) => isValue(field))) as Record<string, Encodable>;
  const texts = textsOf(Object.fromEntries(given.filter(([field]) => !isValue(field))), [...TICKET_TEXTS, ...(isTakenOver ? [ORIGIN, HISTORY] : [])], 'Unknown ticket field');
  rule(!isTakenOver || texts[ORIGIN] !== undefined, 'invalid', 'A taken over ticket needs its origin');
  for (const [field, value] of Object.entries(values)) checkValue(draft, base.id, field as ValueField, value);
  const revisions = before === null ? [] : [
    ...Object.entries(texts).map(([field, text]) => revise(mark, field, base.texts[field] ?? null, text)),
    ...Object.entries(values).map(([field, value]) => revise(mark, field, base[field as ValueField], value)),
  ];
  const next: BoardTicket = { ...base, ...values, updatedAt: mark.time, texts: { ...base.texts, ...texts }, revisions: [...base.revisions, ...revisions] };
  rule(next.texts['title'] !== undefined && next.texts['title'] !== '', 'invalid', 'A ticket needs a title');
  draft.tickets.set(next.id, next);
  if ('dependsOn' in values) rule(!dependsOnItself(draft, next.id), 'invalid', 'Dependencies must not form a circle');
  // Readable projects allow reopening a dependency later, so a taken over ticket can already be further
  if (!isTakenOver && ('dependsOn' in values || 'column' in values)) checkDependencies(draft, next);
}

export function dependsOnItself(draft: Pick<BoardState, 'tickets'>, id: string): boolean {
  const seen = new Set<string>();
  /** A ticket only goes once nothing depends on it any more. */
  const dependenciesOf = (each: string): readonly string[] => (draft.tickets.get(each) as BoardTicket).dependsOn;
  const open = [...dependenciesOf(id)];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (next === id) return true;
    if (!seen.has(next)) open.push(...dependenciesOf(next));
    seen.add(next);
  }
  return false;
}

/** Nothing is known about an incomplete ticket, so it cannot stand in the way. */
export function unfinishedDependencies(state: Pick<BoardState, 'columns' | 'tickets'>, ticket: BoardTicket): string[] {
  const { last } = boundsOf(state);
  return ticket.dependsOn.filter((id) => { const other = state.tickets.get(id); return other !== undefined && !other.incomplete && other.column !== last; });
}

function checkDependencies(draft: Draft, ticket: BoardTicket): void {
  const waiting = waitingColumns(draft.columns);
  if (waiting.includes(ticket.column)) return;
  const unfinished = unfinishedDependencies(draft, ticket);
  rule(unfinished.length === 0, 'dependencies_open', `The ticket depends on unfinished tickets: ${unfinished.join(', ')}. Finish them first, remove the dependency or leave the ticket in one of these columns: ${waiting.join(', ')}`);
}

function deleteTicket(step: Step): void {
  const { draft, mark } = step;
  const ticket = ticketOf(step);
  rule(ticket.deleted === null, 'invalid', 'The ticket is already deleted');
  // Dependencies end in both directions; the history keeps them
  const without = (other: BoardTicket, dependsOn: readonly string[]): BoardTicket => ({
    ...other, dependsOn, updatedAt: mark.time, revisions: [...other.revisions, revise(mark, 'dependsOn', other.dependsOn, dependsOn)],
  });
  for (const other of draft.tickets.values()) {
    if (other.dependsOn.includes(ticket.id)) draft.tickets.set(other.id, without(other, other.dependsOn.filter((id) => id !== ticket.id)));
  }
  draft.tickets.set(ticket.id, { ...(ticket.dependsOn.length > 0 ? without(ticket, []) : ticket), updatedAt: mark.time, deleted: mark });
}

function restoreTicket(step: Step): void {
  const { draft, mark } = step;
  const ticket = ticketOf(step);
  rule(ticket.deleted !== null, 'invalid', 'The ticket is not deleted');
  const { first } = boundsOf(draft);
  draft.tickets.set(ticket.id, {
    ...ticket, deleted: null, assignee: null, column: first, updatedAt: mark.time,
    revisions: [
      ...ticket.revisions, ...(ticket.assignee === null ? [] : [revise(mark, 'assignee', ticket.assignee, null)]),
      ...(ticket.column === first ? [] : [revise(mark, 'column', ticket.column, first)]),
    ],
  });
}

/** An order must name the deletion it was given for, or later content would be lost. */
function purgeTicket(step: Step): void {
  const { deleted } = ticketOf(step);
  const { refers, objectId } = step.change;
  rule(deleted !== null, 'invalid', 'Only deleted items can be removed for good');
  rule(refers?.seq === deleted.seq && refers.hash === deleted.hash, 'changed', 'It was restored and deleted again in the meantime. Check it once more before deleting it for good');
  step.draft.tickets.delete(objectId);
}

function updateProject({ draft, change: { content = {} }, isTakenOver }: Step): void {
  if (content === null) return;
  const { columns = draft.columns, ...rest } = content;
  rule(isStrings(columns) && columns.length >= 2 && columns.length <= MAX_COLUMNS && new Set(columns).size === columns.length && columns.every((id) => COLUMN_ID_RE.test(id)), 'invalid', `A board needs 2 to ${String(MAX_COLUMNS)} different columns`);
  const allowed = ['name', 'description', ...(isTakenOver ? [ORIGIN] : []), ...columns.flatMap((id) => [titleField(id), instructionField(id)])];
  const texts = { ...draft.texts, ...textsOf(rest, allowed, 'Unknown project field') };
  const isNamed = (field: string): boolean => texts[field] !== undefined && texts[field] !== '';
  rule(isNamed('name') && columns.every((id) => isNamed(titleField(id))), 'invalid', 'A name for the project and every column is needed');
  rule([...draft.tickets.values()].every((ticket) => ticket.deleted !== null || ticket.incomplete || columns.includes(ticket.column)), 'invalid', 'Columns that still contain tickets cannot be removed');
  draft.columns = columns;
  // Those of a removed column go with it. It starts empty if it comes back
  draft.texts = Object.fromEntries(Object.entries(texts).filter(([field]) => allowed.includes(field) || field === ORIGIN));
}

function addComment(step: Step): void {
  const { draft, change, mark, isTakenOver } = step;
  const ticket = ticketOf(step, change.parentId);
  rule(ticket.deleted === null, 'invalid', 'The ticket is deleted');
  claimId(draft, change.objectId);
  const { content = {} } = change;
  const { body = null, [ORIGIN]: origin = null }: Record<string, string | null> = content === null ? {} : textsOf(content, ['body', ...(isTakenOver ? [ORIGIN] : [])], 'A comment needs a text');
  rule(content === null || (body !== null && body.trim() !== '' && (origin !== null) === isTakenOver), 'invalid', 'A comment needs a text');
  const comment = { id: change.objectId, author: mark.author, time: mark.time, body, origin };
  draft.tickets.set(ticket.id, { ...ticket, comments: [...ticket.comments, comment], updatedAt: mark.time, incomplete: ticket.incomplete || content === null });
}

export function applyChange(step: Step, isOwner: boolean): void {
  const { draft, change } = step;
  const { kind, objectId, parentId, refers, content, file } = change;
  rule(isOwner || !OWNER_KINDS.has(kind), 'forbidden', 'Only the owner may do this');
  rule((refers !== undefined) === (REFERRING.has(kind) && !step.isTakenOver), 'invalid', 'This kind of change must name a version or deletion, or must not');
  if (isAttachment(kind)) { applyAttachment(step); return; }
  rule(file === undefined && (parentId === undefined) === (kind !== 'comment.create'), 'invalid', 'Only a comment belongs to another item');
  rule(!kind.startsWith('project.') || objectId === draft.projectId, 'invalid', 'Change names another project');
  rule((content !== undefined) === ['project.create', 'project.update', 'ticket.create', 'ticket.update', 'comment.create'].includes(kind), 'invalid', 'This kind of change needs content, or has none');
  switch (kind) {
    case 'project.create':
    case 'project.update': updateProject(step); break;
    case 'ticket.create':
      claimId(draft, objectId);
      changeTicket(step, null);
      break;
    case 'ticket.update': {
      const ticket = ticketOf(step);
      rule(ticket.deleted === null, 'invalid', 'The ticket is deleted');
      changeTicket(step, ticket);
      break;
    }
    case 'ticket.delete': deleteTicket(step); break;
    case 'ticket.restore': restoreTicket(step); break;
    case 'ticket.purge': purgeTicket(step); break;
    case 'comment.create': addComment(step); break;
    default: throw new BoardRuleError('invalid', 'Unknown kind of change');
  }
}

/** Assignments of whoever the owner removed end. Whoever is only not back yet after a restore keeps them. */
export function releaseTickets(draft: Draft, mark: Mark, isGone: (agentId: string) => boolean): void {
  for (const ticket of [...draft.tickets.values()]) {
    if (ticket.deleted !== null || ticket.assignee === null || !isGone(ticket.assignee)) continue;
    draft.tickets.set(ticket.id, { ...ticket, assignee: null, updatedAt: mark.time, revisions: [...ticket.revisions, revise(mark, 'assignee', ticket.assignee, null)] });
  }
}

/** Agent → group rule: concerns several tickets at once and holds after every entry. */
export function checkGroups(draft: Pick<BoardState, 'columns' | 'tickets'>): void {
  const { last } = boundsOf(draft);
  const claims = new Map<string, string>();
  for (const ticket of draft.tickets.values()) {
    if (ticket.deleted !== null || ticket.incomplete || ticket.assignee === null || ticket.group === null || ticket.column === last) continue;
    const holder = claims.get(ticket.group) ?? ticket.assignee;
    rule(holder === ticket.assignee, 'group_claimed', `Group "${ticket.group}" already belongs to another agent`);
    claims.set(ticket.group, holder);
  }
}
