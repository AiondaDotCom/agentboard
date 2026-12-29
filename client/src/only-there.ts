import { createHash } from 'node:crypto';
import { ORIGIN } from '../../src/e2e/board.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import { ServerError, type Api } from './api.js';
import { message, MessageError, type Message } from './message.js';
import type { Project, Workspace } from './project.js';
import type { Read } from './reading.js';
import { Rescue } from './rescue.js';
import { route } from './route.js';
import { parse, type PlannedItem } from './take-over-attachments.js';
import { TakeoverPlan, type ProjectOrigin, type TicketOrigin } from './take-over-plan.js';

/**
 * What only the new project of a takeover has. Rejecting hides it and deleting for good
 * removes it, so the owner saves it first or gives it up. Usually nothing: the old
 * project had everything. A restored backup can have set the old one back, or it is gone.
 */
export interface OnlyThere {
  /** Names exactly this list. The owner confirms it, and not what is added meanwhile. */
  readonly digest: string;
  readonly isOldThere: boolean;
  readonly tickets: readonly { readonly id: string; readonly title: string; readonly parts: readonly string[] }[];
}

/** The old project as it is now. */
export async function readSource(api: Api, id: string): Promise<TakeoverSource> {
  let source: TakeoverSource & { next: number | null } | undefined;
  for (let from: number | null = 0; from !== null; from = source.next) {
    const page: TakeoverSource & { next: number | null } = await api.call('GET', route`/takeovers/${id}?from=${from}`);
    if (page.next !== null && page.next <= from) throw new MessageError(message('The server does not deliver the whole project'));
    source = { ...page, tickets: [...source?.tickets ?? [], ...page.tickets] };
  }
  return source as TakeoverSource;
}

/** Null if the server no longer has it, for example after an earlier deletion. */
export const readIfThere = (api: Api, id: string): Promise<TakeoverSource | null> => readSource(api, id).catch((error: unknown) => {
  if (error instanceof ServerError && error.status === 404) return null;
  throw error;
});

/** In all histories the server has, also in those that do not count. `source` is the old project. */
export async function onlyThere(workspace: Workspace, projectId: string, source: string): Promise<OnlyThere> {
  const old = await readIfThere(workspace.api, source);
  const changes = await new Rescue(workspace).changes(projectId);
  const start = changes.find(({ change }) => change.kind === 'project.create');
  const origin = parse(start?.texts[ORIGIN] ?? 'null') as ProjectOrigin | null;
  // Without the start nobody knows which ids belong together. Then everything counts as new
  const plan = old === null || origin === null ? null : new TakeoverPlan(old, origin, new Set());
  const known = new Map((plan === null ? [] : plan.source.tickets).map((ticket) => [plan?.newId('ticket', ticket.id), ticket]));
  const byTicket = new Map<string, Read[]>();
  for (const each of changes) if (each.ticketId !== null) byTicket.set(each.ticketId, [...byTicket.get(each.ticketId) ?? [], each]);
  const tickets = [...byTicket].flatMap(([id, all]) => {
    const ticket = known.get(id);
    const parts = plan === null || ticket === undefined ? ['the whole ticket'] : partsOf(all, plan, ticket);
    const title = all.filter(({ change, texts }) => change.objectId === id && texts['title'] !== undefined).at(-1)?.texts['title'] ?? id;
    return parts.length === 0 ? [] : [{ id, title, parts }];
  });
  // The end of a restore writes everything down again, also what nobody has changed
  const stateOf = ({ texts, values }: Pick<Read, 'texts' | 'values'>): string => JSON.stringify([Object.entries(texts).filter(([field]) => field !== ORIGIN).sort(([a], [b]) => (a < b ? -1 : 1)), values['columns']]);
  const isChanged = (each: Read): boolean => each.change.kind === 'project.update' || (each.change.kind === 'project.state' && (start === undefined || stateOf(each) !== stateOf(start)));
  const project = changes.some(isChanged);
  const all = project ? [{ id: projectId, title: changes.filter(({ change, texts }) => change.objectId === projectId && texts['name'] !== undefined).at(-1)?.texts['name'] ?? projectId, parts: ['name, description or columns of the project'] }, ...tickets] : tickets;
  return { digest: createHash('sha256').update(JSON.stringify([old !== null, all, changes.length])).digest('hex'), isOldThere: old !== null, tickets: all };
}

