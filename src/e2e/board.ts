import { waitingColumns } from '../columns.js';
import { COLUMN_ID_RE, PRIORITIES, WORK_TYPES } from '../types.js';
import { applyAttachment, isAttachment, type BoardDiagram, type BoardDraft } from './attachments.js';
import { E2eError, type Encodable } from './encoding.js';
import { EMPTY_CHAIN, openingHash, verifyEntry, type ChainChange, type ChainEntry, type ChainHead, type Opening } from './chain.js';
import { envelopeHash, isEnvelopeSigned, parseEnvelope, type Envelope } from './envelope.js';
import { keyId, type PublicKeys } from './keys.js';
import { memberListHash, verifyMemberList, type MemberList } from './membership.js';
import { isOwnerChange, ownerChangeProblem, ownerIn } from './owner-change.js';
import { applyClosing, CLOSE, closingOf, closingProblem, lostTexts, missingPart, partKey, type MissingPart } from './restore.js';
import { DELETE_SOURCE, isTakeoverEntry, takeoverProblem, type Takeover } from './takeover.js';

/**
 * Builds the board of an encrypted project from its signed chain.
 *
 * Server and clients run the same code: the server to enforce the board rules
 * without knowing any content, clients to check that the server did not cheat.
 */

/** What a change contains besides the hashes in the chain. Null once removed for good. */
export interface ChangeContent {
  readonly sealed?: Readonly<Record<string, Envelope>>;
  readonly plain?: Readonly<Record<string, Opening>>;
  readonly list?: MemberList;
}
export type EntryContents = readonly (ChangeContent | null)[];

/** The change is valid cryptographically but not allowed on this board. */
export class BoardRuleError extends Error {
  constructor(readonly code: 'forbidden' | 'invalid' | 'not_found' | 'group_claimed' | 'dependencies_open' | 'project_deleted' | 'changed' | 'takeover_running' | 'outdated', message: string) {
    super(message);
    this.name = 'BoardRuleError';
  }
}

export interface Revision {
  readonly seq: number;
  readonly time: number;
  readonly author: string;
  readonly field: string;
  readonly before: Encodable | Envelope;
  readonly after: Encodable | Envelope;
}

export interface BoardComment { readonly id: string; readonly author: string; readonly time: number; readonly body: Envelope | null; readonly origin: Envelope | null }

export interface Deletion { readonly seq: number; readonly hash: string; readonly time: number; readonly author: string }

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
  readonly sealed: Readonly<Record<string, Envelope>>;
  readonly comments: readonly BoardComment[];
  readonly drafts: readonly BoardDraft[];
  readonly diagrams: readonly BoardDiagram[];
  readonly revisions: readonly Revision[];
  readonly deleted: Deletion | null;
  /** Parts are missing. Fine only if the ticket is removed for good later in the chain. */
  readonly incomplete: boolean;
}

export interface Author { readonly agentId: string | null; readonly name: string; readonly keys: PublicKeys; readonly computer?: true }

