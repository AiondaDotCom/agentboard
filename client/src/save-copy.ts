import { createHmac } from 'node:crypto';
import { HISTORY, ORIGIN, type Change, type FileRef } from '../../src/e2e/board.js';
import { E2eError } from '../../src/e2e/encoding.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { ColumnDef } from '../../src/types.js';
import { message, MessageError } from './message.js';
import { startOf, type Project, type Workspace } from './project.js';
import { filesIn, loadFiles, parse, type DraftOrigin, type PlannedItem, type SourceFile } from './take-over-attachments.js';
import { blockers, describeHistory, inParts, TakeoverPlan, type EarlierChange, type TicketOrigin } from './take-over-plan.js';

/** Where the content comes from. */
export interface CopySource {
  readonly source: TakeoverSource;
  /** Said at each ticket. */
  readonly about: (origin: TicketOrigin) => string;
  readonly read: (file: SourceFile) => Promise<Buffer>;
}

/**
 * All new ids follow from this. Only the owner can calculate it: a member who knows an
 * id beforehand could use it in a shared project, and the server could connect old and new ids.
 * `content` is everything that is going to be written, so that another file makes another copy.
 */
export function seedOf({ identity }: Workspace, source: TakeoverSource, content: readonly unknown[]): string {
  return createHmac('sha256', Buffer.from(identity.keys.secretKeys.ed25519, 'base64')).update('saved-copy').update(JSON.stringify([source, content])).digest('hex');
}
/** For a look at the content before its seed is known. */
export const NO_SEED = '00';

/** Tickets it depends on that are not copied with it. */
export const leftOut = ({ tickets }: TakeoverSource, { dependsOn }: SourceTicket): string[] => dependsOn.filter((id) => !tickets.some((ticket) => ticket.id === id));

/** Everything a copy has to contain. */
export interface Wanted {
  readonly name: string; readonly description: string; readonly columns: readonly ColumnDef[];
  readonly items: readonly PlannedItem[];
  readonly read: (file: SourceFile) => Promise<Buffer>;
}

/**
 * What an earlier attempt has begun, or a new project. Never one that somebody else can read, and
 * none that can no longer become complete: an id is used only once, also if its ticket was deleted for good.
 */
export async function copyFor(workspace: Workspace, wanted: Wanted): Promise<Project> {
  const { name, description, columns, items } = wanted;
  for (const project of await workspace.refresh()) {
    const { deleted, members, columns: present } = project.state;
    if (deleted !== null || !members.every(({ computer }) => computer === true) || !present.includes(columns[0]?.id ?? '')) continue;
    const missing = new Set(project.notTaken(items));
    if (await isSaved(project, { ...wanted, items: items.filter((item) => !missing.has(item)) })) return project;
  }
  return workspace.create(name, description, columns);
}

/**
 * Copies tickets with everything at them into a new encrypted project. Only the owner is
 * a member: any list of members here may be old or forged. All ids follow from the
 * content, so a repeated attempt continues where it was interrupted.
 */
export async function saveCopy(workspace: Workspace, from: CopySource): Promise<Project> {
  const { read, digests } = await loadFiles(filesIn(from.source.tickets), from.read);
  const plan = planOf(from, seedOf(workspace, from.source, [itemsOf(planOf(from, NO_SEED), from), digests]));
  const problems = blockers(plan.source);
  if (problems.length > 0) throw new MessageError(message('This cannot be saved in an encrypted project:'), ...problems);
  const items = itemsOf(plan, from);
  const wanted: Wanted = { ...from.source.project, columns: plan.columns(), items, read };
  const target = await copyFor(workspace, wanted);
  for (const part of inParts(target.notTaken(items))) {
    await target.addTakenOver(await Promise.all(part.map(async (item) => (item.source === undefined ? item : { ...item, file: await read(item.source) }))));
  }
  // From the server and not from memory: this is what will be left
  if (!await workspace.readAgain(target.id, (project) => isSaved(project, wanted))) throw new MessageError(message('Project {id} does not contain everything that was to be saved. Try again', { id: target.id }));
  return target;
}

