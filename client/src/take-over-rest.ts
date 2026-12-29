import { applyEntry, emptyBoard, HISTORY, ORIGIN, type BoardState, type BoardTicket } from '../../src/e2e/board.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover.js';
import { message, MessageError, type Message } from './message.js';
import type { Project, Workspace } from './project.js';
import { begunCopy, seedOf } from './save-copy.js';
import { isSameFile, originOfDiagram, originOfDraft, parse, type DraftOrigin, type PlannedItem, type SourceFile } from './take-over-attachments.js';
import { blockers, describeHistory, describeOrigin, historyOf, inParts, originOfProject, originOfTicket, isSameColumns, TakeoverPlan, type EarlierChange, type TicketOrigin } from './take-over-plan.js';

/**
 * What the old project contains beyond the takeover. Its write protection can have been
 * interrupted by a restored backup, so this is asked before every deletion.
 */

export interface Files {
  read(source: SourceFile): Promise<{ field: string; content: Buffer }>;
  /** Called between two steps. May throw to stop there. */
  progress(done: number, total: number): void;
}
export interface Rest {
  /** Changes of the project itself, by name. */
  readonly project: readonly Message[];
  /** Each ticket with something new, changed or no longer comparable. */
  readonly tickets: readonly { readonly ticket: SourceTicket; readonly messages: readonly Message[] }[];
}

/** The new project as it was released. Work since then says nothing about the old one. */
function atRelease({ store, identity }: Workspace, project: Project): Project {
  let state: BoardState = emptyBoard(project.id, identity.owner);
  for (const { entry, contents } of store.entries(project.id)) {
    state = applyEntry(state, entry, contents, identity.owner, identity.former);
    if (entry.changes.some(({ kind }) => kind === 'takeover.release')) break;
  }
  return Object.create(project, { state: { value: state } }) as Project;
}

/** Names of agents can change without a change of the project. */
const withoutNames = (value: unknown): string => JSON.stringify(value, (key, each: unknown) => (key === 'author' ? undefined : each));
const sorted = (value: unknown): string => JSON.stringify(Array.isArray(value) ? [...value as string[]].sort() : value);
const gone = ({ id, title }: SourceTicket): Message => message('Not comparable any more, because it was deleted for good in the new project: ticket {id} "{title}"', { id, title });

/** Compares the old project with what was taken over. What is gone from the old one is no loss. */
export async function findRest(workspace: Workspace, project: Project, source: TakeoverSource, files: Files): Promise<Rest> {
  if (project.state.purged) {
    return { project: [message('Not comparable any more: name, description and columns of the project')], tickets: source.tickets.map((ticket) => ({ ticket, messages: [gone(ticket)] })) };
  }
  const released = atRelease(workspace, project);
  const plan = new TakeoverPlan(source, originOfProject(project), new Set());
  const tickets: { ticket: SourceTicket; messages: Message[] }[] = [];
  for (const [index, ticket] of source.tickets.entries()) {
    files.progress(index, source.tickets.length);
    const messages = await ticketChanges(released, plan, ticket, files);
    if (messages.length > 0) tickets.push({ ticket, messages });
  }
  return { project: projectChanges(released, plan), tickets };
}

function projectChanges(released: Project, plan: TakeoverPlan): Message[] {
  const { state } = released;
  const { name, description } = plan.source.project;
  const text = (field: string): string => released.text(state.sealed[field], 'project', released.id, field);
  return [
    ...(text('name') === name ? [] : [message('Changed: the name of the project, now "{name}"', { name })]),
    ...(text('description') === description ? [] : [message('Changed: the description of the project')]),
    ...(isSameColumns(state.columns, text, plan.columns()) ? [] : [message('Changed: the columns or their instructions, now {columns}', { columns: plan.source.project.columns.map(({ title }) => title).join(', ') })]),
  ];
}

async function ticketChanges(released: Project, plan: TakeoverPlan, ticket: SourceTicket, files: Files): Promise<Message[]> {
  const { id, title } = ticket;
  const taken = released.state.tickets.get(plan.newId('ticket', id));
  if (taken === undefined) return [message('New: ticket {id} "{title}"', { id, title })];
  if (taken.incomplete) return [gone(ticket)];
  if (blockers({ ...plan.source, tickets: [{ ...ticket, dependsOn: [] }] }).length > 0) return [message('Changed: ticket {id} "{title}" now has content that is not valid', { id, title })];
  const [created, ...rest] = plan.itemsOf(ticket) as [PlannedItem, ...PlannedItem[]];
  const fields = changedFields(released, taken, ticket, created);
  const found = fields.length === 0 ? [] : [message('Changed: ticket {id} "{title}": {fields}', { id, title, fields })];
  for (const item of rest) {
    const what = await itemChange(released, taken, ticket, item, files);
    if (what !== null) found.push(message(what.text, { id, title, ...what.values }));
  }
  return found;
}

