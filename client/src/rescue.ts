import { createHash } from 'node:crypto';
import { BoardRuleError, HISTORY, instructionField, isObjectId, titleField, type FileRef } from '../../src/e2e/board.js';
import { RULES } from '../../src/e2e/access.js';
import { entryHash, isEntrySigned, type ChainHead, type Entry } from '../../src/e2e/entry.js';
import type { WrappedKey } from '../../src/e2e/wrapped-key.js';
import { keyId } from '../../src/e2e/keys.js';
import { openFile } from '../../src/e2e/payload.js';
import type { SourceComment, SourceDiagram, SourceDraft, SourceRevision, SourceTicket } from '../../src/e2e/takeover-source.js';
import { checkScreenshot, checkViewport, text, type DraftReview, type DraftScreenshot } from '../../src/services/html-drafts.js';
import { validateDiagram } from '../../src/services/process-diagrams.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { DEFAULT_COLUMNS, DEFAULT_PRIORITY, PRIORITIES, WORK_TYPES, type ColumnDef } from '../../src/types.js';
import { parseStored } from './chain.js';
import { serverEntries } from './past.js';
import { NEWER, openKeys, readEntry, withoutRepeated, type Keys, type Read } from './reading.js';
import { route } from './route.js';
import { OwnCopy } from './own-copy.js';
import type { Project, Workspace } from './project.js';
import { saveCopy } from './save-copy.js';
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
interface Content { readonly digest: string; readonly name: string; readonly columns: readonly ColumnDef[]; readonly agents: readonly { id: string; name: string }[]; readonly found: readonly Found[]; readonly read: (file: SourceFile) => Promise<Buffer> }
/** By id of the file, or draft and version. */
type Contents = Map<string, Buffer>;

const texts = (changes: readonly Read[]): Record<string, string> => Object.fromEntries(changes.flatMap((each) => Object.entries(each.texts)));
const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | null => allowed.find((each) => each === value) ?? null;
const attempt = <T>(work: () => T): T | null => { try { return work(); } catch { return null; } };
const LAST_TIME = 8.64e15;

