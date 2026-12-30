import { createHash } from 'node:crypto';
import { isAttachment, type AttachmentVersion } from '../../src/e2e/attachments.js';
import { BoardRuleError, ticketIdOf, type BoardTicket, type Change } from '../../src/e2e/board.js';
import { entryHash, type ChainHead, type Entry } from '../../src/e2e/entry.js';
import type { ColumnDef, Ticket } from '../../src/types.js';
import { attachmentDetail } from './attachment-view.js';
import type { Project, TicketUpdate } from './project.js';
import { activityViews, agentOf, commentViews, projectView, revisionViews, ticketView } from './view.js';

/**
 * Nobody overwrites or deletes what they have not read. The client cannot know what an
 * agent or person has read, because it follows the server in the background. So every
 * answer that shows something completely (a list does not) names a `version_id`, and the call that builds on it names it again: number and
 * the beginning of a hash over the entry and the object. For a ticket or project that is the last entry of the chain at
 * that time, for a draft or process diagram the one that saved the version. The number
 * alone would not do: after a restored backup it can belong to other content.
 */

export const CONFLICT = 'version_conflict: ';
const CHANGED = 'Someone else has changed this since the version you have read';
const MISSING = 'expected_version has to be the `version_id` of what you have read';
const UNKNOWN = 'The version you name does not exist here. Perhaps a backup was restored since you read it, or it belongs to something else';

/** Characters of the hash. Nobody can bring about the same ones by chance or on purpose. */
const HASH_LENGTH = 16;
type ObjectType = 'project' | 'ticket' | 'draft' | 'diagram';
export const versionIdOf = ({ seq, hash }: ChainHead, type: ObjectType, id: string): string =>
  `${String(seq)}-${createHash('sha256').update(JSON.stringify([hash, type, id])).digest('hex').slice(0, HASH_LENGTH)}`;

/** What a call names as `expected_version`. In projects without encryption that is a number, which the server checks. */
export type Expected = string | number | undefined;
type Problem = typeof CHANGED | typeof MISSING | typeof UNKNOWN;

const FORMAT = /^(\d{1,15})-[0-9a-f]{16}$/;

/** The number of the entry, or what is wrong. */
function entryOf(project: Project, type: ObjectType, id: string, expected: Expected): number | Problem {
  const seq = Number(FORMAT.exec(String(expected))?.[1]);
  if (Number.isNaN(seq)) return MISSING;
  const entry = project.saved.entries[seq - 1];
  return entry !== undefined && versionIdOf({ seq, hash: entryHash(entry) }, type, id) === expected ? seq : UNKNOWN;
}

/** Refused, because the present state is not the one it was decided on. */
export class ConflictError extends BoardRuleError {
  /** `present` is the current state with its version. */
  constructor(readonly summary: Problem, readonly present: unknown, version?: string) {
    super('outdated', `${CONFLICT}${summary}. Nothing was changed. Read the present state, decide again and name ${version === undefined ? 'its version' : `"expected_version": "${version}"`}.\nPresent state: ${JSON.stringify(present)}`);
  }
}

/** The call was carried out before, or there was nothing to change. The present state is all there is to say. */
export const REPEATED = { repeated: true } as const;

interface Versioned { readonly version_id: string }

/** The answer about a ticket. The version belongs to exactly this state. */
export const withVersion = <T extends { readonly id: string }>(project: Project, view: T): T & Versioned => ({ ...view, version_id: versionIdOf(project.state.head, 'ticket', view.id) });
/** The same about the project itself: its name, description and columns. */
export const withProjectVersion = <T extends { readonly id: string }>(project: Project, view: T): T & Versioned => ({ ...view, version_id: versionIdOf(project.state.head, 'project', view.id) });

const CHANGED_LATER = 'A later step of the same batch has changed this. Read it again before you build on it';

/**
 * Answers of one step of a batch, once the common entry of all steps is saved with these
 * changes. Its hash was not known before. `done` is how many changes there were after this step. What a later one
 * has changed gets no version: that would cover something the answer does not show.
 */
