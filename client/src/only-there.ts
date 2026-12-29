import { createHash } from 'node:crypto';
import { HISTORY, ORIGIN } from '../../src/e2e/board.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import { ValidationError } from '../../src/services/errors.js';
import { ServerError, type Api } from './api.js';
import { message, MessageError, type Message } from './message.js';
import type { Project, Workspace } from './project.js';
import type { Read } from './reading.js';
import { Rescue } from './rescue.js';
import { route } from './route.js';
import { parse, readFile, type DraftOrigin, type PlannedItem, type SourceFile } from './take-over-attachments.js';
import { FormerNames } from './take-over-names.js';
import { isSameColumns, TakeoverPlan, type EarlierChange, type ProjectOrigin, type TicketOrigin } from './take-over-plan.js';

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

/** One thing the old project lacks. `what` is what exactly, so that the confirmation covers it. */
interface Loss { readonly part: string; readonly what: unknown }
const contentOf = ({ hash, change: { kind, objectId, file }, texts, values, unreadable }: Read): unknown => [hash, kind, objectId, texts, values, file?.blocks ?? null, unreadable];

/** In all histories the server has, also in those that do not count. `source` is the old project. */
export async function onlyThere(workspace: Workspace, projectId: string, source: string): Promise<OnlyThere> {
  const old = await readIfThere(workspace.api, source);
  const { changes, load } = await new Rescue(workspace).changesWithFiles(projectId);
  const start = changes.find(({ change }) => change.kind === 'project.create');
  const origin = parse(start?.texts[ORIGIN] ?? 'null') as ProjectOrigin | null;
  // Without the start nobody knows which ids belong together. Then everything counts as new
  const plan = old === null || origin === null ? null : new TakeoverPlan(old, origin, new Set());
  const known = new Map((plan === null ? [] : plan.source.tickets).map((ticket) => [plan?.newId('ticket', ticket.id), ticket]));
  const byTicket = new Map<string, Read[]>();
  for (const each of changes) if (each.ticketId !== null) byTicket.set(each.ticketId, [...byTicket.get(each.ticketId) ?? [], each]);
  /** Files of the copy that cannot be read. Nothing more can be lost of them, but the owner confirms the list as it is. */
  const unavailable: string[] = [];
  const isSameContent = async (item: PlannedItem, { change }: Read): Promise<boolean> => {
    let content: Buffer;
    try {
      content = load(change.file);
    } catch {
      unavailable.push(change.objectId);
      return true;
    }
    try {
      return content.equals(await readFile(workspace.api, source, item.source as SourceFile));
    } catch (error) {
      // Not there, or not what it should be
      if (error instanceof ValidationError || (error instanceof ServerError && error.status === 404)) return false;
      throw error;
    }
  };
  const names = plan === null ? null : new FormerNames(plan);
  const losses: [id: string, what: unknown][] = [];
  const tickets: OnlyThere['tickets'][number][] = [];
  for (const [id, all] of byTicket) {
    const ticket = known.get(id);
    const lost = plan === null || names === null || ticket === undefined ? all.map((each): Loss => ({ part: 'the whole ticket', what: contentOf(each) })) : await lossesOf(all, plan, ticket, names, isSameContent);
    if (lost.length === 0) continue;
    const title = all.filter(({ change, texts }) => change.objectId === id && texts['title'] !== undefined).at(-1)?.texts['title'] ?? id;
    tickets.push({ id, title, parts: [...new Set(lost.map(({ part }) => part))] });
    losses.push(...lost.map(({ what }): [string, unknown] => [id, what]));
  }
  // The end of a restore writes everything down again, also what nobody has changed
  const stateOf = ({ texts, values }: Pick<Read, 'texts' | 'values'>): string => JSON.stringify([Object.entries(texts).filter(([field]) => field !== ORIGIN).sort(([a], [b]) => (a < b ? -1 : 1)), values['columns']]);
  const isChanged = (each: Read): boolean => each.change.kind === 'project.update' || (each.change.kind === 'project.state' && (start === undefined || stateOf(each) !== stateOf(start)))
    // Without anything to compare it with, it is only here. Nothing can be lost of what nobody can read
    || (each === start && (plan === null ? !each.unreadable : !isSameProject(start, plan)));
  const ofProject = changes.filter(isChanged);
  const project = { id: projectId, title: changes.filter(({ change, texts }) => change.objectId === projectId && texts['name'] !== undefined).at(-1)?.texts['name'] ?? projectId, parts: ['name, description or columns of the project'] };
  const all = ofProject.length > 0 ? [project, ...tickets] : tickets;
  const digest = createHash('sha256').update(JSON.stringify([old !== null, all, losses, ofProject.map(contentOf), unavailable])).digest('hex');
  return { digest, isOldThere: old !== null, tickets: all };
}