/** An entry nobody has checked, with nothing but what an entry can have. */
function parsed(id: string, given: unknown): StoredEntry[] {
  const stored = attempt(() => parseStored(given));
  return stored?.entry.projectId === id && stored.entry.time <= LAST_TIME ? [stored] : [];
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
  async changes(id: string): Promise<Read[]> { return (await this.read(id)).changes; }

  /** The same, and what reads the files in them. That throws if a file is not there. */
  async changesWithFiles(id: string): Promise<{ changes: Read[]; load: (file: FileRef | undefined) => Buffer }> {
    const { all, keys, changes } = await this.read(id);
    return { changes, load: loaderOf(id, all, keys) };
  }

  private async read(id: string): Promise<{ all: readonly StoredEntry[]; counted: readonly StoredEntry[]; others: readonly StoredEntry[]; keys: Keys; changes: Read[] }> {
    const { counted, others, keys: wrapped } = await this.entries(id);
    const all = [...counted, ...others].sort((a, b) => a.entry.seq - b.entry.seq);
    const orders = this.orders(all);
    const keys = openKeys(id, wrapped, this.workspace.identity);
    if (orders.some(({ admin }) => admin?.project?.step === 'purge')) return { all, counted, others, keys, changes: [] };
    // Whoever named the blocks also named the ticket, unless the order itself is unreadable
    const removed = new Set(orders.flatMap(({ admin }) => admin?.remove?.blocks ?? []));
    const byHash = new Map(all.map((stored) => [entryHash(stored.entry), stored]));
    const newer = this.newer(all, byHash);
    const isHidden = ({ entry }: StoredEntry): boolean => newer.has(entryHash(entry));
    // The owner has raised the rules. A former key can have done that only to be in the way of the others
    if (counted.some(isHidden) || all.some((stored) => isHidden(stored) && isEntrySigned(stored.entry, this.workspace.identity.owner))) throw new BoardRuleError('forbidden', NEWER);
    const purged = new Set(orders.flatMap((entry) => readEntry(byHash.get(entryHash(entry)) as StoredEntry, keys)).filter(({ change }) => change.kind === 'ticket.purge').map(({ change }) => change.objectId));
    const without = (stored: StoredEntry): StoredEntry => ({ ...stored, blocks: stored.blocks.map((data, index) => (removed.has(stored.entry.blocks[index]?.id as string) ? null : data)) });
    const changes = withoutRepeated(all.filter((stored) => !isHidden(stored)).flatMap((stored) => readEntry(without(stored), keys)))
      .filter(({ change: { objectId, parentId = objectId }, ticketId }) => isObjectId(objectId) && isObjectId(parentId) && !purged.has(ticketId ?? ''));
    if (changes.length === 0 && newer.size > 0) throw new BoardRuleError('forbidden', NEWER);
    return { all, counted, others, keys, changes };
  }

  /** Entries, `all` with the lowest number first, that come after the owner has raised the rules beyond those known here. */
  private newer(all: readonly StoredEntry[], byHash: ReadonlyMap<string, StoredEntry>): Set<string> {
    const found = new Set<string>();
    for (const { entry } of all) {
      const isRaising = (entry.admin?.rules ?? 0) > RULES && this.owners().some((owner) => isEntrySigned(entry, owner));
      // Without the one before, it can follow any of them
      if (isRaising || found.has(entry.prev) || (found.size > 0 && entry.seq > 1 && !byHash.has(entry.prev))) found.add(entryHash(entry));
    }
    return found;
  }

  /**
   * Deleted for good stays deleted, whichever history says so, unless the order may be forged.
   * An order of a former key counts once the current one has signed an entry that follows it.
   */
  private orders(all: readonly StoredEntry[]): Entry[] {
    const known = new Map(all.map(({ entry }) => [entryHash(entry), entry]));
    const confirmed = new Set<Entry>();
    for (const { entry } of all) {
      if (!isEntrySigned(entry, this.workspace.identity.owner)) continue;
      for (let next: Entry | undefined = entry; next !== undefined && !confirmed.has(next); next = known.get(next.prev)) confirmed.add(next);
    }
    return [...confirmed].filter(({ admin }) => admin?.remove !== undefined || admin?.project?.step === 'purge');
  }

  private async content(id: string): Promise<Content> {
    const { all, counted, others, keys, changes } = await this.read(id);
    const isFromOwner = ({ entry }: StoredEntry): boolean => this.owners().some((owner) => isEntrySigned(entry, owner));
    const ofProject = changes.filter(({ change }) => change.kind.startsWith('project.'));
    const projectTexts = texts(ofProject);
    const columnIds = ofProject.map(({ values }) => values['columns']).filter((value): value is string[] => Array.isArray(value)).at(-1) ?? [];
    const columns = columnIds.length === 0 ? DEFAULT_COLUMNS : columnIds.map((column) => ({ id: column, title: projectTexts[titleField(column)] ?? column, ...instructionOf(projectTexts[instructionField(column)]) }));
    // Only from lists of the owner: the server could write anything into others
    const lists = all.filter(isFromOwner).flatMap(({ entry }) => entry.admin?.access ?? []);
    const names = new Map(lists.flatMap(({ members }) => members).map((member) => [keyId(member.keys), member.name]));
    for (const owner of this.owners()) names.set(keyId(owner), 'Owner');
    const agents = [...new Set([...all.map(({ entry }) => entry.author), ...changes.map(({ author }) => author)])].map((author) => ({ id: author, name: names.get(author) ?? `unknown (${author.slice(0, 16)})` }));

    const files: Contents = new Map();
    const read = ({ draftId, version, screenshot }: SourceFile): Promise<Buffer> => {
      const file = files.get(screenshot?.id ?? `${draftId}/${String(version)}`);
      return file === undefined ? Promise.reject(new Error('This file is not there')) : Promise.resolve(file);
    };
    const has = (entries: readonly StoredEntry[], step: string): boolean => entries.some((stored) => stored.entry.admin?.takeover?.step === step && isFromOwner(stored));
    // What only a rejected takeover has is hidden for good, and without its release it can only be rejected
    const isHidden = has(counted, 'reject') || (has(others, 'release') && !has(counted, 'release'));
    const elsewhere = new Set(others.flatMap((stored) => readEntry(stored, keys)).flatMap(({ ticketId }) => ticketId ?? []));
    const ofTickets = new Set(changes.flatMap(({ ticketId }) => (ticketId !== null && (isHidden || elsewhere.has(ticketId)) ? [ticketId] : [])));
    const load = loaderOf(id, all, keys);
    const found = [...ofTickets].map((ticketId) => ticketFrom(ticketId, changes.filter((each) => each.ticketId === ticketId), load, files));
    // The entries name the blocks of the files by their hash
    const digest = createHash('sha256').update(JSON.stringify([all.map(({ entry }) => entryHash(entry)), projectTexts, columns, agents, found])).digest('hex');
    return { digest, name: projectTexts['name'] ?? id, columns, agents, found, read };
  }

  private async entries(id: string): Promise<{ counted: StoredEntry[]; others: StoredEntry[]; keys: WrappedKey[] }> {
    const { api } = this.workspace;
    const own = new OwnCopy(this.workspace, id);
    const { projects } = await api.call<{ projects: { id: string; head: ChainHead | null }[] }>('GET', '/restore');
    const project = projects.find((each) => each.id === id);
    if (project === undefined) throw new BoardRuleError('not_found', 'Project not found');
    const { entries: counted, keys } = project.head === null ? { entries: [], keys: [] } : await serverEntries(api, id);
    const others: unknown[] = [];
    for (let from: number | null = 0; from !== null;) {
      const answer: { entries: unknown[]; keys: WrappedKey[]; next: number | null } = await api.call('GET', route`/restore/projects/${id}/aside?from=${from}`);
      others.push(...answer.entries);
      keys.push(...answer.keys);
      from = answer.next;
    }
    return own.fill(counted.flatMap((given) => parsed(id, given)), others.flatMap((given) => parsed(id, given)), keys);
  }

  private owners(): Workspace['identity']['owner'][] { return [this.workspace.identity.owner, ...this.workspace.identity.former ?? []]; }
}