export interface BoardState {
  readonly projectId: string;
  /** The owner at this point of the chain. An earlier one than the current until the project is changed to it. */
  readonly owner: PublicKeys;
  readonly head: ChainHead;
  readonly epoch: number;
  readonly columns: readonly string[];
  /** Project fields such as `name`, `description`, `column:<id>` and `instruction:<id>`. */
  readonly sealed: Readonly<Record<string, Envelope>>;
  readonly createdAt: number;
  readonly list: MemberList | null;
  /** `<epoch>/<key id>` → hash of the wrapped project key the owner signed last. */
  readonly wrappedKeys: ReadonlyMap<string, string>;
  /** Key id → agent, also of former members. The owner has the agent id null. */
  readonly authors: ReadonlyMap<string, Author>;
  readonly tickets: ReadonlyMap<string, BoardTicket>;
  readonly usedIds: ReadonlySet<string>;
  /** Set if the content came from a readable project. */
  readonly takeover: Takeover | null;
  readonly deleted: Deletion | null;
  readonly purged: boolean;
  readonly incomplete: boolean;
  /** The last entry that ended the restore of a backup. */
  readonly closing: (ChainHead & { readonly number: number }) | null;
  /** By `partKey`: content that is gone, unless its ticket is removed for good later in the chain. */
  readonly missing: ReadonlyMap<string, MissingPart>;
  /** What the owner has accepted as lost: `partKey` of contents and hashes of files. */
  readonly lost: ReadonlySet<string>;
  /** Epochs whose project key the owner has given up. */
  readonly lostEpochs: ReadonlySet<number>;
  /** Agents that were not set up again after a restore. Their tickets stay assigned. */
  readonly away: ReadonlySet<string>;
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
const OWNER_KINDS = new Set([CLOSE, 'owner.change', 'project.create', 'project.restore', 'project.purge', 'members.update', 'ticket.restore', 'ticket.purge', 'takeover.start', 'takeover.release', 'takeover.reject', DELETE_SOURCE, 'draft.approve']);
/**
 * All a project still accepts after it was removed for good: decisions of the owner,
 * each as an entry of its own, without content, new epoch, member list or keys. None opens it again.
 */
const PURGED_PROJECT_KINDS = new Set([CLOSE, 'owner.change', 'takeover.reject', DELETE_SOURCE]);
const DELETED_PROJECT_KINDS = new Set([CLOSE, 'owner.change', 'members.update', 'project.restore', 'project.purge', 'ticket.purge']);
const MAX_COLUMNS = 20;
/** One spelling only, so that people and agents can use ids without regard to case. */
const ID = /^[a-z0-9-]{8,64}$/;
export const isObjectId = (id: unknown): id is string => typeof id === 'string' && ID.test(id);
const CONTENT_KINDS = new Set(['project.create', 'project.update', 'members.update', 'ticket.create', 'ticket.update', 'comment.create']);

export function emptyBoard(projectId: string, owner: PublicKeys): BoardState {
  return {
    projectId, owner, head: EMPTY_CHAIN, epoch: 1, columns: [], sealed: {}, createdAt: 0, list: null, wrappedKeys: new Map(),
    authors: new Map([[keyId(owner), { agentId: null, name: '', keys: owner }]]),
    tickets: new Map(), usedIds: new Set([projectId]), takeover: null, deleted: null, purged: false, incomplete: false,
    closing: null, missing: new Map(), lost: new Set(), lostEpochs: new Set(), away: new Set(),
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
export function ticketIdOf({ kind, objectId, parentId }: ChainChange): string | null {
  if (kind === 'comment.create' || isAttachment(kind)) return parentId ?? null;
  return kind.startsWith('ticket.') ? objectId : null;
}

/** Keeps only what belongs to a change. Anything else would be stored and passed on unchecked. */
export function parseContents(entry: ChainEntry, contents: unknown): EntryContents {
  if (!Array.isArray(contents) || contents.length !== entry.changes.length) throw new E2eError('Content does not match the signed changes');
  const fields = <T>(value: unknown, parse: (item: unknown) => T): Record<string, T> => {
    if (typeof value !== 'object' || value === null) throw new E2eError('Malformed content');
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, parse(item)]));
  };
  const opening = (item: unknown): Opening => {
    const { salt, value } = item as Opening;
    return { salt, value };
  };
  return entry.changes.map(({ kind }, index): ChangeContent | null => {
    const content = (contents as unknown[])[index];
    if (content === null) return null;
    if (typeof content !== 'object') throw new E2eError('Malformed content');
    const { sealed, plain, list } = content as { sealed?: unknown; plain?: unknown; list?: MemberList };
    return {
      ...(sealed === undefined ? {} : { sealed: fields(sealed, parseEnvelope) }),
      ...(plain === undefined ? {} : { plain: fields(plain, opening) }),
      ...(kind === 'members.update' && list !== undefined ? { list } : {}),
    };
  });
}

type Draft = { -readonly [K in keyof BoardState]: BoardState[K] } & { tickets: Map<string, BoardTicket>; usedIds: Set<string>; authors: Map<string, Author> };

export interface Step {
  readonly draft: Draft;
  readonly entry: ChainEntry;
  readonly change: ChainChange;
  readonly content: ChangeContent | null;
  /** This entry, as it is noted at whatever it deletes or saves. */
  readonly deletion: Deletion;
}

