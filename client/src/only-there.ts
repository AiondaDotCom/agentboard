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

/** One version of a draft or process diagram, as a part of its ticket. Null if the old project does not have it. */
const readVersion = (api: Api, source: string, id: string, version: number): Promise<Versions | null> => api.call<Versions>('GET', route`/takeovers/${source}/versions/${id}/${version}`).catch((error: unknown) => {
  if (error instanceof ServerError && error.status === 404) return null;
  throw error;
});
type Versions = Pick<SourceTicket, 'drafts' | 'diagrams'>;

/** One thing the old project lacks. `what` is what exactly, so that the confirmation covers it. */
interface Loss { readonly part: string; readonly what: unknown }
const contentOf = ({ hash, change: { kind, objectId, file }, texts, values, unreadable }: Read): unknown => [hash, kind, objectId, texts, values, file?.blocks ?? null, unreadable];

/** In all histories the server has, also in those that do not count. `source` is the old project. */
export async function onlyThere(workspace: Workspace, projectId: string, source: string): Promise<OnlyThere> {
  const old = await readIfThere(workspace.api, source);
  const { changes, load } = await new Rescue(workspace).changesWithFiles(projectId);
  /** Each history can have its own, with other ids. Without a start nobody knows which ids belong together: then everything counts as new. */
  const starts = changes.filter(({ change }) => change.kind === 'project.create').map((start) => {
    const origin = parse(start.texts[ORIGIN] ?? 'null') as ProjectOrigin | null;
    return { start, plan: old === null || origin?.id !== source ? null : new TakeoverPlan(old, origin, new Set()) };
  });
  const known = new Map(starts.flatMap(({ plan }) => {
    if (plan === null) return [];
    const names = new FormerNames(plan);
    return plan.source.tickets.map((ticket) => [plan.newId('ticket', ticket.id), { plan, names, ticket }] as const);
  }));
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
  const losses: [id: string, what: unknown][] = [];
  const tickets: OnlyThere['tickets'][number][] = [];
  for (const [id, all] of byTicket) {
    const there = known.get(id);
    const lost = there === undefined ? all.map((each): Loss => ({ part: 'the whole ticket', what: contentOf(each) })) : await lossesOf(all, there, (objectId, version) => readVersion(workspace.api, source, objectId, version), isSameContent);
    if (lost.length === 0) continue;
    const title = all.filter(({ change, texts }) => change.objectId === id && texts['title'] !== undefined).at(-1)?.texts['title'] ?? id;
    tickets.push({ id, title, parts: [...new Set(lost.map(({ part }) => part))] });
    losses.push(...lost.map(({ what }): [string, unknown] => [id, what]));
  }
  // The end of a restore writes everything down again, also what nobody has changed
  const stateOf = ({ texts, values }: Pick<Read, 'texts' | 'values'>): string => JSON.stringify([Object.entries(texts).filter(([field]) => field !== ORIGIN).sort(([a], [b]) => (a < b ? -1 : 1)), values['columns']]);
  const isChanged = (each: Read): boolean => each.change.kind === 'project.update' || (each.change.kind === 'project.state' && !starts.some(({ start }) => stateOf(each) === stateOf(start)))
    // Without anything to compare it with, it is only here. Nothing can be lost of what nobody can read
    || starts.some(({ start, plan }) => each === start && (plan === null ? !each.unreadable : !isSameProject(start, plan)));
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

/** An old ticket, and how the ids and names in one copy belong to it. */
interface There { readonly plan: TakeoverPlan; readonly names: FormerNames; readonly ticket: SourceTicket }

/** What the old ticket lacks. If it is newer than the copy, it is no loss. */
async function lossesOf(changes: readonly Read[], there: There, earlier: (id: string, version: number) => Promise<Versions | null>, isSameContent: (item: PlannedItem, copy: Read) => Promise<boolean>): Promise<Loss[]> {
  const { plan, names, ticket } = there;
  const items = plan.itemsOf(ticket).filter(({ kind }) => kind !== 'ticket.delete');
  const planned = new Map(items.map((item) => [item.objectId, item]));
  const created = items[0] as PlannedItem;
  const losses: Loss[] = [];
  type Versioned = Partial<DraftOrigin> | null;
  const originIn = (texts: Read['texts'] | undefined): Versioned => parse(texts?.[ORIGIN] ?? 'null') as Versioned;
  /** A copy of an earlier version than the old project has now is compared with the same one there. */
  const versions = new Map<string, PlannedItem>();
  const nameOf = (objectId: string, version: number | undefined): string => `${objectId}/${String(version)}`;
  for (const { change: { kind, objectId }, texts } of changes) {
    if (kind !== 'draft.save' && kind !== 'diagram.save') continue;
    const [copy, item] = [originIn(texts), planned.get(objectId)];
    const now = originIn(item?.texts);
    if (item !== undefined) versions.set(nameOf(objectId, now?.version), item);
    if (copy?.id === undefined || copy.version === undefined || now?.version === undefined || copy.version >= now.version) continue;
    const found = await earlier(copy.id, copy.version);
    if (found === null) continue;
    for (const each of plan.itemsOf({ ...ticket, comments: [], deletion: null, ...found }).slice(1)) {
      if (each.kind === 'draft.screenshot') planned.set(each.objectId, each);
      else versions.set(nameOf(each.objectId, copy.version), each);
    }
  }
  const creations = changes.filter(({ change }) => change.kind === 'ticket.create');
  const isBackSince = creations.length > 0 && creations.every(({ texts, values }) => isReplaced(there, texts, values, 'deleted'));

  for (const each of changes) {
    const { change: { kind, objectId }, texts, values } = each;
    const item = planned.get(objectId);
    const lose = (part: string): void => { losses.push({ part, what: contentOf(each) }); };
    const isSameItem = (fields: readonly string[]): boolean => fields.every((field) => (texts[field] ?? '') === (item?.texts?.[field] ?? '')) && names.isSameOrigin(parse(texts[ORIGIN] ?? 'null'), parse(item?.texts?.[ORIGIN] ?? 'null'));
    switch (kind) {
      case 'ticket.create': for (const part of olderParts(created, there, texts, values)) lose(part); break;
      case 'ticket.update': if (Object.keys({ ...texts, ...values }).length > 0) lose('fields'); break;
      case 'ticket.delete': if (ticket.deletion === null && !isBackSince) lose('deletion'); break;
      case 'ticket.restore': if (ticket.deletion !== null) lose('deletion'); break;
      case 'comment.create': if (item === undefined || !isSameItem(['body'])) lose('comments'); break;
      case 'draft.save': case 'diagram.save': {
        const copy = originIn(texts);
        const same = versions.get(nameOf(objectId, copy?.version));
        const now = originIn(same?.texts);
        const isDraft = kind === 'draft.save';
        const { review: before = null, approvedAt: approvedBefore = null, ...rest } = { ...copy };
        const { review = null, approvedAt = null, ...present } = { ...now };
        const isSame = Boolean(copy) && Boolean(now) && names.isSameOrigin(rest, present) && ['title', 'diagram'].every((field) => (texts[field] ?? '') === (same?.texts?.[field] ?? ''));
        if (!isSame || (isDraft && !await isSameContent(same as PlannedItem, each))) lose(isDraft ? 'drafts' : 'process diagrams');
        // A later one takes its place
        const isReviewLost = before !== null && !names.isSameOrigin(before, review) && !(review !== null && review.createdAt > before.createdAt);
        if (isReviewLost || (approvedBefore !== null && (approvedAt === null || approvedAt < approvedBefore))) lose('reviews of drafts');
        break;
      }
      case 'diagram.delete': if (item !== undefined) lose('process diagrams'); break;
      case 'draft.review': case 'draft.approve': lose('reviews of drafts'); break;
      case 'draft.screenshot': if (item === undefined || values['draft'] !== item.values?.['draft'] || !isSameItem(['info']) || !await isSameContent(item, each)) lose('screenshots'); break;
      default:
    }
  }
  return losses;
}

const historyIn = (json: string | undefined): EarlierChange[] => (parse(json ?? 'null') as EarlierChange[] | null) ?? [];

const textIn = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The fields of a ticket by their names in the history of a readable project, as they are written there. */
const IN_HISTORY: Readonly<Record<string, (texts: Read['texts'], values: Read['values'], origin: TicketOrigin | null) => string>> = {
  title: ({ title = '' }) => title, description: ({ description = '' }) => description, blocked_reason: ({ blockedReason = '' }) => blockedReason,
  priority: (_, { priority }) => textIn(priority), work_type: (_, { workType }) => textIn(workType), group: (_, { group }) => textIn(group),
  depends_on: (_, { dependsOn }) => (Array.isArray(dependsOn) ? dependsOn.join(', ') : ''),
  assigneeId: (_texts, _values, origin) => origin?.assignee?.name ?? '', agentId: (_texts, _values, origin) => origin?.author ?? '',
};

/** Whether the old ticket had this value of the copy, and was changed since. Its history says so, and only if it begins with the one of the copy. */
function isReplaced({ plan, names, ticket }: There, texts: Read['texts'], values: Read['values'], field: string): boolean {
  const [then, now] = [historyIn(texts[HISTORY]), plan.historyOf(ticket)];
  const next = names.isContinued(then, now) ? now.slice(then.length).find((each) => each.field === field) : undefined;
  if (next === undefined) return false;
  const origin = parse(texts[ORIGIN] ?? 'null') as TicketOrigin | null;
  // Restored since. The history has only a number of the deletion
  if (field === 'deleted') return next.before !== '' && Boolean(origin?.deletion);
  // The column can be gone, and then the history has its id
  if (field === 'column') return plan.columnId(next.before) === values['column'] || plan.columns().some(({ id, title }) => id === values['column'] && title === next.before);
  return names.isSameValue(field, IN_HISTORY[field]?.(texts, values, origin) ?? '', next.before);
}

/** The old ticket was set back to a state before the copy, or has gone on from there. */
function olderParts({ texts: wanted = {}, values: planned = {} }: PlannedItem, there: There, texts: Read['texts'], values: Read['values']): string[] {
  const { names, ticket } = there;
  const [origin, present] = [texts[ORIGIN], wanted[ORIGIN]].map((json) => parse(json ?? 'null') as TicketOrigin | null) as [TicketOrigin | null, TicketOrigin | null];
  const isOlder = (field: string, isSame: boolean): boolean => !isSame && !isReplaced(there, texts, values, field);
  const isSameText = (field: string): boolean => (texts[field] ?? '') === (wanted[field] ?? '');
  const isSameValue = (field: string): boolean => sorted(values[field] ?? null) === sorted(planned[field]);
  // What the takeover has written. Another one was assigned in the new project
  const assigned = origin?.assignee?.kept === true ? origin.assignee.id : null;
  const { assignee = null } = values;
  const isField = isOlder('title', isSameText('title')) || isOlder('description', isSameText('description')) || isOlder('blocked_reason', isSameText('blockedReason'))
    || isOlder('column', isSameValue('column')) || isOlder('priority', isSameValue('priority')) || isOlder('work_type', isSameValue('workType'))
    || isOlder('group', isSameValue('group')) || isOlder('depends_on', isSameValue('dependsOn'))
    || isOlder('assigneeId', (origin?.assignee?.id ?? null) === ticket.assigneeId) || (assignee !== null && assignee !== assigned && assignee !== ticket.assigneeId)
    || isOlder('agentId', names.isSameOrigin({ author: origin?.author ?? null }, { author: present?.author ?? null }))
    // Nothing ever changes it
    || origin?.createdAt !== present?.createdAt;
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