function changedFields(released: Project, taken: BoardTicket, ticket: SourceTicket, { texts = {}, values = {} }: PlannedItem): string[] {
  const origin = originOfTicket(released, taken);
  const fields = [
    ...['title', 'description', 'blockedReason'].filter((field) => released.text(taken.sealed[field], 'ticket', taken.id, field) !== (texts[field] ?? '')),
    ...Object.entries(values).filter(([field, value]) => field !== 'assignee' && sorted(taken[field as keyof BoardTicket]) !== sorted(value)).map(([field]) => field),
    // The new project may have released it. What counts is who it was in the old one
    ...((origin?.assignee?.id ?? null) === ticket.assigneeId ? [] : ['assignee']),
    ...((taken.deleted !== null) === (ticket.deletion !== null) ? [] : ['deletion']),
  ];
  // Every other change is in the history as well
  return fields.length > 0 || withoutHistoryNames(historyOf(released, taken)) === withoutHistoryNames((parse(texts[HISTORY] ?? 'null') as EarlierChange[] | null) ?? []) ? fields : ['history'];
}

/** Agents and columns can have other names by now. */
const withoutHistoryNames = (changes: readonly EarlierChange[]): string =>
  JSON.stringify(changes.map(({ time, field, before, after }) => [time, field, ...(['column', 'assigneeId', 'agentId'].includes(field) ? [] : [before, after])]));

/** What is new about a comment, draft, screenshot or process diagram. */
async function itemChange(released: Project, taken: BoardTicket, { drafts }: SourceTicket, item: PlannedItem, files: Files): Promise<Message | null> {
  const { kind, objectId, texts = {}, source } = item;
  const origin = parse(texts[ORIGIN] ?? 'null') as { version: number; author: string; createdAt: string } | null;
  const isSame = (): Promise<boolean> => isSameFile(released, item, (file) => files.read(file));
  const isText = (envelope: Parameters<Project['text']>[0], type: string, field: string): boolean => released.text(envelope, type, objectId, field) === texts[field];
  if (kind === 'comment.create') {
    const known = taken.comments.find(({ id }) => id === objectId);
    return isText(known?.body, 'comment', 'body') ? null
      : message('New: comment by {author} of {time} UTC at ticket {id} "{title}"', { author: origin?.author ?? '', time: origin?.createdAt ?? '' });
  }
  if (kind === 'draft.save') {
    const known = taken.drafts.find(({ id }) => id === objectId);
    const version = known?.versions[0];
    if (known !== undefined && version !== undefined && withoutNames(originOfDraft(released, known, version)) === withoutNames(origin) && isText(version.sealed['title'], 'draft', 'title') && await isSame()) return null;
    return message('New or changed: HTML draft "{draft}", version {version}, at ticket {id} "{title}"', { draft: texts['title'] ?? '', version: origin?.version ?? 0 });
  }
  if (kind === 'draft.screenshot') {
    const isKnown = taken.drafts.some(({ versions }) => versions[0]?.screenshots.some(({ id }) => id === objectId) === true);
    if (isKnown && await isSame()) return null;
    return message('New or changed: screenshot of the HTML draft "{draft}" at ticket {id} "{title}"', { draft: drafts.find(({ id }) => id === source?.draftId)?.title ?? '' });
  }
  if (kind === 'diagram.save') {
    const known = taken.diagrams.find(({ id }) => id === objectId);
    if (known !== undefined && withoutNames(originOfDiagram(released, known)) === withoutNames(origin) && ['title', 'diagram'].every((field) => isText(known.versions[0]?.sealed[field], 'diagram', field))) return null;
    return message('New or changed: process diagram "{diagram}", version {version}, at ticket {id} "{title}"', { diagram: texts['title'] ?? '', version: origin?.version ?? 0 });
  }
  // The deletion is part of the ticket itself
  return null;
}

// ---- Saving ----

/**
 * Copies these tickets into a new encrypted project. It is no takeover: the old project
 * already has one. Only the owner is a member. The list of the project that was taken over
 * can name somebody who was removed since, or whom a thief of earlier keys has added, and a
 * member could write there before everything is saved. All ids follow from the content, so a
 * repeated attempt continues where it was interrupted.
 */