/** Content must be exactly what was signed: same fields, same hashes, right place and author. */
export function checkContent({ draft, entry, change, content }: Step, objectType: string, before: Readonly<Record<string, Envelope>>): void {
  if (content === null) return;
  const same = (signed: object | undefined, given: object | undefined): boolean =>
    JSON.stringify(Object.keys(signed ?? {}).sort()) === JSON.stringify(Object.keys(given ?? {}).sort());
  if (!same(change.sealed, change.kind === 'members.update' ? { list: content.list } : content.sealed) || !same(change.plain, content.plain)) throw new E2eError('Content does not match the signed change');
  const { projectId } = draft;
  const { objectId } = change;
  for (const [field, opening] of Object.entries(content.plain ?? {})) {
    if (openingHash(opening, { projectId, objectId, field }) !== change.plain?.[field]) throw new E2eError(`Value of "${field}" was changed`);
  }
  const author = draft.authors.get(entry.author)?.keys as PublicKeys;
  for (const [field, given] of Object.entries(content.sealed ?? {})) {
    const envelope = parseEnvelope(given);
    if (envelopeHash(envelope) !== change.sealed?.[field]) throw new E2eError(`Content of "${field}" was changed`);
    if (envelope.author !== entry.author || !isEnvelopeSigned(envelope, { projectId, objectType, objectId, field }, author)) throw new E2eError(`Signature of "${field}" is invalid`);
    if (envelope.epoch !== entry.epoch) throw new E2eError(`"${field}" uses the key of another epoch`);
    if (Object.hasOwn(before, field) && envelope.version !== (before[field] as Envelope).version + 1) throw new E2eError(`Unexpected version of "${field}"`);
  }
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

function checkValue(draft: Draft, ticketId: string, field: string, value: unknown): void {
  switch (field) {
    // With a lost list of columns nobody can tell
    case 'column': rule(draft.incomplete || draft.columns.includes(value as string), 'invalid', 'Unknown column'); break;
    case 'priority': rule((PRIORITIES as readonly unknown[]).includes(value), 'invalid', `"priority" must be one of ${PRIORITIES.join(', ')}`); break;
    case 'workType': rule(value === null || (WORK_TYPES as readonly unknown[]).includes(value), 'invalid', `"work_type" must be one of ${WORK_TYPES.join(', ')}`); break;
    case 'group': rule(isTextOrNull(value), 'invalid', 'Invalid group name'); break;
    case 'assignee': rule(value === null || draft.list?.members.some((member) => member.agentId === value && member.computer !== true) === true, 'invalid', 'Tickets can only be assigned to members of the project'); break;
    default: {
      rule(Array.isArray(value) && value.length <= 100 && new Set(value).size === value.length, 'invalid', 'Dependencies must be a list of different tickets');
      for (const id of value as unknown[]) {
        const ticket = draft.tickets.get(id as string);
        rule(id !== ticketId && ticket?.deleted === null, 'invalid', 'A dependency must be another ticket of this project');
      }
    }
  }
}

function changeTicket(step: Step, before: BoardTicket | null): void {
  const { draft, entry, change, content } = step;
  const base: BoardTicket = before ?? {
    id: change.objectId, author: entry.author, createdAt: entry.time, updatedAt: entry.time, column: boundsOf(draft).first, priority: 'medium',
    workType: null, group: null, assignee: null, dependsOn: [], sealed: {}, comments: [], drafts: [], diagrams: [], revisions: [], deleted: null, incomplete: false,
  };
  checkContent(step, 'ticket', base.sealed);
  const fields = { sealed: Object.keys(change.sealed ?? {}), plain: Object.keys(change.plain ?? {}) };
  rule(fields.sealed.includes(ORIGIN) === (entry.takeover === true), 'invalid', 'Only taken over tickets have an origin, and they need one');
  rule(fields.sealed.every((field) => field === ORIGIN || (field === HISTORY && entry.takeover === true) || (TICKET_TEXTS as readonly string[]).includes(field)) && fields.plain.every((field) => (TICKET_VALUES as readonly string[]).includes(field)), 'invalid', 'Unknown ticket field');
  if (content === null) {
    draft.tickets.set(base.id, { ...base, updatedAt: entry.time, sealed: { ...base.sealed, ...lostTexts(step, base.sealed) }, incomplete: true });
    return;
  }
  const values = Object.fromEntries(Object.entries(content.plain ?? {}).map(([field, opening]) => [field, opening.value]));
  for (const [field, value] of Object.entries(values)) checkValue(draft, base.id, field, value);
  const revision = (field: string, old: Encodable | Envelope, after: Encodable | Envelope): Revision => ({ seq: entry.seq, time: entry.time, author: entry.author, field, before: old, after });
  const revisions = before === null ? [] : [
    ...Object.entries(content.sealed ?? {}).map(([field, envelope]) => revision(field, base.sealed[field] ?? null, envelope)),
    ...Object.entries(values).map(([field, value]) => revision(field, base[field as (typeof TICKET_VALUES)[number]], value)),
  ];
  const next: BoardTicket = { ...base, ...values, updatedAt: entry.time, sealed: { ...base.sealed, ...content.sealed }, revisions: [...base.revisions, ...revisions] };
  rule(next.sealed['title'] !== undefined, 'invalid', 'A ticket needs a title');
  draft.tickets.set(next.id, next);
  if ('dependsOn' in values) rule(!dependsOnItself(draft, next.id), 'invalid', 'Dependencies must not form a circle');
  // Readable projects allow reopening a dependency later, so a taken over ticket can already be further
  if (entry.takeover !== true && ('dependsOn' in values || 'column' in values)) checkDependencies(draft, next);
}

function dependsOnItself(draft: Draft, id: string): boolean {
  const seen = new Set<string>();
  const open = [...(draft.tickets.get(id) as BoardTicket).dependsOn];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (next === id) return true;
    if (!seen.has(next)) open.push(...(draft.tickets.get(next) as BoardTicket).dependsOn);
    seen.add(next);
  }
  return false;
}

