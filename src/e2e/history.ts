import { RULES, type AccessState, type Mark } from './access.js';
import {
  applyChange, BoardRuleError, checkGroups, checkTicket, idsOf, dependsOnItself, emptyBoard, isObjectId, ORIGIN, parseChange, releaseTickets, rule,
  newTicket, type BoardState, type BoardTicket, type Change, type Draft,
} from './board.js';
import { filesOf, type DraftVersion } from './attachments.js';
import { entryHash, isBoardWritten, type Entry } from './entry.js';
import { isBlockId } from './block.js';
import type { PublicKeys } from './keys.js';
import { MissingHeadError, unpack, type OpenedChange, type PackedChange } from './payload.js';
import { isFull } from './size.js';
import type { StoredEntry } from './wire.js';

/**
 * Builds the board from the entries of a project, and decides which of them count.
 * The server cannot read the changes, so it accepts whatever is signed. An entry that
 * cannot be read or breaks a rule stays in the chain and changes nothing.
 *
 * Whether an entry counts can depend on content that is removed for good later. So
 * the owner lists with every removal what did not count until then: up to this border,
 * nobody judges again. After a loss the owner writes the whole board down once.
 */

/** `broken`: its author built it wrongly. `gone`: its head or the project key is not there. */
export type Content = { readonly changes: readonly OpenedChange[] } | { readonly broken: string } | 'gone';
export interface OpenedEntry { readonly entry: Entry; readonly content: Content }

export function openEntry({ entry, blocks }: StoredEntry, projectKey: Uint8Array | undefined): OpenedEntry {
  if (entry.blocks.length === 0) return { entry, content: { changes: [] } };
  if (projectKey === undefined || blocks[0] === null) return { entry, content: 'gone' };
  try {
    return { entry, content: { changes: unpack(entry.blocks.map(({ id }) => id), blocks, entry, projectKey) } };
  } catch (error) {
    return { entry, content: error instanceof MissingHeadError ? 'gone' : { broken: (error as Error).message } };
  }
}

const draftOf = (state: BoardState): Draft => ({ ...state, tickets: new Map(state.tickets), usedIds: new Set(state.usedIds) });
const markOf = (entry: Entry): Mark => ({ seq: entry.seq, hash: entryHash(entry), time: entry.time, author: entry.author });
const changesOf = ({ entry, content }: OpenedEntry): Change[] => {
  if (content === 'gone') return [];
  rule('changes' in content, 'invalid', 'broken' in content ? content.broken : '');
  return content.changes.map((change) => parseChange(change, entry.seq, entry.epoch));
};

const FULL = 'This project is full: its board would not fit into one entry any more, and after a restored backup nobody could go on with it. Delete old tickets for good, or continue in a new project';

/** Takes back what a change did before it failed. A change deletes at most as its last step, so the order stays. */
class Undoable extends Map<string, BoardTicket> {
  private changed: [string, BoardTicket | undefined][] = [];
  override set(id: string, ticket: BoardTicket): this {
    // Not there yet while the map is filled
    (this.changed as typeof this.changed | undefined)?.push([id, this.get(id)]);
    return super.set(id, ticket);
  }
  begin(): void { this.changed = []; }
  undo(): void {
    for (const [id, before] of this.changed.reverse()) if (before === undefined) this.delete(id); else super.set(id, before);
  }
}

/**
 * Applies what is left of an entry that counts, without judging it. The owner has said that it
 * counts, so a change whose target is gone does nothing, and the others stay.
 */
function applySettled(state: BoardState, changes: readonly Change[], { admin }: Entry, mark: Mark, isOwner: boolean): BoardState {
  const tickets = new Undoable(state.tickets);
  const draft: Draft = { ...draftOf(state), tickets };
  for (const change of changes) {
    // Never without its order, even if the owner has forgotten to list the entry
    if (change.kind === 'ticket.purge' && admin?.remove === undefined) continue;
    const isNew = !draft.usedIds.has(change.objectId);
    tickets.begin();
    try {
      applyChange({ draft, change, mark, isTakenOver: false }, isOwner);
    } catch {
      // Whatever is wrong with it is the same for everyone, and must not stop anybody
      tickets.undo();
      if (isNew) draft.usedIds.delete(change.objectId);
    }
  }
  return draft;
}