const sorted = (value: unknown): string => JSON.stringify(Array.isArray(value) ? [...value as string[]].sort() : value);

/** What the old ticket lacks. If it is newer than the copy, it is no loss. */
function partsOf(changes: readonly Read[], plan: TakeoverPlan, ticket: SourceTicket): string[] {
  const planned = new Map(plan.itemsOf(ticket).filter(({ kind }) => kind !== 'ticket.delete').map((item) => [item.objectId, item]));
  const parts = new Set<string>();
  /** Copies of an earlier version than the old project has now. */
  const superseded = new Set<string>();
  const drafts = new Map(changes.filter(({ change }) => change.kind === 'draft.save').map(({ hash, change }) => [hash, change.objectId]));
  for (const { change: { kind, objectId, refers }, texts, values } of changes) {
    const item = planned.get(objectId);
    if (kind === 'ticket.create' && isOlder(item as PlannedItem, ticket, texts, values)) parts.add('fields');
    if (kind === 'ticket.update' && Object.keys({ ...texts, ...values }).some((field) => field !== 'assignee')) parts.add('fields');
    if (kind === 'comment.create' && item === undefined) parts.add('comments');
    if (kind === 'draft.save' || kind === 'diagram.save') {
      const [copy, now] = [texts[ORIGIN], item?.texts?.[ORIGIN]].map((json) => parse(json ?? 'null') as { version: number; createdAt: string } | null);
      if (copy && now && now.version > copy.version) superseded.add(objectId);
      else if (!copy || !now || now.version < copy.version || now.createdAt !== copy.createdAt) parts.add(kind === 'draft.save' ? 'drafts' : 'process diagrams');
    }
    if (kind === 'draft.review' || kind === 'draft.approve') parts.add('reviews of drafts');
    if (kind === 'draft.screenshot' && item === undefined && !superseded.has(drafts.get(refers?.hash ?? '') ?? '')) parts.add('screenshots');
  }
  return [...parts];
}

/** The old ticket was set back to a state before the copy. */
function isOlder({ texts: wanted = {}, values: planned = {} }: PlannedItem, { updatedAt }: SourceTicket, texts: Read['texts'], values: Read['values']): boolean {
  const origin = parse(texts[ORIGIN] ?? 'null') as TicketOrigin | null;
  if (origin !== null && updatedAt > origin.updatedAt) return false;
  return ['title', 'description', 'blockedReason'].some((field) => (texts[field] ?? '') !== (wanted[field] ?? ''))
    || Object.entries(planned).some(([field, value]) => field !== 'assignee' && sorted(values[field] ?? null) !== sorted(value));
}

/** The answer names the list, so that the next attempt can confirm it. */
export class OnlyThereError extends MessageError {
  constructor(readonly found: OnlyThere, ...messages: readonly Message[]) { super(...messages); }
}

const UNKNOWN_WORK = message('A backup was restored. Unknown work can still be on computers that were switched off. After the deletion they remove their copies as well.');

/** Deletes a project for good. If it was a rejected takeover, only after the owner has confirmed what is lost with it. */
export async function purgeProject(workspace: Workspace, project: Project, deletion: Parameters<Project['purge']>[0], accepted: string | undefined): Promise<void> {
  const { takeover, closing } = project.state;
  if (takeover?.status === 'rejected') {
    const found = await onlyThere(workspace, project.id, takeover.source);
    if ((found.tickets.length > 0 || closing !== null) && accepted !== found.digest) {
      throw new OnlyThereError(found, ...(found.tickets.length === 0 ? [] : [
        message(found.isOldThere ? 'This project has something the old one does not have. You can bring it into a new project first:'
          : 'The old project does not exist any more, so all of this is only here. You can bring it into a new project first:'),
        ...found.tickets.map(({ id, title, parts }) => message('{id} "{title}": {parts}', { id, title, parts })),
      ]), ...(closing === null ? [] : [UNKNOWN_WORK]));
    }
  }
  await project.purge(deletion);
}