/** Nothing is known about an incomplete ticket, so it cannot stand in the way. */
export function unfinishedDependencies(state: Pick<BoardState, 'columns' | 'tickets'>, ticket: BoardTicket): string[] {
  const { last } = boundsOf(state);
  return ticket.dependsOn.filter((id) => { const other = state.tickets.get(id) as BoardTicket; return !other.incomplete && other.column !== last; });
}

function checkDependencies(draft: Draft, ticket: BoardTicket): void {
  const waiting = waitingColumns(draft.columns);
  if (waiting.includes(ticket.column)) return;
  const unfinished = unfinishedDependencies(draft, ticket);
  rule(unfinished.length === 0, 'dependencies_open', `The ticket depends on unfinished tickets: ${unfinished.join(', ')}. Finish them first, remove the dependency or leave the ticket in one of these columns: ${waiting.join(', ')}`);
}

function deleteTicket(step: Step): void {
  const { draft, entry, deletion } = step;
  const ticket = ticketOf(step);
  // Dependencies end in both directions; the history keeps them
  const without = (other: BoardTicket, dependsOn: readonly string[]): BoardTicket => ({
    ...other, dependsOn, updatedAt: entry.time,
    revisions: [...other.revisions, { seq: entry.seq, time: entry.time, author: entry.author, field: 'dependsOn', before: other.dependsOn, after: dependsOn }],
  });
  for (const other of draft.tickets.values()) {
    if (other.dependsOn.includes(ticket.id)) draft.tickets.set(other.id, without(other, other.dependsOn.filter((id) => id !== ticket.id)));
  }
  draft.tickets.set(ticket.id, { ...(ticket.dependsOn.length > 0 ? without(ticket, []) : ticket), updatedAt: entry.time, deleted: deletion });
}

function restoreTicket(step: Step): void {
  const { draft, entry } = step;
  const ticket = ticketOf(step);
  const { first } = boundsOf(draft);
  const revision = (field: 'assignee' | 'column', after: Encodable): Revision[] =>
    (ticket[field] === after ? [] : [{ seq: entry.seq, time: entry.time, author: entry.author, field, before: ticket[field], after }]);
  draft.tickets.set(ticket.id, {
    ...ticket, deleted: null, assignee: null, column: first, updatedAt: entry.time,
    revisions: [...ticket.revisions, ...revision('assignee', null), ...revision('column', first)],
  });
}