function applyStrictly(state: BoardState, changes: readonly Change[], entry: Entry, mark: Mark, isOwner: boolean): BoardState {
  const { remove } = entry.admin ?? {};
  const isRemoval = changes.some(({ kind }) => kind === 'ticket.purge');
  rule(!isRemoval || remove !== undefined, 'invalid', 'Removing for good needs the list of what is removed');
  rule(remove === undefined || changes.every(({ kind }) => kind === 'ticket.purge'), 'invalid', 'Removing for good is an entry of its own');
  rule(changes.length > 0 || entry.blocks.length === 0 || remove !== undefined, 'invalid', 'The entry changes nothing');
  rule(changes.every(({ kind }) => kind !== 'project.create'), 'invalid', 'The project already exists');
  const draft = draftOf(state);
  for (const change of changes) applyChange({ draft, change, mark, isTakenOver: false }, isOwner);
  checkGroups(draft);
  rule(!isFull(state, draft, changes), 'invalid', FULL);
  return draft;
}

// ---- Takeover ----

const PHASES: readonly (readonly string[])[] = [['ticket.create'], ['comment.create'], ['draft.save', 'diagram.save'], ['draft.screenshot'], ['ticket.delete']];

/**
 * Everything a takeover wrote becomes the board at once, in an order that does not
 * depend on how it was spread over the entries. All of it counts, or nothing.
 */
export function releaseTakeover(state: BoardState, mark: Mark): BoardState {
  const items = state.pending.map((change) => {
    // `order` is the place in the readable project. Without content there is none, and nobody will see it
    const isKnown = change.content !== null && change.content !== undefined;
    const { order = isKnown ? undefined : 0, ...content } = change.content ?? {};
    rule(Number.isSafeInteger(order), 'invalid', 'A part of the takeover has no place');
    return { change: isKnown ? { ...change, content } : change, order: order as number };
  });
  const phases = PHASES.map((kinds) => items.filter(({ change }) => kinds.includes(change.kind)).sort((a, b) => a.order - b.order || (a.change.objectId < b.change.objectId ? -1 : 1)));
  rule(phases.flat().length === items.length, 'invalid', 'This change does not belong to a takeover');
  const draft = draftOf(state);
  const run = (change: Change, isTakenOver = true): void => { applyChange({ draft, change, mark, isTakenOver }, true); };
  const [tickets = [], comments = [], versions = [], screenshots = [], deletions = []] = phases;
  // What concerns other tickets or members has to wait until everything is there
  const isLater = (field: string): boolean => field === 'dependsOn' || field === 'assignee';
  for (const { change } of tickets) run(change.content === null ? change : { ...change, content: Object.fromEntries(Object.entries({ ...change.content }).filter(([field]) => !isLater(field))) });
  const ticketOf = (id: string): BoardTicket => draft.tickets.get(id) as BoardTicket;
  for (const { change: { objectId, content } } of tickets) {
    const dependsOn = content?.['dependsOn'];
    if (dependsOn === undefined) continue;
    rule(Array.isArray(dependsOn) && dependsOn.length <= 100 && new Set(dependsOn).size === dependsOn.length && dependsOn.every((id) => id !== objectId && draft.tickets.has(id as string)), 'invalid', 'A dependency must be another ticket of this project');
    draft.tickets.set(objectId, { ...ticketOf(objectId), dependsOn: dependsOn as string[] });
    rule(!dependsOnItself(draft, objectId), 'invalid', 'Dependencies must not form a circle');
  }
  for (const { change } of [...comments, ...versions, ...screenshots]) run(change);
  for (const { change: { objectId, content } } of tickets) {
    const assignee = content?.['assignee'] ?? null;
    rule(assignee === null || typeof assignee === 'string', 'invalid', 'Tickets can only be assigned to members of the project');
    draft.tickets.set(objectId, { ...ticketOf(objectId), assignee });
  }
  // Whoever was removed since the ticket was written
  releaseTickets(draft, mark, (id) => !draft.members.some(({ agentId, computer }) => agentId === id && computer !== true));
  for (const { change } of deletions) run(change);
  checkGroups(draft);
  return { ...draft, pending: [] };
}

