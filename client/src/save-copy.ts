import { createHmac } from 'node:crypto';
import { HISTORY, ORIGIN } from '../../src/e2e/board.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover.js';
import { message, MessageError } from './message.js';
import type { Project, Workspace } from './project.js';
import { parse, type DraftOrigin, type PlannedItem, type SourceFile } from './take-over-attachments.js';
import { blockers, describeHistory, inParts, TakeoverPlan, type EarlierChange, type TicketOrigin } from './take-over-plan.js';

/** Where the content comes from. */
export interface CopySource {
  readonly source: TakeoverSource;
  /** Said at each ticket. */
  readonly about: (origin: TicketOrigin) => string;
  readonly read: (file: SourceFile) => Promise<{ field: string; content: Buffer }>;
}

/**
 * All new ids follow from this. Only the owner can calculate it: a member who knows an
 * id beforehand could use it in a shared project, and the server could connect old and new ids.
 */
export function seedOf({ identity }: Workspace, source: TakeoverSource): string {
  return createHmac('sha256', Buffer.from(identity.keys.secretKeys.ed25519, 'base64')).update('saved-copy').update(JSON.stringify(source)).digest('hex');
}

/** What an earlier attempt has begun. Never a project that somebody else can read. */
export async function begunCopy(workspace: Workspace, plan: TakeoverPlan): Promise<Project | undefined> {
  const [first] = plan.columns();
  return (await workspace.refresh()).find(({ state }) => state.deleted === null && state.list?.members.every(({ computer }) => computer === true) === true && state.columns.includes(first?.id ?? ''));
}

/**
 * Copies tickets with everything at them into a new encrypted project. Only the owner is
 * a member: any list of members here may be old or forged. All ids follow from the
 * content, so a repeated attempt continues where it was interrupted.
 */
export async function saveCopy(workspace: Workspace, from: CopySource): Promise<Project> {
  const plan = planOf(workspace, from);
  const problems = blockers(plan.source);
  if (problems.length > 0) throw new MessageError(message('This cannot be saved in an encrypted project:'), ...problems);
  const target = await begunCopy(workspace, plan) ?? await workspace.create(from.source.project.name, from.source.project.description, plan.columns());
  const items = itemsOf(plan, from);
  for (const part of inParts(items.filter(({ kind, objectId }) => kind === 'ticket.delete' || !target.state.usedIds.has(objectId)))) {
    await target.addTakenOver(await Promise.all(part.map(async (item) => (item.source === undefined ? item : { ...item, file: await from.read(item.source) }))), undefined, false);
  }
  // From the server and not from memory: this is what will be left
  const isComplete = await workspace.readAgain(target.id, ({ state }) => items.every(({ objectId, parentId }) => state.usedIds.has(objectId) && state.tickets.get(parentId ?? objectId)?.incomplete === false));
  if (!isComplete) throw new MessageError(message('Project {id} does not contain everything that was to be saved. Try again', { id: target.id }));
  return target;
}

function planOf(workspace: Workspace, { source }: CopySource): TakeoverPlan {
  const seed = seedOf(workspace, source);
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
function itemsOf(plan: TakeoverPlan, { about }: CopySource): PlannedItem[] {
  return plan.items().flatMap((item): PlannedItem[] => {
    const { [ORIGIN]: json, [HISTORY]: history, ...texts } = item.texts ?? {};
    if (json === undefined) return [item];
    const origin = parse(json) as TicketOrigin;
    const note = (body: string): PlannedItem => ({ kind: 'comment.create', objectId: plan.newId('about', item.objectId), parentId: item.parentId ?? item.objectId, texts: { body } });
    const by = `${String(origin.author)}, ${origin.createdAt} UTC`;
    if (item.kind === 'ticket.create') return [{ ...item, texts }, note(about(origin)), ...(history === undefined ? [] : [{ ...note(describeHistory(parse(history) as EarlierChange[])), objectId: plan.newId('history', item.objectId) }])];
    if (item.kind === 'comment.create') return [{ ...item, texts: { body: `${by}:\n\n${texts['body'] ?? ''}` } }];
    if (item.kind === 'draft.screenshot') return [{ ...item, texts }];
    return [{ ...item, texts }, note([`"${texts['title'] ?? ''}": ${by}`, ...(item.kind === 'draft.save' ? verdictsOn(parse(json) as DraftOrigin) : [])].join('\n\n'))];
  });
}