/** An order must name the deletion it was given for, or later content would be lost. */
function requireSameDeletion(change: ChainChange, deletion: Deletion | null): void {
  rule(deletion !== null, 'invalid', 'Only deleted items can be removed for good');
  rule(change.refers?.seq === deletion.seq && change.refers.hash === deletion.hash, 'changed', 'It was restored and deleted again in the meantime. Check it once more before deleting it for good');
}

function updateProject(step: Step): void {
  const { draft, entry, change, content } = step;
  checkContent(step, 'project', draft.sealed);
  if (content === null) { draft.incomplete = true; draft.sealed = { ...draft.sealed, ...lostTexts(step, draft.sealed) }; return; }
  const columns = (content.plain?.['columns']?.value ?? draft.columns) as string[];
  rule(Array.isArray(columns) && columns.length >= 2 && columns.length <= MAX_COLUMNS && new Set(columns).size === columns.length && columns.every((id) => typeof id === 'string' && COLUMN_ID_RE.test(id)), 'invalid', `A board needs 2 to ${String(MAX_COLUMNS)} different columns`);
  rule(Object.keys(change.plain ?? {}).every((field) => field === 'columns'), 'invalid', 'Unknown project field');
  const sealed = { ...draft.sealed, ...content.sealed };
  const columnFields = new Set(columns.flatMap((id) => [titleField(id), instructionField(id)]));
  for (const field of Object.keys(content.sealed ?? {})) {
    rule(['name', 'description'].includes(field) || (field === ORIGIN && entry.takeover === true) || columnFields.has(field), 'invalid', 'Unknown project field');
  }
  rule(sealed['name'] !== undefined && columns.every((id) => sealed[`column:${id}`] !== undefined), 'invalid', 'A name for the project and every column is needed');
  rule([...draft.tickets.values()].every((ticket) => ticket.deleted !== null || ticket.incomplete || columns.includes(ticket.column)), 'invalid', 'Columns that still contain tickets cannot be removed');
  draft.columns = columns;
  // Texts of removed columns stay, so that their version keeps counting
  draft.sealed = sealed;
}

function updateMembers(step: Step, owner: PublicKeys): void {
  const { draft, change, content } = step;
  const list = content?.list;
  if (list === undefined) throw new E2eError('Member list is missing');
  checkContent(step, 'members', {});
  if (memberListHash(list) !== change.sealed?.['list']) throw new E2eError('Member list was changed');
  verifyMemberList(list, draft.list, draft.projectId, owner);
  draft.list = list;
  draft.epoch = list.epoch;
  draft.wrappedKeys = new Map([...draft.wrappedKeys, ...Object.entries(list.keys)]);
  for (const { agentId, name, keys, computer } of list.members) draft.authors.set(keyId(keys), { agentId, name, keys, ...(computer === undefined ? {} : { computer }) });
}