// ---- The board as the owner writes it down after a loss ----

const PROJECT_STATE = 'state.project';
const TICKET_STATE = 'state.ticket';

/**
 * Every ticket has blocks of its own, so that it can still be removed for good alone.
 * Its deletion is in the head as well: that has to stay known when the content is gone.
 * Files stay where they are.
 */
export function stateChanges({ projectId, columns, texts, usedIds, tickets }: BoardState): PackedChange[] {
  return [
    { head: { kind: PROJECT_STATE, objectId: projectId }, content: { columns, texts, usedIds: [...usedIds] } },
    ...[...tickets.values()].map(({ id, incomplete: _, ...ticket }): PackedChange => ({
      head: { kind: TICKET_STATE, objectId: id, ...(ticket.deleted === null ? {} : { refers: { seq: ticket.deleted.seq, hash: ticket.deleted.hash } }) }, content: ticket,
    })),
  ];
}

/** Exactly these fields, as everywhere else in an entry. */
const has = (value: unknown, fields: Readonly<Record<string, 'string' | 'number' | 'text' | 'object' | 'list' | 'any'>>): boolean => {
  if (typeof value !== 'object' || value === null || !Object.keys(value).every((field) => Object.hasOwn(fields, field))) return false;
  return Object.entries(fields).every(([field, type]) => {
    const each = (value as Record<string, unknown>)[field];
    if (type === 'text') return each === null || typeof each === 'string';
    if (type === 'list') return Array.isArray(each);
    if (type === 'any') return each !== undefined;
    return type === 'object' ? typeof each === 'object' && each !== null : typeof each === type;
  });
};
const every = (value: unknown, check: (item: unknown) => boolean): boolean => (value as unknown[]).every(check);
const isText = (value: unknown): boolean => value === null || typeof value === 'string';
const isTexts = (value: unknown): boolean => every(Object.values(value as object), isText);
const isFile = (value: unknown): boolean => has(value, { seq: 'number', epoch: 'number', length: 'number', blocks: 'list' }) && every((value as { blocks: unknown }).blocks, isBlockId);
const VERSION = { seq: 'number', hash: 'string', author: 'string', time: 'number', texts: 'object' } as const;
const isVersion = (value: unknown, allowed: readonly string[], more: Parameters<typeof has>[1] = {}): boolean => has(value, { ...VERSION, ...more })
  && isTexts((value as { texts: unknown }).texts) && Object.keys((value as { texts: object }).texts).every((field) => allowed.includes(field));
const isMarkOrNull = (value: unknown): boolean => value === null || has(value, { seq: 'number', hash: 'string', author: 'string', time: 'number' });

const isDecided = ({ approvedAt, review }: { readonly approvedAt: unknown; readonly review: unknown }): boolean =>
  (approvedAt === null || typeof approvedAt === 'number') && (review === null || has(review, { author: 'string', time: 'number', text: 'text' }));

/** Complete enough that no client stumbles over it. The owner answers for what it says. */
function isTicketState(value: unknown): value is Omit<BoardTicket, 'id' | 'incomplete'> {
  if (!has(value, { author: 'string', createdAt: 'number', updatedAt: 'number', column: 'string', priority: 'string', workType: 'text', group: 'text', assignee: 'text', dependsOn: 'list', texts: 'object', comments: 'list', drafts: 'list', diagrams: 'list', revisions: 'list', deleted: 'any' })) return false;
  const { texts, comments, drafts, diagrams, revisions, deleted } = value as BoardTicket;
  const isDraftVersion = (version: unknown): boolean => isVersion(version, ['title', ORIGIN], { file: 'object', screenshots: 'list', approvedAt: 'any', review: 'any' }) && isDecided(version as DraftVersion) && isFile((version as { file: unknown }).file)
    && every((version as { screenshots: unknown }).screenshots, (shot) => has(shot, { id: 'string', author: 'string', time: 'number', info: 'text', origin: 'text', file: 'object' }) && isFile((shot as { file: unknown }).file));
  const isItem = (check: (version: unknown) => boolean, more: Parameters<typeof has>[1] = {}) => (item: unknown): boolean => has(item, { id: 'string', versions: 'list', ...more }) && (item as { versions: unknown[] }).versions.length > 0 && every((item as { versions: unknown }).versions, check);
  return isTexts(texts) && every(comments, (comment) => has(comment, { id: 'string', author: 'string', time: 'number', body: 'text', origin: 'text' }))
    && every(drafts, isItem(isDraftVersion)) && every(diagrams, (item) => isItem((version) => isVersion(version, ['title', 'diagram', ORIGIN]), { deleted: 'any' })(item) && isMarkOrNull((item as { deleted: unknown }).deleted))
    && every(revisions, (each) => has(each, { seq: 'number', time: 'number', author: 'string', field: 'string', before: 'any', after: 'any' })) && isMarkOrNull(deleted);
}