function loaderOf(id: string, all: readonly StoredEntry[], keys: Keys): (file: FileRef | undefined) => Buffer {
  const blocks = new Map(all.flatMap(({ entry, blocks: given }) => entry.blocks.map((block, index) => [block.id, given[index] ?? null] as const)));
  return (file) => {
    for (const key of file === undefined ? [] : keys.get(file.epoch) ?? []) {
      const content = attempt(() => openFile(file as FileRef, (block) => blocks.get(block) ?? null, { projectId: id, epoch: (file as FileRef).epoch }, key));
      if (content !== null) return content;
    }
    throw new Error('It cannot be decrypted');
  };
}

/** One ticket put together from everything that could be read of it. */
function ticketFrom(id: string, changes: readonly Read[], load: (file: FileRef | undefined) => Buffer, files: Contents): Found {
  const own = changes.filter(({ change }) => change.objectId === id);
  const [first, last] = [own[0] ?? changes[0] as Read, changes.at(-1) as Read];
  const { title = '', description = '', blockedReason = '' } = texts(own);
  const values = Object.fromEntries(own.flatMap((each) => Object.entries(each.values)));
  const mark = own.filter(({ change }) => change.kind === 'ticket.delete' || change.kind === 'ticket.restore').at(-1);
  const missing = new Set(changes.flatMap(({ change, seq, unreadable }) => (unreadable ? [`content of ${change.objectId} (entry ${String(seq)})`] : [])));
  const comments = changes.filter(({ change }) => change.kind === 'comment.create').flatMap((each): SourceComment[] =>
    (each.texts['body'] === undefined ? [] : [{ id: each.change.objectId, agentId: each.author, body: each.texts['body'], createdAt: each.time }]));

  const isThere = (key: string, what: string, file: FileRef | undefined, check: (content: Buffer) => unknown): boolean => {
    try {
      const content = load(file);
      check(content);
      files.set(key, content);
      return true;
    } catch {
      missing.add(what);
      return false;
    }
  };
  // Everything in a takeover has a place, and nothing else could be written until its end
  const taken = Math.max(0, ...changes.filter(({ values: { order } }) => order !== undefined).map(({ seq }) => seq));
  /** A screenshot in a takeover names only the draft, and can come before it. It shows the one version the takeover has brought. */
  const broughtOf = (draftId: string): Read | undefined => {
    const saves = changes.filter(({ change }) => change.kind === 'draft.save' && change.objectId === draftId);
    return saves.find(({ values: { order }, unreadable }) => order !== undefined || unreadable) ?? saves.find(({ seq }) => seq <= taken);
  };
  const drafts: SourceDraft[] = [];
  for (const draftId of new Set(changes.filter(({ change }) => change.kind === 'draft.save').map(({ change }) => change.objectId))) {
    const versions = changes.filter(({ change }) => change.kind === 'draft.save' && change.objectId === draftId);
    const saved = versions.at(-1) as Read;
    const { hash } = saved;
    const ofVersion = (kind: string): Read[] => changes.filter(({ change }) => change.kind === kind && change.refers?.hash === hash);
    const name = saved.texts['title'] ?? draftId;
    if (!isThere(`${draftId}/${String(versions.length)}`, `HTML draft "${name}"`, saved.change.file, (content) => text(content.toString('utf8'), 'html', 512 * 1024))) continue;
    const screenshots: DraftScreenshot[] = [];
    const shots = changes.filter(({ change, values: { draft } }) => change.kind === 'draft.screenshot' && (draft === undefined || draft === draftId)
      && (change.refers === undefined ? draft === draftId && broughtOf(draftId) === saved : change.refers.hash === hash));
    for (const shot of shots) {
      const { objectId } = shot.change;
      const view = attempt(() => checkViewport(JSON.parse(shot.texts['info'] ?? 'null') as DraftScreenshot | null));
      const check = (content: Buffer): unknown => checkScreenshot({ png_base64: content.toString('base64'), ...view as NonNullable<typeof view> });
      if (isThere(objectId, `screenshot ${objectId} of the HTML draft "${name}"`, shot.change.file, check)) {
        const { width, height, theme } = view as NonNullable<typeof view>;
        screenshots.push({ id: objectId, width, height, theme, agentId: shot.author, createdAt: shot.time });
      }
    }
    const review = ofVersion('draft.review').filter(({ change }) => change.objectId === draftId).at(-1);
    const verdict = attempt(() => JSON.parse(review?.texts['review'] ?? 'null') as Pick<DraftReview, 'status' | 'findings'> | null);
    drafts.push({
      id: draftId, version: versions.length, title: name, agentId: saved.author, createdAt: saved.time, screenshots,
      review: review === undefined || verdict === null ? null : { status: verdict.status, findings: verdict.findings, agentId: review.author, createdAt: review.time, screenshotIds: [] },
      approvedAt: ofVersion('draft.approve').find(({ change }) => change.objectId === draftId)?.time ?? null,
    });
  }
  const versionHashes = new Set(changes.filter(({ change }) => change.kind === 'draft.save').map(({ hash }) => hash));
  for (const { change, values: { draft } } of changes) {
    const isKnown = change.refers === undefined ? broughtOf(String(draft)) !== undefined : versionHashes.has(change.refers.hash);
    if (change.kind === 'draft.screenshot' && !isKnown) missing.add(`screenshot ${change.objectId} of an HTML draft that is not there`);
  }
  const diagrams: SourceDiagram[] = [];
  const removed = new Set(changes.filter(({ change }) => change.kind === 'diagram.delete').map(({ change }) => change.objectId));
  for (const diagramId of new Set(changes.filter(({ change }) => change.kind === 'diagram.save' && !removed.has(change.objectId)).map(({ change }) => change.objectId))) {
    const versions = changes.filter(({ change }) => change.kind === 'diagram.save' && change.objectId === diagramId);
    const saved = versions.at(-1) as Read;
    const diagram = attempt(() => validateDiagram(JSON.parse(saved.texts['diagram'] ?? 'null')));
    if (diagram === null) missing.add(`process diagram "${saved.texts['title'] ?? diagramId}"`);
    else diagrams.push({ ...diagram, id: diagramId, version: versions.length, title: saved.texts['title'] ?? diagramId, agentId: saved.author, createdAt: saved.time });
  }
  return {
    missing: [...missing],
    ticket: {
      id, title: title.trim() === '' ? id : title, description, blockedReason: blockedReason === '' ? null : blockedReason, revisions: earlierChanges(own.find((each) => each.texts[HISTORY] !== undefined)?.texts[HISTORY]), comments, drafts, diagrams, assigneeId: null, agentId: first.author,
      column: String(values['column']), priority: oneOf(PRIORITIES, values['priority']) ?? DEFAULT_PRIORITY, workType: oneOf(WORK_TYPES, values['workType']), group: typeof values['group'] === 'string' ? values['group'] : null,
      dependsOn: Array.isArray(values['dependsOn']) ? values['dependsOn'].map(String) : [], createdAt: first.time, updatedAt: last.time,
      deletion: mark?.change.kind === 'ticket.delete' ? { time: mark.time, agentId: mark.author, dependsOn: [], neededBy: [] } : null,
    },
  };
}