function applyChange(step: Step, line: readonly [PublicKeys, ...PublicKeys[]]): void {
  const [owner] = line;
  const { draft, entry, change, content, deletion } = step;
  const isOwner = entry.author === keyId(owner);
  rule(isOwner || !OWNER_KINDS.has(change.kind), 'forbidden', 'Only the owner may do this');
  rule(draft.deleted === null || DELETED_PROJECT_KINDS.has(change.kind) || (change.kind === 'ticket.update' && isOwner) || closingOf(entry) !== undefined || (draft.purged && PURGED_PROJECT_KINDS.has(change.kind)), 'project_deleted', 'The project is deleted');
  if (isAttachment(change.kind)) { applyAttachment(step); return; }
  if (!change.kind.startsWith('ticket.') && change.kind !== 'comment.create') rule(change.objectId === draft.projectId, 'invalid', 'Change names another project');

  rule(change.parentId === undefined || ['comment.create', 'takeover.start', DELETE_SOURCE].includes(change.kind), 'invalid', 'Only a comment belongs to another item');
  rule(change.refers === undefined || change.kind.endsWith('.purge'), 'invalid', 'Only removing for good refers to a deletion');
  rule((change.closing !== undefined) === (change.kind === CLOSE), 'invalid', 'Only a closing entry says how a restore ends');
  if (!CONTENT_KINDS.has(change.kind)) {
    rule(Object.keys({ ...change.sealed, ...change.plain }).length === 0, 'invalid', 'This kind of change has no content');
    checkContent(step, 'none', {});
  }

  switch (change.kind) {
    case 'project.create':
      rule(draft.columns.length === 0, 'invalid', 'The project already exists');
      draft.createdAt = entry.time;
      updateProject(step);
      break;
    case 'project.update': updateProject(step); break;
    // Who may sign this is decided before, see `ownerIn`
    case 'owner.change':
      draft.owner = owner;
      draft.authors.set(entry.author, { agentId: null, name: '', keys: owner });
      draft.lostEpochs = new Set([...draft.lostEpochs, ...change.epochs ?? []]);
      break;
    case 'members.update': updateMembers(step, owner); break;
    case CLOSE: applyClosing(step, line.slice(1)); break;
    case 'project.delete': rule(draft.deleted === null, 'invalid', 'The project is already deleted'); draft.deleted = deletion; break;
    case 'project.restore': rule(draft.deleted !== null, 'invalid', 'The project is not deleted'); rule(draft.takeover?.status !== 'rejected', 'invalid', 'A rejected takeover cannot be restored. Start a new one instead'); draft.deleted = null; break;
    case 'takeover.start':
      rule(change.parentId !== undefined && change.parentId !== draft.projectId, 'invalid', 'A takeover names the readable project');
      draft.takeover = { source: change.parentId, status: 'running' };
      break;
    case 'takeover.release': draft.takeover = { ...draft.takeover as Takeover, status: 'released' }; break;
    // Hides the new project for good, so that work continues in one place only
    case 'takeover.reject': draft.takeover = { ...draft.takeover as Takeover, status: 'rejected' }; draft.deleted ??= deletion; break;
    case DELETE_SOURCE:
      rule(change.parentId === draft.takeover?.source, 'invalid', 'Only the readable project of this takeover can be deleted');
      draft.takeover = { ...draft.takeover as Takeover, sourceDeleted: true };
      break;
    case 'project.purge':
      requireSameDeletion(change, draft.deleted);
      draft.tickets = new Map();
      draft.sealed = {};
      draft.incomplete = false;
      draft.purged = true;
      break;
    case 'ticket.create':
      claimId(draft, change.objectId);
      changeTicket(step, null);
      break;
    case 'ticket.update': {
      const ticket = ticketOf(step);
      rule(ticket.deleted === null, 'invalid', 'The ticket is deleted');
      changeTicket(step, ticket);
      break;
    }
    case 'ticket.delete': rule(ticketOf(step).deleted === null, 'invalid', 'The ticket is already deleted'); deleteTicket(step); break;
    case 'ticket.restore': rule(ticketOf(step).deleted !== null, 'invalid', 'The ticket is not deleted'); restoreTicket(step); break;
    case 'ticket.purge':
      requireSameDeletion(change, ticketOf(step).deleted);
      draft.tickets.delete(change.objectId);
      break;
    case 'comment.create': {
      const ticket = ticketOf(step, change.parentId);
      rule(ticket.deleted === null, 'invalid', 'The ticket is deleted');
      claimId(draft, change.objectId);
      checkContent(step, 'comment', {});
      rule(Object.keys(change.sealed ?? {}).sort().join() === (entry.takeover === true ? `body,${ORIGIN}` : 'body') && Object.keys(change.plain ?? {}).length === 0, 'invalid', 'A comment needs a text');
      const { body = null, [ORIGIN]: origin = null } = content?.sealed ?? lostTexts(step);
      const comment = { id: change.objectId, author: entry.author, time: entry.time, body, origin };
      draft.tickets.set(ticket.id, { ...ticket, comments: [...ticket.comments, comment], updatedAt: entry.time, incomplete: ticket.incomplete || content === null });
      break;
    }
    default: throw new E2eError('Unknown kind of change');
  }
}