function applyState(before: BoardState, changes: readonly Change[], mark: Mark): BoardState {
  const [project, ...tickets] = changes;
  const { columns, texts, usedIds } = { ...project?.content };
  rule(project?.kind === PROJECT_STATE && project.objectId === before.projectId && has(project.content, { columns: 'list', texts: 'object', usedIds: 'list' }) && Array.isArray(usedIds) && usedIds.every((id) => typeof id === 'string'), 'invalid', 'The state of the board is incomplete');
  const draft: Draft = { ...before, columns: [], texts: {}, tickets: new Map(), usedIds: new Set([before.projectId]), pending: [], refused: refusedIn(before), gaps: new Set(), since: mark.seq, stuck: null };
  // The same rules as for any project
  applyChange({ draft, change: { kind: 'project.update', objectId: before.projectId, content: { columns, ...(texts as object) } }, mark, isTakenOver: true }, true);
  for (const change of tickets) {
    const { kind, objectId, content, refers } = change;
    rule(kind === TICKET_STATE && isObjectId(objectId) && !draft.tickets.has(objectId), 'invalid', 'The state of a ticket is incomplete');
    if (content === null) {
      // Removed for good since. Until that order comes, it only has a place
      draft.tickets.set(objectId, { ...newTicket({ draft, change, mark }), texts: { title: null }, deleted: refers === undefined ? null : { ...refers, time: mark.time, author: mark.author }, incomplete: true });
      continue;
    }
    rule(isTicketState(content) && content.deleted?.seq === refers?.seq && content.deleted?.hash === refers?.hash, 'invalid', 'The state of a ticket is incomplete');
    draft.tickets.set(objectId, { ...content, id: objectId, incomplete: false });
  }
  for (const ticket of draft.tickets.values()) {
    if (ticket.incomplete) continue;
    checkTicket(draft, ticket);
    rule(filesOf(ticket).every(({ seq }) => seq < mark.seq), 'invalid', 'A file must belong to an earlier entry');
  }
  const ids = [before.projectId, ...[...draft.tickets.values()].flatMap(idsOf)];
  rule(ids.slice(1).every(isObjectId) && new Set(ids).size === ids.length, 'invalid', 'An id is used twice');
  draft.usedIds = new Set([...usedIds, ...ids]);
  checkGroups(draft);
  return draft;
}

// ---- Entries ----

const NEWER = 'This project uses newer rules. Update agentboard-client';
const NOTED = 'The owner noted that this entry does not count';
/** What is still known about the entries before a written down board, the same for old and new copies. */
const refusedIn = ({ rejected }: AccessState): Map<number, string> => new Map([...rejected].map((seq) => [seq, NOTED]));

/**
 * `access` is the state after this entry. An entry that does not count is noted, and never stops
 * anybody. Before it is sent, `isOwn` throws the reason instead: the author has to know it.
 */