export function withSavedVersions<T>(answer: T, entry: Entry, changes: readonly Change[], done: number): T {
  const head = { seq: entry.seq, hash: entryHash(entry) };
  const later = changes.slice(done);
  /** Tickets have no `ticketId`. A draft or diagram is only one part of its ticket. */
  const isChanged = ({ id, ticketId, dependsOn, columns }: { id?: unknown; ticketId?: unknown; dependsOn?: unknown; columns?: unknown }): boolean => later.some((change) =>
    (columns !== undefined ? change.kind.startsWith('project.') : ticketId === undefined ? ticketIdOf(change) === id : change.objectId === id || (change.kind === 'draft.screenshot' && change.content?.['draft'] === id))
    || (change.kind === 'ticket.delete' && Array.isArray(dependsOn) && dependsOn.includes(change.objectId)));
  const replace = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(replace);
    if (typeof value !== 'object' || value === null) return value;
    const { version_id: version, ...rest } = Object.fromEntries(Object.entries(value).map(([key, each]) => [key, replace(each)]));
    if (typeof version !== 'string') return rest;
    if (isChanged(rest)) return { ...rest, version_note: CHANGED_LATER };
    const { id, ticketId } = rest as { id?: unknown; ticketId?: unknown };
    const type = 'columns' in rest ? 'project' : ticketId === undefined ? 'ticket' : 'nodes' in rest ? 'diagram' : 'draft';
    return { ...rest, version_id: version.startsWith(`${String(entry.seq)}-`) ? versionIdOf(head, type, String(id)) : version };
  };
  return replace(answer) as T;
}

const VIEW_NAMES: Readonly<Record<string, string>> = { assignee: 'assigneeId' };

/**
 * Everything here compares with `project.saved`. What the same batch has created or
 * changed before is never a conflict, and never part of the present state, because after
 * a conflict it is not saved.
 */
const isCreatedHere = (project: Project, id: string): boolean => !project.saved.state.tickets.has(id);

/** Like `entryOf`. Before the ticket was created nobody can have read it. */
function readAt(project: Project, id: string, expected: Expected): number | Problem {
  const known = entryOf(project, 'ticket', id, expected);
  if (typeof known === 'string') return known;
  const { saved } = project;
  // The owner has written the board down after a loss: whatever was read before may be something else now
  if (known < saved.state.since) return UNKNOWN;
  const created = saved.entries.findIndex(({ seq }) => saved.changesAt(seq).some(({ kind, objectId }) => kind === 'ticket.create' && objectId === id));
  return known > created ? known : MISSING;
}
const presentOf = ({ saved }: Project, id: string): Ticket & Versioned => withVersion(saved, ticketView(saved, saved.requireTicket(id)));

/** What can be done to a ticket without having read it: nothing is lost, and the answer names what was there before. */
interface Optional { readonly isOptional?: true }

/**
 * For `Project.updateTicket`, which passes only the fields that really change. The column
 * is never checked: for a move the last one wins, and the rules of the board still hold.
 */
export function checkFields(project: Project, expected: Expected, { isOptional }: Optional = {}): (ticket: BoardTicket, changes: TicketUpdate) => void {
  return (ticket, changes) => {
    const fields = Object.keys(changes).filter((field) => field !== 'column');
    if (fields.length === 0 || (expected === undefined && (isOptional === true || isCreatedHere(project, ticket.id)))) return;
    const known = readAt(project, ticket.id, expected);
    const { revisions } = project.saved.requireTicket(ticket.id);
    const outdated = typeof known === 'string' ? fields : fields.filter((field) => revisions.some((revision) => revision.field === field && revision.seq > known));
    if (outdated.length === 0) return;
    const present = presentOf(project, ticket.id);
    throw new ConflictError(typeof known === 'string' ? known : CHANGED, { fields: outdated.map((field) => VIEW_NAMES[field] ?? field), ticket: present }, present.version_id);
  };
}

/**
 * For an assignment. A free ticket, or one of the agent itself, can be passed on unread.
 * Taking it from somebody else needs a version. Of two who want the same free ticket at
 * once, the second is refused, because this runs again on the newest state.
 */
export function checkAssignee(project: Project, expected: Expected, agentId: string | null): ReturnType<typeof checkFields> {
  return (ticket, changes) => {
    const assignee = project.saved.state.tickets.get(ticket.id)?.assignee ?? null;
    checkFields(project, expected, assignee === null || assignee === agentId ? { isOptional: true } : {})(ticket, changes);
  };
}

