import { createHmac } from 'node:crypto';
import { boundsOf, emptyBoard, HISTORY, instructionField, ORIGIN, titleField, type BoardState, type BoardTicket, type Change } from '../../src/e2e/board.js';
import { releaseTakeover } from '../../src/e2e/history.js';
import type { PublicKeys } from '../../src/e2e/keys.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { ColumnDef } from '../../src/types.js';
import { ownValue } from './own-value.js';
import { message, type Message } from './message.js';
import { textOf, type Project } from './project.js';
import { blocksFor, isFull, isTooMuch } from '../../src/e2e/size.js';
import { MAX_TEXT } from './size.js';
import { attachmentBlockers, attachmentDifferences, attachmentIds, attachmentItems, readOrigin, type Names, type PlannedItem } from './take-over-attachments.js';

/** What a readable project becomes in the encrypted one. Only calculates. */

/** Encrypted next to the content. The owner signs it, but nobody proves what it says about the past. */
export interface ProjectOrigin {
  readonly id: string;
  /** Random. All new ids follow from it, so an interrupted run finds what it has already written. */
  readonly seed: string;
  /** Every ticket the owner saw before the start. None of them may be missing later. */
  readonly tickets: readonly string[];
  /** The same for drafts, screenshots and diagrams. */
  readonly attachments?: readonly string[];
  readonly comments?: readonly string[];
  /** Blocks of every entry with content, as calculated before the first one. */
  readonly blocks?: number;
  /** Who keeps a group in which several agents had open tickets. */
  readonly groups: Readonly<Record<string, string>>;
}
/** A ticket that was taken over as well has its new id. Any other keeps the original ones. */
export type Reference = { readonly id: string } | { readonly project: string; readonly ticket: string };
export interface TicketOrigin {
  readonly id: string;
  /** Null for a person. */
  readonly author: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly assignee: { readonly id: string; readonly name: string; readonly kept: boolean } | null;
  readonly deletion: { readonly time: string; readonly author: string | null; readonly column: string; readonly dependsOn: readonly Reference[]; readonly neededBy: readonly Reference[] } | null;
}
/** An earlier change. Agents and columns by name, because their ids mean nothing in the new project. */
export interface EarlierChange { readonly author: string | null; readonly time: string; readonly field: string; readonly before: string; readonly after: string }
export interface CommentOrigin { readonly id: string; readonly author: string; readonly createdAt: string }

const MAX_GROUP = 200;
const MAX_DEPENDENCIES = 100;
const MAX_CHANGES = 10;
const MAX_ENTRY = 1_000_000;
/** Characters. */
const BLOCK_ID = 64;

