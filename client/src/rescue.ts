import { createHash } from 'node:crypto';
import { fileHashOf } from '../../src/e2e/attachments.js';
import { BoardRuleError, HISTORY, instructionField, isObjectId, ORIGIN, parseContents, ticketIdOf, TICKET_TEXTS, titleField } from '../../src/e2e/board.js';
import { entryHash, isEntrySigned, parseEntry, type ChainChange, type ChainEntry, type ChainHead } from '../../src/e2e/chain.js';
import { isContentOf } from '../../src/e2e/content.js';
import { envelopeHash, openUnchecked, openUncheckedBytes, unwrapProjectKey, type Envelope, type WrappedKey } from '../../src/e2e/envelope.js';
import { keyId } from '../../src/e2e/keys.js';
import { purgedIn } from '../../src/e2e/restore.js';
import type { SourceComment, SourceDiagram, SourceDraft, SourceRevision, SourceTicket } from '../../src/e2e/takeover.js';
import { checkScreenshot, checkViewport, text, type DraftReview, type DraftScreenshot } from '../../src/services/html-drafts.js';
import { validateDiagram } from '../../src/services/process-diagrams.js';
import { DEFAULT_COLUMNS, DEFAULT_PRIORITY, PRIORITIES, WORK_TYPES, type ColumnDef } from '../../src/types.js';
import { ServerError } from './api.js';
import { Files } from './files.js';
import { route } from './route.js';
import { OwnCopy } from './own-copy.js';
import type { Project, Workspace } from './project.js';
import { saveCopy } from './save-copy.js';
import type { LocalEntry } from './store.js';
import type { SourceFile } from './take-over-attachments.js';
import type { EarlierChange, TicketOrigin } from './take-over-plan.js';

/**
 * Content of entries that do not count, as far as it can be decrypted. Nobody can
 * say who wrote it: the server could have. The owner looks through it and brings
 * what is needed into a new project, under the own signature.
 */
export interface UncheckedTicket {
  readonly id: string; readonly title: string; readonly description: string; readonly blockedReason: string;
  readonly priority: string; readonly workType: string | null; readonly group: string | null; readonly dependsOn: readonly string[];
  readonly author: string; readonly time: string; readonly deleted: boolean;
  readonly comments: readonly { readonly id: string; readonly author: string; readonly time: string; readonly body: string }[];
  readonly drafts: readonly { readonly id: string; readonly title: string; readonly screenshots: number }[];
  readonly diagrams: readonly { readonly id: string; readonly title: string }[];
  /** What is known to have been there, and cannot be brought over. */
  readonly missing: readonly string[];
}
/** `digest` names exactly this content. The owner chooses from it, and not from what the server shows later. */
export interface UncheckedView { readonly id: string; readonly digest: string; readonly name: string; readonly tickets: readonly UncheckedTicket[] }

const instructionOf = (instruction = ''): { instruction?: string } => (instruction === '' ? {} : { instruction });
/** The history from before a takeover. It has names instead of ids already, and those stay as they are. */
function earlierChanges(json = '[]'): SourceRevision[] {
  const changes = attempt(() => JSON.parse(json) as unknown);
  return (Array.isArray(changes) ? changes as (Partial<EarlierChange> | null)[] : []).map((change) => ({
    agentId: change?.author ?? null, field: String(change?.field), oldValue: String(change?.before), newValue: String(change?.after), createdAt: String(change?.time),
  }));
}
interface Found { readonly ticket: SourceTicket; readonly missing: readonly string[] }
interface Content { readonly digest: string; readonly name: string; readonly columns: readonly ColumnDef[]; readonly agents: readonly { id: string; name: string }[]; readonly found: readonly Found[]; readonly read: (file: SourceFile) => Promise<{ field: string; content: Buffer }> }
/** One change, with what could be read of it. */
export interface Read { readonly entry: ChainEntry; readonly change: ChainChange; readonly time: string; readonly texts: Readonly<Record<string, string>>; readonly values: Readonly<Record<string, unknown>>; readonly unreadable: readonly string[] }

const texts = (changes: readonly Read[]): Record<string, string> => Object.fromEntries(changes.flatMap((each) => Object.entries(each.texts)));
const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | null => allowed.find((each) => each === value) ?? null;
const attempt = <T>(work: () => T): T | null => { try { return work(); } catch { return null; } };
/** What is missing is named in a description the owner signs. Any other name of a field could be a text of the server. */
const FIELDS: readonly string[] = [...TICKET_TEXTS, ORIGIN, HISTORY, 'body', 'review', 'info', 'diagram'];
const LAST_TIME = 8.64e15;