export function applyEntry(state: BoardState, access: AccessState, opened: OpenedEntry, isOwn = false): BoardState {
  const { entry, content } = opened;
  const { admin = {}, seq } = entry;
  const mark = markOf(entry);
  // What a rejected takeover contained never counts any more
  const before: BoardState = { ...state, ...access, ...(access.takeover?.status === 'rejected' ? { pending: [] } : {}) };
  if (access.purged) return { ...emptyBoard(state.projectId, state.owner), ...access };
  // Rules this version does not know could mean anything. Members and deletions still count
  if (state.rules > RULES) {
    if (isOwn && entry.blocks.length > 0) throw new BoardRuleError('invalid', NEWER);
    return { ...before, stuck: NEWER };
  }
  if (state.stuck !== null && !isBoardWritten(entry)) return before;
  const isOwner = access.authors.get(entry.author)?.agentId === null;
  const isSettled = seq <= access.border;
  const isRunning = state.takeover?.status === 'running' || (seq === 1 && access.takeover !== null);
  let next = before;
  try {
    if (access.rejected.has(seq)) throw new BoardRuleError('invalid', NOTED);
    if (content === 'gone') next = { ...before, gaps: new Set([...before.gaps, seq]) };
    const changes = changesOf(opened);
    if (isBoardWritten(entry)) next = applyState(before, changes, mark);
    else if (seq === 1) next = createProject(before, changes, mark, access.takeover !== null);
    else if (admin.takeover?.step === 'release') next = releaseTakeover(before, mark);
    else if (isRunning) next = { ...next, pending: [...before.pending, ...changes] };
    else if (content !== 'gone') next = isSettled ? applySettled(before, changes, entry, mark, isOwner) : applyStrictly(before, changes, entry, mark, isOwner);
  } catch (error) {
    if (isOwn) throw error;
    // Whatever goes wrong here goes wrong for everyone, and one member must not stop the others
    next = { ...before, refused: new Map([...before.refused, [seq, (error as Error).message]]), ...(isBoardWritten(entry) ? { stuck: `The state of the board in entry ${String(seq)} cannot be used. The owner has to write it down again. ${(error as Error).message}` } : {}) };
  }
  // From here on nobody with this version may write, before anything else follows
  if (access.rules > RULES) next = { ...next, stuck: NEWER };
  const { removed = [], members = [] } = admin.access ?? {};
  // A computer of the owner cannot have tickets, also if it was an agent before
  const gone = new Set([...removed, ...members.filter(({ computer }) => computer === true).map(({ agentId }) => agentId)]);
  if (gone.size === 0) return next;
  const draft = draftOf(next);
  releaseTickets(draft, mark, (id) => gone.has(id));
  return draft;
}

function createProject(state: BoardState, changes: readonly Change[], mark: Mark, isTakenOver: boolean): BoardState {
  const draft = draftOf(state);
  const [first, ...rest] = changes;
  rule(first?.kind === 'project.create' && (isTakenOver || rest.length === 0), 'invalid', 'A project starts with its creation');
  rule(!isTakenOver || first.content === null || typeof first.content?.[ORIGIN] === 'string', 'invalid', 'A takeover needs its origin');
  applyChange({ draft, change: first, mark, isTakenOver }, true);
  return { ...draft, pending: rest };
}

/** An entry together with the access state after it. */
export interface Step extends OpenedEntry { readonly access: AccessState }

/**
 * The board from all entries, as a new computer sees it. Has to run again after every
 * entry that moves the border: only then do all copies agree, whatever they had before.
 * Only the owner passes another `apply`, to save more after a loss before writing the board down.
 */
export function buildBoard(projectId: string, owner: PublicKeys, steps: readonly Step[], apply: typeof applyEntry = applyEntry): BoardState {
  const last = steps.at(-1);
  if (last === undefined) return emptyBoard(projectId, owner);
  const { border, rejected } = last.access;
  // Nothing before the last written down board counts
  const start = Math.max(0, steps.map(({ entry }) => isBoardWritten(entry)).lastIndexOf(true));
  const run = (state: BoardState, from: number): BoardState => {
    for (const step of steps.slice(from)) state = apply(state, { ...step.access, border, rejected }, step);
    return state;
  };
  // The board starts again there, but not which rules it follows
  const state = run({ ...emptyBoard(projectId, owner), rules: steps[start - 1]?.access.rules ?? RULES }, start);
  // If that cannot be used, what was there before it can at least still be read
  return start > 0 && state.stuck !== null && state.since === 0 ? run(buildBoard(projectId, owner, steps.slice(0, start), apply), start) : state;
}