function isSameProject({ texts, values }: Read, plan: TakeoverPlan): boolean {
  const { name, description } = plan.source.project;
  const columns = Array.isArray(values['columns']) ? values['columns'] as string[] : [];
  return (texts['name'] ?? '') === name && (texts['description'] ?? '') === description && isSameColumns(columns, (field) => texts[field] ?? '', plan.columns());
}

const sorted = (value: unknown): string => JSON.stringify(Array.isArray(value) ? [...value as string[]].sort() : value);

/** What the old ticket lacks. If it is newer than the copy, it is no loss. */
async function lossesOf(changes: readonly Read[], plan: TakeoverPlan, ticket: SourceTicket, names: FormerNames, isSameContent: (item: PlannedItem, copy: Read) => Promise<boolean>): Promise<Loss[]> {
  const items = plan.itemsOf(ticket).filter(({ kind }) => kind !== 'ticket.delete');
  const planned = new Map(items.map((item) => [item.objectId, item]));
  const created = items[0] as PlannedItem;
  const copied = changes.find(({ change }) => change.kind === 'ticket.create')?.texts ?? {};
  const losses: Loss[] = [];
  /** Copies of an earlier version than the old project has now. The parts of a takeover are in any order. */
  const superseded = new Set<string>();
  const versions = ({ change, texts }: Read): ({ version: number; createdAt: string } | null)[] => [texts[ORIGIN], planned.get(change.objectId)?.texts?.[ORIGIN]].map((json) => parse(json ?? 'null') as { version: number; createdAt: string } | null);
  for (const each of changes) {
    const [copy, now] = each.change.kind === 'draft.save' || each.change.kind === 'diagram.save' ? versions(each) : [];
    if (copy && now && now.version > copy.version) superseded.add(each.change.objectId);
  }
  const drafts = new Map(changes.filter(({ change }) => change.kind === 'draft.save').map(({ hash, change }) => [hash, change.objectId]));
  const isSuperseded = ({ change: { refers }, values }: Read): boolean => superseded.has(refers === undefined ? String(values['draft']) : drafts.get(refers.hash) ?? '');

  for (const each of changes) {
    const { change: { kind, objectId }, texts, values } = each;
    const item = planned.get(objectId);
    const lose = (part: string): void => { losses.push({ part, what: contentOf(each) }); };
    const isSameItem = (fields: readonly string[]): boolean => fields.every((field) => (texts[field] ?? '') === (item?.texts?.[field] ?? '')) && names.isSameOrigin(parse(texts[ORIGIN] ?? 'null'), parse(item?.texts?.[ORIGIN] ?? 'null'));
    switch (kind) {
      case 'ticket.create': for (const part of olderParts(created, ticket, texts, values, names)) lose(part); break;
      case 'ticket.update': if (Object.keys({ ...texts, ...values }).length > 0) lose('fields'); break;
      case 'ticket.delete': if (ticket.deletion === null && !laterFields(created, copied, names).has('deleted')) lose('deletion'); break;
      case 'ticket.restore': if (ticket.deletion !== null) lose('deletion'); break;
      case 'comment.create': if (item === undefined || !isSameItem(['body'])) lose('comments'); break;
      case 'draft.save': case 'diagram.save': {
        if (superseded.has(objectId)) break;
        const [copy, now] = versions(each);
        const isDraft = kind === 'draft.save';
        const { review: before = null, approvedAt: approvedBefore = null, ...rest } = { ...copy } as Partial<DraftOrigin>;
        const { review = null, approvedAt = null, ...present } = { ...now } as Partial<DraftOrigin>;
        const isSame = Boolean(copy) && Boolean(now) && names.isSameOrigin(rest, present) && ['title', 'diagram'].every((field) => (texts[field] ?? '') === (item?.texts?.[field] ?? ''));
        if (!isSame || (isDraft && !await isSameContent(item as PlannedItem, each))) lose(isDraft ? 'drafts' : 'process diagrams');
        // A later one takes its place
        const isReviewLost = before !== null && !names.isSameOrigin(before, review) && !(review !== null && review.createdAt > before.createdAt);
        if (isReviewLost || (approvedBefore !== null && (approvedAt === null || approvedAt < approvedBefore))) lose('reviews of drafts');
        break;
      }
      case 'diagram.delete': if (item !== undefined) lose('process diagrams'); break;
      case 'draft.review': case 'draft.approve': lose('reviews of drafts'); break;
      case 'draft.screenshot': if (!isSuperseded(each) && (item === undefined || !isSameItem(['info']) || !await isSameContent(item, each))) lose('screenshots'); break;
      default:
    }
  }
  return losses;
}