/** An entry nobody has checked, with nothing but what an entry can have. Damaged content counts as missing. */
function parsed(id: string, given: LocalEntry): LocalEntry[] {
  const entry = attempt(() => parseEntry(given.entry));
  if (entry?.projectId !== id || entry.time > LAST_TIME || !entry.changes.every(({ objectId, parentId = objectId }) => isObjectId(objectId) && isObjectId(parentId))) return [];
  return [{ entry, contents: entry.changes.map((change, index) => attempt(() => parseContents({ ...entry, changes: [change] }, [given.contents[index]])[0] ?? null)) }];
}

export class Rescue {
  constructor(private readonly workspace: Workspace) {}

  async view(id: string): Promise<UncheckedView> {
    const { digest, name, agents, found } = await this.content(id);
    const nameOf = (author: string | null): string => agents.find((agent) => agent.id === author)?.name ?? '';
    return {
      id, digest, name, tickets: found.map(({ ticket, missing }) => ({
        id: ticket.id, title: ticket.title, description: ticket.description, blockedReason: ticket.blockedReason ?? '', priority: ticket.priority, workType: ticket.workType, group: ticket.group, dependsOn: ticket.dependsOn,
        author: nameOf(ticket.agentId), time: ticket.createdAt, deleted: ticket.deletion !== null, missing,
        comments: ticket.comments.map((comment) => ({ id: comment.id, author: nameOf(comment.agentId), time: comment.createdAt, body: comment.body })),
        drafts: ticket.drafts.map((draft) => ({ id: draft.id, title: draft.title, screenshots: draft.screenshots.length })), diagrams: ticket.diagrams.map((diagram) => ({ id: diagram.id, title: diagram.title })),
      })),
    };
  }

  /** Can be repeated with the same choice after an interruption. `acceptMissing`: the owner knows what is not there. */
  async bring({ id, digest: shown }: Pick<UncheckedView, 'id' | 'digest'>, name: string, chosen: readonly string[], acceptMissing = false): Promise<Project> {
    const { digest, columns, agents, found, read } = await this.content(id);
    if (digest !== shown) throw new BoardRuleError('changed', 'The content was changed since you looked at it. Look at it again');
    const wanted = found.filter(({ ticket }) => chosen.includes(ticket.id));
    if (wanted.length === 0 || wanted.length !== new Set(chosen).size) throw new BoardRuleError('invalid', 'Choose tickets from the list of unchecked content');
    const missing = wanted.flatMap((each) => each.missing.map((what) => `${each.ticket.id} "${each.ticket.title}": ${what}`));
    if (missing.length > 0 && !acceptMissing) throw new BoardRuleError('invalid', `Some content is missing. Wait for more computers, or confirm that it stays behind: ${missing.join('; ')}`);
    return saveCopy(this.workspace, {
      source: { project: { id, name, description: `Unchecked content of project ${id}, brought over after a backup was restored.`, columns }, agents, takenOverBy: null, tickets: wanted.map(({ ticket }) => ticket) },
      read,
      about: ({ id: ticketId, author, createdAt }: TicketOrigin) => [
        `Brought over by the owner after a backup was restored. Nobody could check who wrote this, or any comment and file at it: ticket ${ticketId} of project ${id}, by ${author ?? ''} on ${createdAt} UTC.`,
        ...(wanted.find(({ ticket }) => ticket.id === ticketId)?.missing ?? []).map((what) => `Not brought over: ${what}.`),
      ].join('\n\n'),
    });
  }

  // ---- Reading ----

  /** Every change of all histories that was not deleted for good, the oldest first. */
  async changes(id: string): Promise<(Read & { readonly ticketId: string | null })[]> {
    const { counted, others, keys } = await this.entries(id);
    const all = [...counted, ...others].sort((a, b) => a.entry.seq - b.entry.seq);
    const purged = this.purgedIn(all);
    const projectKeys = this.open(id, keys);
    return purged.project ? [] : all.flatMap((local) => readEntry(id, local, projectKeys)).map((read) => ({ ...read, ticketId: ticketIdOf(read.change) })).filter(({ ticketId }) => !purged.tickets.has(ticketId ?? ''));
  }

  /**
   * Deleted for good stays deleted, whichever history says so, unless the order may be forged.
   * An order of a former key counts once the current one has signed an entry that follows it.
   */
  private purgedIn(all: readonly LocalEntry[]): ReturnType<typeof purgedIn> {
    const known = new Map(all.map(({ entry }) => [entryHash(entry), entry]));
    const confirmed = new Set<ChainEntry>();
    for (const { entry } of all) {
      if (!isEntrySigned(entry, this.workspace.identity.owner)) continue;
      for (let next: ChainEntry | undefined = entry; next !== undefined && !confirmed.has(next); next = known.get(next.prev)) confirmed.add(next);
    }
    return purgedIn([...confirmed]);
  }