/** Rules that concern several tickets at once and hold after every entry. */
function checkBoard(draft: Draft): void {
  if (draft.deleted !== null) return;
  const { last } = boundsOf(draft);
  const claims = new Map<string, string>();
  for (const ticket of draft.tickets.values()) {
    if (ticket.deleted !== null || ticket.incomplete || ticket.assignee === null) continue;
    rule(draft.away.has(ticket.assignee) || draft.list?.members.some((member) => member.agentId === ticket.assignee) === true, 'invalid', 'Tickets of a former member must be unassigned');
    if (ticket.group === null || ticket.column === last) continue;
    const holder = claims.get(ticket.group) ?? ticket.assignee;
    rule(holder === ticket.assignee, 'group_claimed', `Group "${ticket.group}" already belongs to another agent`);
    claims.set(ticket.group, holder);
  }
}

/**
 * Returns the board after this entry, or throws and leaves the given one untouched.
 * `confirmed` is the current owner, `former` the ones before, newest first.
 */
export function applyEntry(state: BoardState, entry: ChainEntry, contents: EntryContents, confirmed: PublicKeys, former: readonly PublicKeys[] = []): BoardState {
  const owner = ownerIn(state, entry, confirmed, former);
  const head = verifyEntry(state.head, entry, state.projectId, currentAuthor(state, entry.author, owner));
  if (contents.length !== entry.changes.length) throw new E2eError('Content does not match the signed changes');
  const isClosing = closingOf(entry) !== undefined;
  rule(!state.purged || (entry.changes.length === 1 && entry.changes.every(({ kind }) => PURGED_PROJECT_KINDS.has(kind))), 'project_deleted', 'The project was removed for good');
  rule((entry.seq === 1) === (entry.changes[0]?.kind === 'project.create'), 'invalid', 'A project starts with its creation');
  rule(entry.author === keyId(owner) || !isTakeoverEntry(entry), 'forbidden', 'Only the owner may start, release or reject a takeover');
  const problem = takeoverProblem(state.takeover, entry, contents);
  rule(problem === null, 'takeover_running', problem ?? '');
  const draft: Draft = { ...state, head, tickets: new Map(state.tickets), usedIds: new Set(state.usedIds), authors: new Map(state.authors) };
  if (entry.seq === 1) Object.assign(draft, { owner, authors: emptyBoard(state.projectId, owner).authors });

  const deletion = { ...head, time: entry.time, author: entry.author };
  // Members first: the rest of the entry already belongs to the new epoch
  entry.changes.forEach((change, index) => {
    const content = contents[index] ?? null;
    const part = content === null ? missingPart(entry, change, index, ticketIdOf(change)) : null;
    if (part !== null) draft.missing = new Map([...draft.missing, [partKey(part), part]]);
    applyChange({ draft, entry, change, content, deletion }, [owner, confirmed, ...former]);
    if (change.kind.endsWith('.purge')) draft.missing = new Map([...draft.missing].filter(([, { ticketId }]) => change.kind === 'ticket.purge' && ticketId !== change.objectId));
  });
  rule(draft.list !== null, 'invalid', 'A project needs a member list');
  const incomplete = isOwnerChange(entry) ? ownerChangeProblem(entry, state, draft.list, owner) : null;
  rule(incomplete === null, 'invalid', incomplete ?? '');
  const unclosed = isClosing ? closingProblem(entry, state, draft.epoch) : null;
  rule(unclosed === null, 'invalid', unclosed ?? '');
  if (draft.away.size > 0) draft.away = new Set([...draft.away].filter((id) => !(draft.list as MemberList).members.some(({ agentId }) => agentId === id)));
  if (entry.epoch !== draft.epoch) throw new E2eError('Entry uses the key of another epoch');
  checkBoard(draft);
  return draft;
}

/** Keys of the author if it may write now: the owner or a current member. */
function currentAuthor(state: BoardState, author: string, owner: PublicKeys): PublicKeys | undefined {
  if (author === keyId(owner)) return owner;
  return state.list?.members.find((member) => keyId(member.keys) === author)?.keys;
}

/** Items whose content is gone although nobody with the right to do so removed it. */
export function missingContent(state: BoardState): string[] {
  const tickets = [...state.tickets.values()].filter((ticket) => ticket.incomplete).map((ticket) => ticket.id);
  return state.incomplete ? [state.projectId, ...tickets] : tickets;
}