/** For whatever concerns the whole ticket: deleting it, or a comment that names a version. */
export function checkTicket(project: Project, expected: Expected, { isOptional }: Optional = {}): (ticket: BoardTicket) => void {
  return (ticket) => {
    if (expected === undefined && (isOptional === true || isCreatedHere(project, ticket.id))) return;
    const known = readAt(project, ticket.id, expected);
    const changes = typeof known === 'string' ? undefined : changesSince(project.saved, project.saved.requireTicket(ticket.id), known);
    if (changes?.length === 0) return;
    const present = presentOf(project, ticket.id);
    throw new ConflictError(typeof known === 'string' ? known : CHANGED, { ticket: present, changes }, present.version_id);
  };
}

/** One thing that happened to a ticket. `field` is `comment`, `attachment` or `deletion` for what is not a field. */
export interface TicketChange { readonly field: string; readonly value: string; readonly agentId: string | null }

const DELETIONS: Readonly<Record<string, string>> = { 'ticket.delete': 'deleted', 'ticket.restore': 'restored' };

/** Everything entries after `seq` have done to this ticket, also if they were about something else: a deleted dependency, or a removed agent. */
export function changesSince(project: Project, ticket: BoardTicket, seq: number): TicketChange[] {
  const revisions = revisionViews(project, ticket).reverse();
  const comments = commentViews(project, ticket);
  return project.entries.slice(seq).flatMap((entry) => {
    const agentId = agentOf(project, entry.author);
    const own = project.changesAt(entry.seq).filter((change) => ticketIdOf(change) === ticket.id);
    const fields = revisions.filter(({ id }) => id.startsWith(`${String(entry.seq)}-`));
    return [
      ...fields.map(({ field, newValue }) => ({ field, value: newValue, agentId })),
      ...own.flatMap((change): TicketChange[] => {
        if (change.kind === 'comment.create') return [{ field: 'comment', value: comments.find(({ id }) => id === change.objectId)?.body ?? '', agentId }];
        const deletion = DELETIONS[change.kind];
        if (deletion !== undefined) return [{ field: 'deletion', value: deletion, agentId }];
        return isAttachment(change.kind) ? [{ field: 'attachment', value: attachmentDetail(ticket, change, entry.seq), agentId }] : [];
      }),
    ];
  });
}

/** What a project says about itself, with its version. */
const presentProject = ({ saved }: Project): ReturnType<typeof projectView> & Versioned => withProjectVersion(saved, projectView(saved));

/** Since when the caller knows the project, or what is wrong. */
function projectReadAt(project: Project, expected: Expected): number | Problem {
  const known = entryOf(project, 'project', project.id, expected);
  return typeof known === 'number' && known < project.saved.state.since ? UNKNOWN : known;
}

/** For `Project.updateProject`, which passes only the fields that really change, such as `name` or `instruction:<column>`. */
export function checkProjectFields(project: Project, expected: Expected): (fields: readonly string[]) => void {
  return (fields) => {
    if (fields.length === 0) return;
    const known = projectReadAt(project, expected);
    const changed = typeof known === 'string' ? undefined : new Set(project.saved.entries.slice(known).flatMap(({ seq }) => project.saved.changesAt(seq).filter(({ kind }) => kind === 'project.update').flatMap(({ content }) => Object.keys(content ?? {}))));
    const outdated = changed === undefined ? fields : fields.filter((field) => changed.has(field));
    if (outdated.length === 0) return;
    const present = presentProject(project);
    throw new ConflictError(typeof known === 'string' ? known : CHANGED, { fields: outdated, project: present }, present.version_id);
  };
}

/** How many of the latest changes are named. */
const MOST_CHANGES = 20;

/** What an entry did, also if no activity names it. */
function describeEntry(project: Project, entry: Entry): { ticketId: string | null; agentId: string | null; details: string }[] {
  const activities = activityViews(project, entry).map(({ ticketId, agentId, details }) => ({ ticketId, agentId, details }));
  if (activities.length > 0) return activities;
  const details = entry.admin?.access !== undefined ? 'Changed the members or keys of the project' : project.state.refused.has(entry.seq) ? 'Wrote an entry that does not count' : 'Changed something else about the project';
  return [{ ticketId: null, agentId: agentOf(project, entry.author), details }];
}