  private async content(id: string): Promise<Content> {
    const { counted, others, keys } = await this.entries(id);
    const all = [...counted, ...others].sort((a, b) => a.entry.seq - b.entry.seq);
    const isFromOwner = ({ entry }: LocalEntry): boolean => this.owners().some((owner) => isEntrySigned(entry, owner));
    const purged = this.purgedIn(all);
    const projectKeys = this.open(id, keys);
    const changes = all.flatMap((local) => readEntry(id, local, projectKeys));
    const ofProject = changes.filter(({ change }) => change.kind.startsWith('project.'));
    const projectTexts = texts(ofProject);
    const columnIds = ofProject.map(({ values }) => values['columns']).filter((value): value is string[] => Array.isArray(value)).at(-1) ?? [];
    const columns = columnIds.length === 0 ? DEFAULT_COLUMNS : columnIds.map((column) => ({ id: column, title: projectTexts[titleField(column)] ?? column, ...instructionOf(projectTexts[instructionField(column)]) }));
    // Only from lists of the owner: the server could write anything into others
    const lists = all.filter(isFromOwner).flatMap(({ entry, contents }) => contents.flatMap((content, index) => (content?.list !== undefined && attempt(() => isContentOf(entry, index, content)) === true ? [content.list] : [])));
    const names = new Map(lists.flatMap(({ members }) => members).map((member) => [keyId(member.keys), member.name]));
    for (const owner of this.owners()) names.set(keyId(owner), 'Owner');
    const agents = [...new Set(all.map(({ entry }) => entry.author))].map((author) => ({ id: author, name: names.get(author) ?? `unknown (${author.slice(0, 16)})` }));

    const files = new Map<string, () => Promise<{ field: string; content: Buffer }>>();
    const read = async ({ draftId, version, screenshot }: SourceFile): Promise<{ field: string; content: Buffer }> => {
      const file = files.get(screenshot?.id ?? `${draftId}/${String(version)}`);
      if (file === undefined) throw new Error('This file is not there');
      return file();
    };
    const has = (entries: readonly LocalEntry[], kind: string): boolean => entries.some((local) => local.entry.changes.some((change) => change.kind === kind) && isFromOwner(local));
    // What only a rejected takeover has is hidden for good, and without its release it can only be rejected
    const isHidden = has(counted, 'takeover.reject') || (has(others, 'takeover.release') && !has(counted, 'takeover.release'));
    const ofTickets = new Set((isHidden ? all : others).flatMap(({ entry }) => entry.changes).flatMap((change) => ticketIdOf(change) ?? []));
    const found: Found[] = [];
    for (const ticketId of purged.project ? [] : ofTickets) {
      if (!purged.tickets.has(ticketId)) found.push(await this.ticket(id, ticketId, changes.filter(({ change }) => ticketIdOf(change) === ticketId), projectKeys, files));
    }
    // The entries name the files by their hash
    const digest = createHash('sha256').update(JSON.stringify([all.map(({ entry }) => entryHash(entry)), projectTexts, columns, agents, found])).digest('hex');
    return { digest, name: projectTexts['name'] ?? id, columns, agents, found, read };
  }