/** Looks random to everyone without the seed. */
export function newId(seed: string, kind: string, id: string): string {
  const bytes = createHmac('sha256', Buffer.from(seed, 'hex')).update(`${kind}:${id}`).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

const last = (source: TakeoverSource): string => source.project.columns.at(-1)?.id ?? '';
const textsOf = ({ title, description, blockedReason }: SourceTicket): Record<string, string> =>
  ({ title, ...(description === '' ? {} : { description }), ...(blockedReason === null ? {} : { blockedReason }) });

/** Dependencies first, otherwise in the order of the board. */
function inOrder(tickets: readonly SourceTicket[]): SourceTicket[] {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const ordered = new Set<SourceTicket>();
  const visited = new Set<string>();
  const visit = (ticket: SourceTicket): void => {
    if (visited.has(ticket.id)) return;
    visited.add(ticket.id);
    for (const id of ticket.dependsOn) {
      const other = byId.get(id);
      if (other !== undefined) visit(other);
    }
    ordered.add(ticket);
  };
  for (const ticket of tickets) visit(ticket);
  return [...ordered];
}

/** Reasons why this project cannot be taken over. Known before anything is changed. */
export function blockers(source: TakeoverSource): Message[] {
  const found = source.tickets.flatMap(attachmentBlockers);
  if (isTooMuch(source.tickets)) found.push(message('It has more than one encrypted project can hold. Delete old tickets for good first'));
  const done = new Set<string>();
  for (const ticket of inOrder(source.tickets)) {
    const add = (text: string, values: Message['values'] = {}): void => { found.push(message(text, { id: ticket.id, title: ticket.title, ...values })); };
    const texts = [Object.values(textsOf(ticket)).join('') + JSON.stringify(ticket.revisions), ...ticket.comments.map((comment) => comment.body)];
    if (texts.some((text) => Buffer.byteLength(text) > MAX_TEXT)) add('Ticket {id} "{title}" with its history or one of its comments is larger than 12 MB');
    if (![...texts, ...ticket.revisions.flatMap(({ oldValue, newValue }) => [oldValue, newValue])].every((text) => text.isWellFormed())) add('Ticket {id} "{title}" contains text that is not valid Unicode');
    if ((ticket.group?.length ?? 0) > MAX_GROUP) add('The group name of ticket {id} "{title}" is longer than {most} characters', { most: MAX_GROUP });
    if (ticket.dependsOn.length > MAX_DEPENDENCIES) add('Ticket {id} "{title}" depends on more than {most} tickets', { most: MAX_DEPENDENCIES });
    if (!ticket.dependsOn.every((id) => done.has(id))) add('Ticket {id} "{title}" depends on itself or on a ticket outside of this project');
    done.add(ticket.id);
  }
  return found;
}

export const commentIds = ({ comments }: SourceTicket): string[] => comments.map(({ id }) => id);

/** Groups in which several members have open tickets. Reopening made that possible, encrypted projects refuse it. */
export function contestedGroups(source: TakeoverSource, members: ReadonlySet<string>): Map<string, string[]> {
  const claims = new Map<string, Set<string>>();
  for (const { group, assigneeId, column, deletion } of source.tickets) {
    if (group === null || assigneeId === null || deletion !== null || column === last(source) || !members.has(assigneeId)) continue;
    claims.set(group, (claims.get(group) ?? new Set()).add(assigneeId));
  }
  return new Map([...claims].filter(([, agents]) => agents.size > 1).map(([group, agents]) => [group, [...agents]]));
}

/**
 * Entries of a sensible size, for a copy that is no takeover. The parts of a ticket can end up in different ones.
 * Files travel alone: they are large, and a screenshot names the entry of its draft.
 */
export function inParts(items: readonly PlannedItem[]): PlannedItem[][] {
  const parts: PlannedItem[][] = [];
  let size = 0;
  for (const item of items) {
    const length = Object.values(item.texts ?? {}).reduce((sum, text) => sum + text.length, 0);
    const part = parts.at(-1);
    if (part === undefined || part.length === MAX_CHANGES || item.source !== undefined || part[0]?.source !== undefined || size + length > MAX_ENTRY) {
      parts.push([item]);
      size = length;
    } else {
      part.push(item);
      size += length;
    }
  }
  return parts;
}

export class TakeoverPlan implements Names {
  private readonly names: ReadonlyMap<string, string>;
  private readonly known: ReadonlySet<string>;

  constructor(readonly source: TakeoverSource, readonly origin: ProjectOrigin, private readonly members: ReadonlySet<string>) {
    this.names = new Map(source.agents.map(({ id, name }) => [id, name]));
    this.known = new Set(source.tickets.map((ticket) => ticket.id));
  }

  /** New ids as well: the old ones were made from the titles. */
  columns(): ColumnDef[] {
    return this.source.project.columns.map(({ id, ...texts }) => ({ id: this.columnId(id), ...texts }));
  }

  items(): PlannedItem[] {
    const live = this.source.tickets.filter((ticket) => ticket.deletion === null);
    const deleted = this.source.tickets.filter((ticket) => ticket.deletion !== null);
    // Written in an order that fits any project. On the board of a takeover, everything has its former place again
    const places = new Map(this.source.tickets.map((ticket, index) => [ticket, index]));
    const all = [...inOrder(live), ...deleted].map((ticket) => ({ place: places.get(ticket) ?? 0, items: this.itemsOf(ticket) }));
    const before = new Map<number, number>();
    let order = 0;
    for (const { place, items } of [...all].sort((a, b) => a.place - b.place)) {
      before.set(place, order);
      order += items.length;
    }
    return all.flatMap(({ place, items }) => items.map((item, index) => ({ ...item, order: (before.get(place) ?? 0) + index })));
  }

  /** Tickets that lose their assignee, for the owner to see. */
  released(): SourceTicket[] {
    return this.source.tickets.filter((ticket) => ticket.deletion === null && ticket.assigneeId !== null && this.assigneeOf(ticket) === null);
  }

  nameOf(agentId: string): string {
    return this.names.get(agentId) ?? agentId;
  }

  newId(kind: string, id: string): string {
    return newId(this.origin.seed, kind, id);
  }

  private columnId(id: string): string {
    return `c${newId(this.origin.seed, 'column', id).replaceAll('-', '').slice(0, 24)}`;
  }

  private ticketId(id: string): string {
    return newId(this.origin.seed, 'ticket', id);
  }

  private assigneeOf({ assigneeId, group, column, deletion }: SourceTicket): string | null {
    if (assigneeId === null || deletion !== null || !this.members.has(assigneeId)) return null;
    const keeper = group === null || column === last(this.source) ? undefined : ownValue(this.origin.groups, group);
    return keeper === undefined || keeper === assigneeId ? assigneeId : null;
  }

  /** Oldest first. */
  historyOf({ revisions }: SourceTicket): EarlierChange[] {
    const titles = new Map(this.source.project.columns.map(({ id, title }) => [id, title]));
    const readable = (field: string, value: string): string => {
      if (value === '') return '';
      if (field === 'column') return titles.get(value) ?? value;
      if (field === 'assigneeId' || field === 'agentId') return this.nameOf(value);
      if (field === 'depends_on') return value.split(', ').map((id) => (this.known.has(id) ? this.ticketId(id) : id)).join(', ');
      return value;
    };
    return revisions.map(({ agentId, field, oldValue, newValue, createdAt }) => ({
      author: agentId === null ? null : this.nameOf(agentId), time: createdAt, field, before: readable(field, oldValue), after: readable(field, newValue),
    }));
  }

  private originOf(ticket: SourceTicket): TicketOrigin {
    const { id, agentId, createdAt, updatedAt, assigneeId, deletion, column } = ticket;
    const author = (agent: string | null): string | null => (agent === null ? null : this.nameOf(agent));
    const reference = (other: string): Reference => (this.known.has(other) ? { id: this.ticketId(other) } : { project: this.source.project.id, ticket: other });
    return {
      id, author: author(agentId), createdAt, updatedAt,
      assignee: assigneeId === null ? null : { id: assigneeId, name: this.nameOf(assigneeId), kept: this.assigneeOf(ticket) !== null },
      deletion: deletion === null ? null : {
        time: deletion.time, author: author(deletion.agentId), column,
        dependsOn: deletion.dependsOn.map(reference), neededBy: deletion.neededBy.map(reference),
      },
    };
  }

  itemsOf(ticket: SourceTicket): PlannedItem[] {
    const objectId = this.ticketId(ticket.id);
    const { columns } = this.source.project;
    // The column of a deleted ticket can be gone. It would come back into the first one anyway
    const column = columns.some(({ id }) => id === ticket.column) ? ticket.column : columns[0]?.id ?? '';
    return [
      {
        kind: 'ticket.create', objectId, texts: { ...textsOf(ticket), [ORIGIN]: JSON.stringify(this.originOf(ticket)), ...(ticket.revisions.length === 0 ? {} : { [HISTORY]: JSON.stringify(this.historyOf(ticket)) }) },
        values: {
          column: this.columnId(column), priority: ticket.priority, workType: ticket.workType, group: ticket.group,
          assignee: this.assigneeOf(ticket), dependsOn: ticket.dependsOn.map((id) => this.ticketId(id)),
        },
      },
      ...ticket.comments.map(({ id, agentId, body, createdAt }): PlannedItem => ({
        kind: 'comment.create', objectId: newId(this.origin.seed, 'comment', id), parentId: objectId,
        texts: { body, [ORIGIN]: JSON.stringify({ id, author: this.nameOf(agentId), createdAt } satisfies CommentOrigin) },
      })),
      ...attachmentItems(objectId, ticket, this),
      ...(ticket.deletion === null ? [] : [{ kind: 'ticket.delete', objectId } as const]),
    ];
  }

  /** What the first entry contains. */
  startTexts(): Record<string, string> {
    const { name, description } = this.source.project;
    return {
      name, description, [ORIGIN]: JSON.stringify(this.origin),
      ...Object.fromEntries(this.columns().map(({ id, title }) => [titleField(id), title])),
      ...Object.fromEntries(this.columns().map(({ id, instruction }) => [instructionField(id), instruction ?? ''])),
    };
  }

  /** The board after the release. `items` with their files: the board names each block of them. */
  boardOf(items: readonly PlannedItem[], owner: PublicKeys): BoardState {
    const pending = items.map(({ kind, objectId, parentId, texts, values, file, order = 0 }): Change => ({
      kind, objectId, ...(parentId === undefined ? {} : { parentId }), ...(kind === 'ticket.delete' ? {} : { content: { ...texts, ...values, order } }),
      ...(file === undefined ? {} : { file: { seq: 1, epoch: 1, length: file.length, blocks: Array.from({ length: blocksFor(file.length) }, () => 'x'.repeat(BLOCK_ID)) } }),
    }));
    const mark = { seq: 1, hash: 'x'.repeat(64), time: Date.now(), author: 'x'.repeat(64) };
    return releaseTakeover({ ...emptyBoard(this.source.project.id, owner), columns: this.columns().map(({ id }) => id), texts: this.startTexts(), pending }, mark);
  }

  /** After a restored backup the owner has to be able to write the whole board down. */
  isTooLarge(board: BoardState): boolean {
    return isFull({ ...board, tickets: new Map(), texts: {}, usedIds: new Set() }, board, [{ kind: 'ticket.create', objectId: '' }]);
  }

  // ---- Comparison ----

  /** Everything in which the new project differs from what it should be, except the content of files. */
  differences(project: Project): Message[] {
    const { state } = project;
    const { name, description } = this.source.project;
    const text = (field: string): string => textOf(state.texts[field]);
    const missing = this.origin.tickets.filter((id) => !this.known.has(id));
    const attachments = new Set(this.source.tickets.flatMap(attachmentIds));
    const comments = new Set(this.source.tickets.flatMap(commentIds));
    const expected = new Set([...this.known].map((id) => this.ticketId(id)));
    return [
      ...missing.map((id) => message('The server no longer shows ticket {id}, which was there before the start', { id })),
      ...(this.origin.attachments ?? []).filter((id) => !attachments.has(id)).map((id) => message('The server no longer shows the draft, screenshot or process diagram {id}, which was there before the start', { id })),
      ...(this.origin.comments ?? []).filter((id) => !comments.has(id)).map((id) => message('The server no longer shows the comment {id}, which was there before the start', { id })),
      ...(text('name') === name && text('description') === description ? [] : [message('Name or description of the project differs')]),
      ...(isSameColumns(state.columns, text, this.columns()) ? [] : [message('The columns or their instructions differ')]),
      ...[...state.tickets.keys()].filter((id) => !expected.has(id)).map((id) => message('The new project contains the additional ticket {id}', { id })),
      ...this.source.tickets.flatMap((ticket) => this.ticketDifferences(project, ticket)),
    ];
  }

  private ticketDifferences(project: Project, ticket: SourceTicket): Message[] {
    const { id, title } = ticket;
    const [created, ...rest] = this.itemsOf(ticket);
    const taken = project.state.tickets.get(created?.objectId ?? '');
    if (created === undefined || taken === undefined) return [message('Ticket {id} "{title}" is missing', { id, title })];
    const wrong: string[] = [];
    const compare = (what: string, isEqual: boolean): void => { if (!isEqual) wrong.push(what); };
    const { [ORIGIN]: origin = '', ...texts } = created.texts ?? {};
    for (const field of ['title', 'description', 'blockedReason', HISTORY]) compare(field, textOf(taken.texts[field]) === (texts[field] ?? ''));
    const sorted = (value: unknown): string => JSON.stringify(Array.isArray(value) ? [...value as string[]].sort() : value);
    for (const [field, value] of Object.entries(created.values ?? {})) {
      if (field !== 'assignee') compare(field, sorted(taken[field as keyof BoardTicket]) === sorted(value));
    }

    const given = originOfTicket(taken);
    // Whether the assignment was kept was decided when the ticket was written; the members can be others since
    const withoutKept = (each: TicketOrigin | null): string => JSON.stringify(each, (key, value: unknown) => (key === 'kept' ? undefined : value));
    compare('original author and times', withoutKept(given) === withoutKept(JSON.parse(origin) as TicketOrigin));
    const wasReleased = taken.revisions.some(({ field, after }) => field === 'assignee' && after === null);
    compare('assignee', given?.assignee?.kept === true ? taken.assignee === ticket.assigneeId || (taken.assignee === null && wasReleased) : taken.assignee === null);

    compare('deletion', (taken.deleted !== null) === (ticket.deletion !== null));
    const comments = rest.filter(({ kind }) => kind === 'comment.create').map(({ objectId, texts: written }) => [objectId, written?.['body'], written?.[ORIGIN]]);
    compare('comments', JSON.stringify(comments) === JSON.stringify(taken.comments.map((each) => [each.id, textOf(each.body), textOf(each.origin)])));
    wrong.push(...attachmentDifferences(taken, rest));
    return wrong.length === 0 ? [] : [message('Ticket {id} "{title}" differs in: {fields}', { id, title, fields: wrong })];
  }
}

/** With their instructions. */
export const isSameColumns = (present: readonly string[], text: (field: string) => string, wanted: readonly ColumnDef[]): boolean =>
  JSON.stringify(present.map((id) => [id, text(titleField(id)), text(instructionField(id))])) === JSON.stringify(wanted.map(({ id, title, instruction = '' }) => [id, title, instruction]));

/** Agent whose open tickets already hold a group in the new project. Deleted ones have no assignee. */
export function holderOf({ state }: Project, group: string): string | undefined {
  const { last: finished } = boundsOf(state);
  // Nothing of a running takeover is on the board yet
  const written = state.pending.flatMap(({ kind, content }) => (kind === 'ticket.create' && content?.['group'] === group && content['column'] !== finished ? [content['assignee']] : []));
  return written.find((assignee) => typeof assignee === 'string');
}

// ---- Reading what is written next to taken over content ----

export function originOfProject(project: Project): ProjectOrigin {
  const origin = readOrigin(project.state.texts[ORIGIN]) as ProjectOrigin | null;
  if (origin === null) throw new Error('The start of this takeover cannot be read. Reject it and start again');
  return origin;
}

export const originOfTicket = ({ texts }: BoardTicket): TicketOrigin | null => readOrigin(texts[ORIGIN]) as TicketOrigin | null;

/** Empty if the ticket was not taken over, or had no changes. */
export const historyOf = ({ texts }: BoardTicket): EarlierChange[] => (readOrigin(texts[HISTORY]) as EarlierChange[] | null) ?? [];

export const originOfComment = ({ origin }: BoardTicket['comments'][number]): CommentOrigin | null => readOrigin(origin) as CommentOrigin | null;

/** Where nothing but a comment can hold the earlier changes. */
export function describeHistory(changes: readonly EarlierChange[]): string {
  const quoted = (text: string): string => (text === '' ? '(empty)' : JSON.stringify(text));
  return ['Earlier changes, not signed by the original authors:', ...changes.map(({ author, time, field, before, after }) => `${time} UTC, ${author ?? 'a person'}, ${field}: ${quoted(before)} → ${quoted(after)}`)].join('\n\n');
}

/** For the history of a ticket. */
export function describeOrigin({ author, createdAt, updatedAt, assignee, deletion }: TicketOrigin): string {
  const by = (name: string | null): string => name ?? 'a person';
  const list = (references: readonly Reference[]): string => references.map((each) => ('id' in each ? each.id : `${each.ticket} (project ${each.project})`)).join(', ');
  return [
    `Taken over from a project without encryption, not signed by the original authors. Created by ${by(author)} on ${createdAt} UTC, last changed on ${updatedAt} UTC.`,
    ...(assignee?.kept === false ? [`Was assigned to ${assignee.name}.`] : []),
    ...(deletion === null ? [] : [
      `Deleted by ${by(deletion.author)} on ${deletion.time} UTC.`,
      ...(deletion.dependsOn.length > 0 ? [`Depended on ${list(deletion.dependsOn)}.`] : []),
      ...(deletion.neededBy.length > 0 ? [`Needed by ${list(deletion.neededBy)}.`] : []),
    ]),
  ].join(' ');
}