/** Whether all of this was written, exactly so, and nothing of it was removed for good. Work since then may have changed it: the history still has it. */
export async function isSaved(project: Project, { name, description, columns, items, read }: Wanted): Promise<boolean> {
  const nameOf = ({ kind, objectId }: Pick<Change, 'kind' | 'objectId'>): string => `${kind}/${objectId}`;
  const written = new Map<string, Change>();
  for (const { seq } of project.entries) for (const change of project.changesAt(seq)) if (!written.has(nameOf(change))) written.set(nameOf(change), change);
  const inOrder = (content: object): string => JSON.stringify(Object.entries(content).sort(([a], [b]) => (a < b ? -1 : 1)));
  const start = written.get(nameOf({ kind: 'project.create', objectId: project.id }));
  if (inOrder(start?.content ?? {}) !== inOrder(startOf(name.trim(), description, columns))) return false;
  for (const item of items) {
    const { objectId, parentId = objectId, texts, values, source } = item;
    const change = written.get(nameOf(item));
    if (change === undefined || project.state.tickets.get(parentId)?.incomplete !== false) return false;
    if (item.kind !== 'ticket.delete' && inOrder(change.content ?? {}) !== inOrder({ ...texts, ...values })) return false;
    if (source === undefined) continue;
    try {
      if (!project.content(change.file as FileRef).equals(await read(source))) return false;
    } catch (error) {
      if (error instanceof E2eError) return false;
      throw error;
    }
  }
  return true;
}

function planOf({ source }: CopySource, seed: string): TakeoverPlan {
  const byId = new Map(source.tickets.map((ticket) => [ticket.id, ticket]));
  const [first = '', last = ''] = [source.project.columns[0]?.id, source.project.columns.at(-1)?.id];
  const copied = ({ dependsOn }: SourceTicket): SourceTicket[] => dependsOn.flatMap((id) => byId.get(id) ?? []);
  const columns = new Map<string, string>();
  // Open dependencies keep a ticket in the first column, and with it all that depend on it
  const columnOf = (ticket: SourceTicket): string => {
    const known = columns.get(ticket.id);
    if (known !== undefined) return known;
    columns.set(ticket.id, first);
    const column = copied(ticket).some((other) => columnOf(other) !== last) ? first : ticket.column;
    columns.set(ticket.id, column);
    return column;
  };
  const tickets = source.tickets.map((ticket): SourceTicket => ({ ...ticket, dependsOn: copied(ticket).map(({ id }) => id), column: columnOf(ticket) }));
  return new TakeoverPlan({ ...source, tickets }, { id: source.project.id, seed, tickets: [], groups: {} }, new Set());
}

/** They were made for the old project, so they must not count as a review or approval. */
function verdictsOn({ review, approvedAt }: DraftOrigin): string[] {
  return [
    ...(review === null ? [] : [`Review by ${review.author} on ${review.createdAt} UTC: ${review.status}`, review.findings]),
    ...(approvedAt === null ? [] : [`Approved on ${approvedAt} UTC. That does not count here.`]),
  ];
}

/** Only a takeover can state an origin. Here the owner writes it down in comments. */
function itemsOf(plan: TakeoverPlan, { source, about }: CopySource): PlannedItem[] {
  const described = (origin: TicketOrigin): string => {
    const others = leftOut(source, source.tickets.find(({ id }) => id === origin.id) as SourceTicket);
    return [about(origin), ...(others.length === 0 ? [] : [`Depends on tickets that were not copied with it: ${others.join(', ')}.`])].join('\n\n');
  };
  return plan.items().flatMap((item): PlannedItem[] => {
    const { [ORIGIN]: json, [HISTORY]: history, ...texts } = item.texts ?? {};
    if (json === undefined) return [item];
    const origin = parse(json) as TicketOrigin;
    const note = (body: string): PlannedItem => ({ kind: 'comment.create', objectId: plan.newId('about', item.objectId), parentId: item.parentId ?? item.objectId, texts: { body } });
    const by = `${String(origin.author)}, ${origin.createdAt} UTC`;
    if (item.kind === 'ticket.create') return [{ ...item, texts }, note(described(origin)), ...(history === undefined ? [] : [{ ...note(describeHistory(parse(history) as EarlierChange[])), objectId: plan.newId('history', item.objectId) }])];
    if (item.kind === 'comment.create') return [{ ...item, texts: { body: `${by}:\n\n${texts['body'] ?? ''}` } }];
    if (item.kind === 'draft.screenshot') return [{ ...item, texts }];
    return [{ ...item, texts }, note([`"${texts['title'] ?? ''}": ${by}`, ...(item.kind === 'draft.save' ? verdictsOn(parse(json) as DraftOrigin) : [])].join('\n\n'))];
  });
}