/** Before a project is deleted with everything in it: nothing at all may have happened there. */
export function checkProject(project: Project, expected: Expected): () => void {
  return () => {
    const known = projectReadAt(project, expected);
    const changes = typeof known === 'string' ? undefined : project.saved.entries.slice(known).flatMap((entry) => describeEntry(project.saved, entry));
    if (changes?.length === 0) return;
    const present = presentProject(project);
    throw new ConflictError(typeof known === 'string' ? known : CHANGED, { project: present, ...(changes === undefined ? {} : { changes: changes.slice(-MOST_CHANGES) }) }, present.version_id);
  };
}

/** For the columns of the local board, which sends those it has shown. */
export function checkColumns(project: Project, shown: readonly ColumnDef[] | undefined): () => void {
  return () => {
    const { columns } = projectView(project);
    const textOf = (list: readonly ColumnDef[]): string => JSON.stringify(list.map(({ id, title, instruction }) => [id, title, instruction ?? '']));
    if (shown === undefined || textOf(shown) !== textOf(columns)) throw new ConflictError(shown === undefined ? MISSING : CHANGED, { columns });
  };
}

/** The same for the name. */
export function checkName(project: Project, shown: string | undefined): () => void {
  return () => {
    const { name } = projectView(project);
    if (shown !== name) throw new ConflictError(shown === undefined ? MISSING : CHANGED, { name });
  };
}

interface Attachment { readonly id: string; readonly versions: readonly AttachmentVersion[]; readonly deleted?: unknown }

/** Only process diagrams can be deleted. */
const typeOf = (item: Attachment): ObjectType => (item.deleted === undefined ? 'draft' : 'diagram');

/** The number of the version with this id, 0 if there is none. */
const numberOf = (item: Attachment | undefined, expected: Expected): number => (item?.versions.findIndex((version) => versionIdOf(version, typeOf(item), item.id) === expected) ?? -1) + 1;

/** Runs a change of a draft or process diagram that builds on version `expected`. `show` gives the answer about one version. */
export async function onVersion<T, S extends Versioned>(project: Project, item: () => Attachment | undefined, expected: Expected, show: (version: number) => S | Promise<S>, run: (expected: number) => Promise<T>): Promise<T> {
  const known = item();
  // An entry names the version it changes by its hash, which only exists once the batch is saved
  if (known?.versions.some(({ seq }) => seq > project.entries.length) === true) throw new BoardRuleError('invalid', 'This was saved earlier in the same batch. Change or delete it in a call of its own');
  const number = numberOf(known, expected);
  return conflicting(expected, () => run(number), () => number !== 0, () => show(item()?.versions.length ?? 0));
}

/**
 * Runs a change that says something about one version of a draft: a screenshot, a review or
 * an approval. It counts for the content that was looked at, so the version with this number
 * has to be the one with this id. `run` calls `check` on the newest state.
 */
export async function onSeenVersion<T, S extends Versioned>(item: () => Attachment | undefined, version: number, expected: Expected, show: (version: number) => S | Promise<S>, run: (check: (found: AttachmentVersion) => void) => Promise<T>): Promise<T> {
  let isSeen = false;
  const check = (found: AttachmentVersion): void => {
    isSeen = versionIdOf(found, 'draft', item()?.id ?? '') === expected;
    if (!isSeen) throw new BoardRuleError('outdated', 'Another version than the one looked at');
  };
  return conflicting(expected, () => run(check), () => isSeen, () => show(isSeen ? item()?.versions.length ?? 0 : version));
}

/** Turns `outdated` into a conflict with the present state. */
async function conflicting<T, S extends Versioned>(expected: Expected, run: () => Promise<T>, isKnown: () => boolean, show: () => S | Promise<S>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof BoardRuleError) || error.code !== 'outdated') throw error;
    const present = await show();
    const problem = FORMAT.test(String(expected)) ? UNKNOWN : MISSING;
    throw new ConflictError(isKnown() ? CHANGED : problem, present, present.version_id);
  }
}