  private async ticket(projectId: string, id: string, changes: readonly Read[], projectKeys: Keys, files: Map<string, () => Promise<{ field: string; content: Buffer }>>): Promise<Found> {
    const own = changes.filter(({ change }) => change.objectId === id);
    const [first, last] = [own[0] ?? changes[0] as Read, changes.at(-1) as Read];
    const { title = '', description = '', blockedReason = '' } = texts(own);
    const values = Object.fromEntries(own.flatMap((each) => Object.entries(each.values)));
    const mark = own.filter(({ change }) => change.kind === 'ticket.delete' || change.kind === 'ticket.restore').at(-1);
    const missing = new Set(changes.flatMap(({ change, entry, unreadable }) => unreadable.map((field) => `${FIELDS.includes(field) ? field : 'content'} of ${change.objectId} (entry ${String(entry.seq)})`)));
    const comments = changes.filter(({ change }) => change.kind === 'comment.create').flatMap((each): SourceComment[] =>
      (each.texts['body'] === undefined ? [] : [{ id: each.change.objectId, agentId: each.entry.author, body: each.texts['body'], createdAt: each.time }]));

    const load = (hash: string, place: { objectType: string; objectId: string; field: string }, check: (content: Buffer) => unknown): (() => Promise<{ field: string; content: Buffer }>) => async () => {
      const envelope = await this.file(projectId, id, hash);
      const content = openAny(envelope, projectKeys, (key) => openUncheckedBytes(envelope, { projectId, ...place }, key));
      if (content === undefined) throw new Error('It cannot be decrypted');
      check(content);
      return { field: place.field, content };
    };
    const isThere = async (key: string, what: string, file: () => Promise<{ field: string; content: Buffer }>): Promise<boolean> => {
      try {
        await file();
        files.set(key, file);
        return true;
      } catch (error) {
        if (error instanceof ServerError && error.status !== 404) throw error;
        missing.add(what);
        return false;
      }
    };
    const drafts: SourceDraft[] = [];
    for (const draftId of new Set(changes.filter(({ change }) => change.kind === 'draft.save').map(({ change }) => change.objectId))) {
      const versions = changes.filter(({ change }) => change.kind === 'draft.save' && change.objectId === draftId);
      const saved = versions.at(-1) as Read;
      const hash = entryHash(saved.entry);
      const ofVersion = (kind: string): Read[] => changes.filter(({ change }) => change.kind === kind && change.refers?.hash === hash);
      const name = saved.texts['title'] ?? draftId;
      const place = { objectType: 'draft', objectId: draftId, field: 'html' };
      if (!await isThere(`${draftId}/${String(versions.length)}`, `HTML draft "${name}"`, load(fileHashOf(saved.change) as string, place, (content) => text(content.toString('utf8'), 'html', 512 * 1024)))) continue;
      const screenshots: DraftScreenshot[] = [];
      for (const shot of ofVersion('draft.screenshot').filter((each) => each.values['draft'] === undefined || each.values['draft'] === draftId)) {
        const { objectId } = shot.change;
        const view = attempt(() => checkViewport(JSON.parse(shot.texts['info'] ?? 'null') as DraftScreenshot | null));
        const check = (content: Buffer): unknown => checkScreenshot({ png_base64: content.toString('base64'), ...view as NonNullable<typeof view> });
        if (await isThere(objectId, `screenshot ${objectId} of the HTML draft "${name}"`, load(fileHashOf(shot.change) as string, { objectType: 'screenshot', objectId, field: 'png' }, check))) {
          const { width, height, theme } = view as NonNullable<typeof view>;
          screenshots.push({ id: objectId, width, height, theme, agentId: shot.entry.author, createdAt: shot.time });
        }
      }
      const review = ofVersion('draft.review').filter(({ change }) => change.objectId === draftId).at(-1);
      const verdict = attempt(() => JSON.parse(review?.texts['review'] ?? 'null') as Pick<DraftReview, 'status' | 'findings'> | null);
      drafts.push({
        id: draftId, version: versions.length, title: name, agentId: saved.entry.author, createdAt: saved.time, screenshots,
        review: review === undefined || verdict === null ? null : { status: verdict.status, findings: verdict.findings, agentId: review.entry.author, createdAt: review.time, screenshotIds: [] },
        approvedAt: ofVersion('draft.approve').find(({ change }) => change.objectId === draftId)?.time ?? null,
      });
    }
    const diagrams: SourceDiagram[] = [];
    const removed = new Set(changes.filter(({ change }) => change.kind === 'diagram.delete').map(({ change }) => change.objectId));
    for (const diagramId of new Set(changes.filter(({ change }) => change.kind === 'diagram.save' && !removed.has(change.objectId)).map(({ change }) => change.objectId))) {
      const versions = changes.filter(({ change }) => change.kind === 'diagram.save' && change.objectId === diagramId);
      const saved = versions.at(-1) as Read;
      const diagram = attempt(() => validateDiagram(JSON.parse(saved.texts['diagram'] ?? 'null')));
      if (diagram === null) missing.add(`process diagram "${saved.texts['title'] ?? diagramId}"`);
      else diagrams.push({ ...diagram, id: diagramId, version: versions.length, title: saved.texts['title'] ?? diagramId, agentId: saved.entry.author, createdAt: saved.time });
    }
    return {
      missing: [...missing],
      ticket: {
        id, title: title.trim() === '' ? id : title, description, blockedReason: blockedReason === '' ? null : blockedReason, revisions: earlierChanges(own.find((each) => each.texts[HISTORY] !== undefined)?.texts[HISTORY]), comments, drafts, diagrams, assigneeId: null, agentId: first.entry.author,
        column: String(values['column']), priority: oneOf(PRIORITIES, values['priority']) ?? DEFAULT_PRIORITY, workType: oneOf(WORK_TYPES, values['workType']), group: typeof values['group'] === 'string' ? values['group'] : null,
        dependsOn: Array.isArray(values['dependsOn']) ? values['dependsOn'].map(String) : [], createdAt: first.time, updatedAt: last.time,
        deletion: mark?.change.kind === 'ticket.delete' ? { time: mark.time, agentId: mark.entry.author, dependsOn: [], neededBy: [] } : null,
      },
    };
  }