export async function saveRest(workspace: Workspace, source: TakeoverSource, files: Files): Promise<Project> {
  const plan = planOf(workspace, source);
  const problems = blockers(plan.source);
  if (problems.length > 0) throw new MessageError(message('This cannot be saved in an encrypted project:'), ...problems);
  // Next to the project that was taken over, so not with the same name
  const target = await begunCopy(workspace, plan) ?? await workspace.create(`${source.project.name} (2)`, source.project.description, plan.columns());
  const items = itemsOf(plan);
  const parts = inParts(items.filter(({ kind, objectId }) => kind === 'ticket.delete' || !target.state.usedIds.has(objectId)));
  for (const [index, part] of parts.entries()) {
    files.progress(index, parts.length);
    await target.addTakenOver(await Promise.all(part.map(async (item) => (item.source === undefined ? item : { ...item, file: await files.read(item.source) }))), undefined, false);
  }
  // From the server and not from memory: this is what will be left
  const isComplete = await workspace.readAgain(target.id, ({ state }) => items.every(({ objectId, parentId }) => state.usedIds.has(objectId) && state.tickets.get(parentId ?? objectId)?.incomplete === false));
  if (!isComplete) throw new MessageError(message('Project {id} does not contain everything that was to be saved. The old project was not deleted', { id: target.id }));
  return target;
}

function planOf(workspace: Workspace, source: TakeoverSource): TakeoverPlan {
  const seed = seedOf(workspace, source);
  const byId = new Map(source.tickets.map((ticket) => [ticket.id, ticket]));
  const [first = '', last = ''] = [source.project.columns[0]?.id, source.project.columns.at(-1)?.id];
  const savedDependencies = ({ dependsOn }: SourceTicket): SourceTicket[] => dependsOn.flatMap((id) => byId.get(id) ?? []);
  const columns = new Map<string, string>();
  // Reopening a ticket could break the rule for dependencies in the old project, for a whole chain of them
  const columnOf = (ticket: SourceTicket): string => {
    const known = columns.get(ticket.id);
    if (known !== undefined) return known;
    columns.set(ticket.id, first);
    const column = savedDependencies(ticket).some((other) => columnOf(other) !== last) ? first : ticket.column;
    columns.set(ticket.id, column);
    return column;
  };
  const tickets = source.tickets.map((ticket): SourceTicket => ({ ...ticket, dependsOn: savedDependencies(ticket).map(({ id }) => id), column: columnOf(ticket) }));
  return new TakeoverPlan({ ...source, tickets }, { id: source.project.id, seed, tickets: [], groups: {} }, new Set());
}

/** Nobody signed them, so they must not count as a review or approval. */
function verdictsOn({ review, approvedAt }: DraftOrigin): string[] {
  return [
    ...(review === null ? [] : [`Review by ${review.author} on ${review.createdAt} UTC: ${review.status}`, review.findings]),
    ...(approvedAt === null ? [] : [`Approved on ${approvedAt} UTC. That does not count here, because nobody signed it.`]),
  ];
}

/** Only a takeover can state an origin. Here the owner writes it down in comments. */
function itemsOf(plan: TakeoverPlan): PlannedItem[] {
  return plan.items().flatMap((item): PlannedItem[] => {
    const { [ORIGIN]: json, [HISTORY]: history, ...texts } = item.texts ?? {};
    if (json === undefined) return [item];
    const origin = parse(json) as TicketOrigin;
    const about = (body: string): PlannedItem => ({ kind: 'comment.create', objectId: plan.newId('about', item.objectId), parentId: item.parentId ?? item.objectId, texts: { body } });
    const by = `${String(origin.author)}, ${origin.createdAt} UTC`;
    if (item.kind === 'ticket.create') return [{ ...item, texts }, about(describeOrigin(origin)), ...(history === undefined ? [] : [{ ...about(describeHistory(parse(history) as EarlierChange[])), objectId: plan.newId('history', item.objectId) }])];
    if (item.kind === 'comment.create') return [{ ...item, texts: { body: `${by}:\n\n${texts['body'] ?? ''}` } }];
    if (item.kind === 'draft.screenshot') return [{ ...item, texts }];
    return [{ ...item, texts }, about([`"${texts['title'] ?? ''}": ${by}`, ...(item.kind === 'draft.save' ? verdictsOn(parse(json) as DraftOrigin) : [])].join('\n\n'))];
  });
}
