import { HISTORY, ORIGIN, type BoardTicket, type Text } from '../../src/e2e/board.js';
import { E2eError } from '../../src/e2e/encoding.js';
import type { ChainHead } from '../../src/e2e/entry.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import { message, MessageError, type Message } from './message.js';
import { textOf, type Project, type Workspace } from './project.js';
import { copyFor, isSaved, NO_SEED, seedOf, type Wanted } from './save-copy.js';
import { FormerNames } from './take-over-names.js';
import { filesIn, loadFiles, originOfDiagram, originOfDraft, originOfScreenshot, parse, takenFile, type DraftOrigin, type PlannedItem, type SourceFile } from './take-over-attachments.js';
import { blockers, describeHistory, describeOrigin, historyOf, inParts, originOfComment, originOfProject, originOfTicket, isSameColumns, TakeoverPlan, type EarlierChange, type TicketOrigin } from './take-over-plan.js';

/**
 * What the old project contains beyond the takeover. Its write protection can have been
 * interrupted by a restored backup, so this is asked before every deletion.
 */

export interface Files {
  read(source: SourceFile): Promise<Buffer>;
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
function atRelease(project: Project): Project {
  return project.withState(project.stateAt(project.entries.findIndex(({ admin }) => admin?.takeover?.step === 'release') + 1));
}

const sorted = (value: unknown): string => JSON.stringify(Array.isArray(value) ? [...value as string[]].sort() : value);
const gone = ({ id, title }: SourceTicket): Message => message('Not comparable any more, because it was deleted for good in the new project: ticket {id} "{title}"', { id, title });

/** Compares the old project with what was taken over. What is gone from the old one is no loss. */
export async function findRest(project: Project, source: TakeoverSource, files: Files): Promise<Rest> {
  if (project.state.purged) {
    return { project: [message('Not comparable any more: name, description and columns of the project')], tickets: source.tickets.map((ticket) => ({ ticket, messages: [gone(ticket)] })) };
  }
  const released = atRelease(project);
  const plan = new TakeoverPlan(source, originOfProject(project), new Set());
  const names = new FormerNames(plan);
  const tickets: { ticket: SourceTicket; messages: Message[] }[] = [];
  for (const [index, ticket] of source.tickets.entries()) {
    files.progress(index, source.tickets.length);
    const messages = await ticketChanges(released, plan, ticket, files, names);
    if (messages.length > 0) tickets.push({ ticket, messages });
  }
  return { project: projectChanges(released, plan), tickets };
}

function projectChanges(released: Project, plan: TakeoverPlan): Message[] {
  const { state } = released;
  const { name, description } = plan.source.project;
  const text = (field: string): string => textOf(state.texts[field]);
  return [
    ...(text('name') === name ? [] : [message('Changed: the name of the project, now "{name}"', { name })]),
    ...(text('description') === description ? [] : [message('Changed: the description of the project')]),
    ...(isSameColumns(state.columns, text, plan.columns()) ? [] : [message('Changed: the columns or their instructions, now {columns}', { columns: plan.source.project.columns.map(({ title }) => title).join(', ') })]),
  ];
}

async function ticketChanges(released: Project, plan: TakeoverPlan, ticket: SourceTicket, files: Files, names: FormerNames): Promise<Message[]> {
  const { id, title } = ticket;
  const taken = released.state.tickets.get(plan.newId('ticket', id));
  if (taken === undefined) return [message('New: ticket {id} "{title}"', { id, title })];
  if (taken.incomplete) return [gone(ticket)];
  if (blockers({ ...plan.source, tickets: [{ ...ticket, dependsOn: [] }] }).length > 0) return [message('Changed: ticket {id} "{title}" now has content that is not valid', { id, title })];
  const [created, ...rest] = plan.itemsOf(ticket) as [PlannedItem, ...PlannedItem[]];
  const fields = changedFields(taken, ticket, created, names);
  const found = fields.length === 0 ? [] : [message('Changed: ticket {id} "{title}": {fields}', { id, title, fields })];
  for (const item of rest) {
    const what = await itemChange(released, taken, ticket, item, files, names);
    if (what !== null) found.push(message(what.text, { id, title, ...what.values }));
  }
  return found;
}

function changedFields(taken: BoardTicket, ticket: SourceTicket, { texts = {}, values = {} }: PlannedItem, names: FormerNames): string[] {
  const origin = originOfTicket(taken);
  const wanted = parse(texts[ORIGIN] ?? 'null') as TicketOrigin | null;
  const [then, now] = [historyOf(taken), (parse(texts[HISTORY] ?? 'null') as EarlierChange[] | null) ?? []];
  const fields = [
    ...['title', 'description', 'blockedReason'].filter((field) => textOf(taken.texts[field]) !== (texts[field] ?? '')),
    ...Object.entries(values).filter(([field, value]) => field !== 'assignee' && sorted(taken[field as keyof BoardTicket]) !== sorted(value)).map(([field]) => field),
    // The new project may have released it. What counts is who it was in the old one
    ...((origin?.assignee?.id ?? null) === ticket.assigneeId ? [] : ['assignee']),
    ...((taken.deleted !== null) === (ticket.deletion !== null) && names.isSameDeletion(origin?.deletion ?? null, wanted?.deletion ?? null) ? [] : ['deletion']),
    // The time of the last change alone says nothing: whatever changes the content is in the history as well
    ...(names.isSameStart(origin, wanted) ? [] : ['original author and times']),
  ];
  // Every other change is in the history as well
  return fields.length > 0 || (then.length === now.length && names.isContinued(then, now)) ? fields : ['history'];
}

/** What is new about a comment, draft, screenshot or process diagram. */
async function itemChange(released: Project, taken: BoardTicket, { drafts }: SourceTicket, item: PlannedItem, files: Files, names: FormerNames): Promise<Message | null> {
  const { kind, objectId, texts = {}, source } = item;
  const origin = parse(texts[ORIGIN] ?? 'null') as { version: number; author: string; createdAt: string } | null;
  /** Null if the new project does not have it any more. */
  const isSame = async (): Promise<boolean | null> => {
    const content = await files.read(source as SourceFile);
    try {
      return takenFile(released, item).equals(content);
    } catch (error) {
      if (error instanceof E2eError) return null;
      throw error;
    }
  };
  const isText = (known: Text | undefined, field: string): boolean => textOf(known) === texts[field];
  if (kind === 'comment.create') {
    const known = taken.comments.find(({ id }) => id === objectId);
    const about = { author: origin?.author ?? '', time: origin?.createdAt ?? '' };
    if (known === undefined) return message('New: comment by {author} of {time} UTC at ticket {id} "{title}"', about);
    return isText(known.body, 'body') && names.isSameOrigin(originOfComment(known), origin) ? null : message('Changed: comment by {author} of {time} UTC at ticket {id} "{title}"', about);
  }
  if (kind === 'draft.save') {
    const known = taken.drafts.find(({ id }) => id === objectId);
    const version = known?.versions[0];
    const isEqual = version !== undefined && names.isSameOrigin(originOfDraft(version), origin) && isText(version.texts['title'], 'title') ? await isSame() : false;
    if (isEqual === true) return null;
    return isEqual === null ? message('Not comparable any more, because its content was lost in the new project: HTML draft "{draft}" at ticket {id} "{title}"', { draft: texts['title'] ?? '' })
      : message('New or changed: HTML draft "{draft}", version {version}, at ticket {id} "{title}"', { draft: texts['title'] ?? '', version: origin?.version ?? 0 });
  }
  if (kind === 'draft.screenshot') {
    const known = taken.drafts.find(({ id }) => id === item.values?.['draft'])?.versions[0]?.screenshots.find(({ id }) => id === objectId);
    const draft = drafts.find(({ id }) => id === source?.draftId)?.title ?? '';
    const isEqual = known !== undefined && isText(known.info, 'info') && names.isSameOrigin(originOfScreenshot(known), origin) ? await isSame() : false;
    if (isEqual === true) return null;
    return isEqual === null ? message('Not comparable any more, because its content was lost in the new project: screenshot of the HTML draft "{draft}" at ticket {id} "{title}"', { draft })
      : message('New or changed: screenshot of the HTML draft "{draft}" at ticket {id} "{title}"', { draft });
  }
  if (kind === 'diagram.save') {
    const known = taken.diagrams.find(({ id }) => id === objectId);
    if (known !== undefined && names.isSameOrigin(originOfDiagram(known), origin) && ['title', 'diagram'].every((field) => isText(known.versions[0]?.texts[field], field))) return null;
    return message('New or changed: process diagram "{diagram}", version {version}, at ticket {id} "{title}"', { diagram: texts['title'] ?? '', version: origin?.version ?? 0 });
  }
  // The deletion is part of the ticket itself
  return null;
}

// ---- Saving ----

export interface Saved { readonly id: string; readonly head: ChainHead }

/**
 * Copies these tickets into a new encrypted project. It is no takeover: the old project
 * already has one. Only the owner is a member. The list of the project that was taken over
 * can name somebody who was removed since, or whom a thief of earlier keys has added, and a
 * member could write there before everything is saved. All ids follow from the content, so a
 * repeated attempt continues where it was interrupted. `notes` are added to what is said about a ticket, by its old id.
 * Returns the state that was checked.
 */
export async function saveRest(workspace: Workspace, source: TakeoverSource, files: Files, notes: ReadonlyMap<string, string> = new Map()): Promise<Saved> {
  const { read, digests } = await loadFiles(filesIn(source.tickets), (file) => files.read(file));
  const plan = planOf(source, seedOf(workspace, source, [itemsOf(planOf(source, NO_SEED), notes), digests]));
  const problems = blockers(plan.source);
  if (problems.length > 0) throw new MessageError(message('This cannot be saved in an encrypted project:'), ...problems);
  // Next to the project that was taken over, so not with the same name
  const items = itemsOf(plan, notes);
  const wanted: Wanted = { name: `${source.project.name} (2)`, description: source.project.description, columns: plan.columns(), items, read };
  const target = await copyFor(workspace, wanted);
  const parts = inParts(target.notTaken(items));
  for (const [index, part] of parts.entries()) {
    files.progress(index, parts.length);
    await target.addTakenOver(await Promise.all(part.map(async (item) => (item.source === undefined ? item : { ...item, file: await read(item.source) }))));
  }
  // From the server and not from memory: this is what will be left
  const head = await workspace.readAgain(target.id, async (project) => (await isSaved(project, wanted) ? project.state.head : null));
  if (head === null) throw new MessageError(message('Project {id} does not contain everything that was to be saved. The old project was not deleted', { id: target.id }));
  return { id: target.id, head };
}

function planOf(source: TakeoverSource, seed: string): TakeoverPlan {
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
function itemsOf(plan: TakeoverPlan, notes: ReadonlyMap<string, string>): PlannedItem[] {
  return plan.items().flatMap((item): PlannedItem[] => {
    const { [ORIGIN]: json, [HISTORY]: history, ...texts } = item.texts ?? {};
    if (json === undefined) return [item];
    const origin = parse(json) as TicketOrigin;
    const about = (body: string): PlannedItem => ({ kind: 'comment.create', objectId: plan.newId('about', item.objectId), parentId: item.parentId ?? item.objectId, texts: { body } });
    const by = `${String(origin.author)}, ${origin.createdAt} UTC`;
    if (item.kind === 'ticket.create') return [{ ...item, texts }, about([describeOrigin(origin), ...[notes.get(origin.id)].filter((note) => note !== undefined)].join('\n\n')), ...(history === undefined ? [] : [{ ...about(describeHistory(parse(history) as EarlierChange[])), objectId: plan.newId('history', item.objectId) }])];
    if (item.kind === 'comment.create') return [{ ...item, texts: { body: `${by}:\n\n${texts['body'] ?? ''}` } }];
    if (item.kind === 'draft.screenshot') return [{ ...item, texts }];
    return [{ ...item, texts }, about([`"${texts['title'] ?? ''}": ${by}`, ...(item.kind === 'draft.save' ? verdictsOn(parse(json) as DraftOrigin) : [])].join('\n\n'))];
  });
}