  /** From the own copy or the server. */
  private async file(projectId: string, ticketId: string, hash: string): Promise<Envelope> {
    const { api, store } = this.workspace;
    const local = new Files(projectId, api, store).find(ticketId, hash);
    if (local !== undefined) return local;
    const envelope = await api.call<Envelope>('GET', route`/projects/${projectId}/files/${hash}`);
    if (envelopeHash(envelope) !== hash) throw new Error('The server sent another file');
    return envelope;
  }

  private async entries(id: string): Promise<{ counted: LocalEntry[]; others: LocalEntry[]; keys: WrappedKey[] }> {
    const { api } = this.workspace;
    const own = new OwnCopy(this.workspace, id);
    const { projects } = await api.call<{ projects: { id: string; head: ChainHead | null }[] }>('GET', '/restore');
    const project = projects.find((each) => each.id === id);
    if (project === undefined) throw new BoardRuleError('not_found', 'Project not found');
    const counted: LocalEntry[] = [];
    const others: LocalEntry[] = [];
    const keys: WrappedKey[] = [];
    for (let isLast = project.head === null; !isLast;) {
      const answer = await api.call<{ entries: LocalEntry[]; keys: WrappedKey[] }>('GET', route`/projects/${id}/entries?after=${counted.length}`);
      counted.push(...answer.entries);
      keys.push(...answer.keys);
      isLast = answer.entries.length === 0;
    }
    for (let from: number | null = 0; from !== null;) {
      const answer: { entries: LocalEntry[]; keys: WrappedKey[]; next: number | null } = await api.call('GET', route`/restore/projects/${id}/aside?from=${from}`);
      others.push(...answer.entries);
      keys.push(...answer.keys);
      from = answer.next;
    }
    return own.fill(counted.flatMap((given) => parsed(id, given)), others.flatMap((given) => parsed(id, given)), keys);
  }

  private open(id: string, keys: readonly WrappedKey[]): Keys {
    const { identity } = this.workspace;
    const pairs = new Map([identity.keys, ...identity.formerKeys ?? []].map((pair) => [keyId(pair.publicKeys), pair]));
    const opened = new Map<number, Uint8Array[]>();
    for (const wrapped of keys) {
      const pair = pairs.get(wrapped.recipient);
      // Damaged ones open nothing
      const key = pair === undefined ? null : attempt(() => unwrapProjectKey(wrapped, id, wrapped.epoch, pair));
      if (key !== null) opened.set(wrapped.epoch, [...opened.get(wrapped.epoch) ?? [], key]);
    }
    return opened;
  }

  private owners(): Workspace['identity']['owner'][] { return [this.workspace.identity.owner, ...this.workspace.identity.former ?? []]; }
}

/** Two histories can have different keys for the same epoch. */
type Keys = ReadonlyMap<number, readonly Uint8Array[]>;

function openAny<T>({ epoch }: Envelope, keys: Keys, open: (key: Uint8Array) => T): T | undefined {
  for (const key of keys.get(epoch) ?? []) {
    const opened = attempt(() => open(key));
    if (opened !== null) return opened;
  }
  return undefined;
}

function readEntry(projectId: string, { entry, contents }: LocalEntry, keys: Keys): Read[] {
  return entry.changes.map((change, index) => {
    const objectType = change.kind === 'draft.screenshot' ? 'screenshot' : change.kind.split('.')[0] as string;
    const { sealed = {}, plain = {} } = contents[index] ?? {};
    const opened = Object.entries(sealed).map(([field, envelope]) => [field, openAny(envelope, keys, (key) => openUnchecked(envelope, { projectId, objectType, objectId: change.objectId, field }, key))] as const);
    const known = new Map(opened);
    const isFile = (field: string): boolean => change.sealed?.[field] === fileHashOf(change);
    return {
      entry, change, time: new Date(entry.time).toISOString(), values: Object.fromEntries(Object.entries(plain).map(([field, { value }]) => [field, value])),
      texts: Object.fromEntries(opened.filter((pair): pair is readonly [string, string] => pair[1] !== undefined)),
      unreadable: change.kind === 'members.update' ? [] : Object.keys(change.sealed ?? {}).filter((field) => !isFile(field) && known.get(field) === undefined),
    };
  });
}