const historyIn = (json: string | undefined): EarlierChange[] => (parse(json ?? 'null') as EarlierChange[] | null) ?? [];

/** What was changed in the old ticket after the copy. Its history says so, and only if it begins with the one of the copy. */
function laterFields({ texts: wanted = {} }: PlannedItem, texts: Read['texts'], names: FormerNames): ReadonlySet<string> {
  const [then, now] = [historyIn(texts[HISTORY]), historyIn(wanted[HISTORY])];
  return new Set(names.isContinued(then, now) ? now.slice(then.length).map(({ field }) => field) : []);
}

/** Names of the same fields in the history of a readable project. */
const IN_HISTORY: Readonly<Record<string, string>> = { blockedReason: 'blocked_reason', workType: 'work_type', dependsOn: 'depends_on' };

/** The old ticket was set back to a state before the copy, or has gone on from there. */
function olderParts(created: PlannedItem, ticket: SourceTicket, texts: Read['texts'], values: Read['values'], names: FormerNames): string[] {
  const { texts: wanted = {}, values: planned = {} } = created;
  const [origin, present] = [texts[ORIGIN], wanted[ORIGIN]].map((json) => parse(json ?? 'null') as TicketOrigin | null) as [TicketOrigin | null, TicketOrigin | null];
  const later = laterFields(created, texts, names);
  const isOlder = (field: string, isSame: boolean): boolean => !isSame && !later.has(IN_HISTORY[field] ?? field);
  const isField = ['title', 'description', 'blockedReason'].some((field) => isOlder(field, (texts[field] ?? '') === (wanted[field] ?? '')))
    || Object.entries(planned).some(([field, value]) => field !== 'assignee' && isOlder(field, sorted(values[field] ?? null) === sorted(value)))
    || isOlder('assigneeId', (origin?.assignee?.id ?? null) === ticket.assigneeId)
    || isOlder('agentId', names.isSameStart(origin, present));
  return [
    ...(isField ? ['fields'] : []),
    ...(names.isContinued(historyIn(texts[HISTORY]), historyIn(wanted[HISTORY])) ? [] : ['history']),
    ...(origin?.deletion && isOlder('deleted', names.isSameDeletion(origin.deletion, present?.deletion ?? null)) ? ['deletion'] : []),
  ];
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
