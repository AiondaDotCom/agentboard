import { createHash } from 'node:crypto';
import type { BoardDiagram, BoardDraft, BoardScreenshot, DraftVersion } from '../../src/e2e/attachments.js';
import { ORIGIN, type BoardTicket, type Text } from '../../src/e2e/board.js';
import type { SourceDiagram, SourceDraft, SourceTicket } from '../../src/e2e/takeover-source.js';
import { checkScreenshot, text, type DraftReview, type DraftScreenshot, type ScreenshotInput } from '../../src/services/html-drafts.js';
import { label, LIMITS, validateDiagram, type ProcessDiagramInput } from '../../src/services/process-diagrams.js';
import type { Api } from './api.js';
import { message, type Message } from './message.js';
import { textOf, type Project, type TakeoverItem } from './project.js';
import { route } from './route.js';

/**
 * Drafts, screenshots and process diagrams in a takeover. Only the latest version
 * is copied, because earlier ones are history. Reviews and approvals become part
 * of the origin: they were not signed, so they must not count here.
 */

/** Large content that still has to be read from the old project. */
export interface SourceFile { readonly draftId: string; readonly version: number; readonly screenshot?: DraftScreenshot }
export interface PlannedItem extends TakeoverItem {
  readonly source?: SourceFile;
  /** Its place in the old project. */
  readonly order?: number;
}

/** What the owner states about the past. Nobody can prove it. */
export interface DraftOrigin {
  readonly id: string;
  readonly version: number;
  readonly author: string;
  readonly createdAt: string;
  readonly review: { readonly status: DraftReview['status']; readonly findings: string; readonly author: string; readonly createdAt: string; readonly screenshotIds: readonly string[] } | null;
  readonly approvedAt: string | null;
}
export interface ScreenshotOrigin { readonly id: string; readonly author: string; readonly createdAt: string }
export interface DiagramOrigin {
  readonly id: string;
  readonly version: number;
  readonly author: string;
  readonly createdAt: string;
  /** Short ids of the steps by node, and of the flows by both ends. People have quoted them. */
  readonly nodes: Readonly<Record<string, string>>;
  readonly flows: readonly (readonly [string, string, string])[];
}

export interface Names {
  newId(kind: string, id: string): string;
  nameOf(agentId: string): string;
}

const HTML_SIZE = 512 * 1024;
const REF = /^[SF]\d{1,9}$/;

export function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Ids of everything at a ticket. None of them may be missing later. */
export const attachmentIds = ({ drafts, diagrams }: SourceTicket): string[] =>
  [...drafts.flatMap(({ id, screenshots }) => [id, ...screenshots.map((shot) => shot.id)]), ...diagrams.map(({ id }) => id)];

/** Reasons why the attachments of this ticket cannot be taken over. */
export function attachmentBlockers({ id, title: ticket, drafts, diagrams }: SourceTicket): Message[] {
  const isValid = (work: () => unknown): boolean => { try { work(); return true; } catch { return false; } };
  return [
    ...drafts.filter(({ title }) => !title.isWellFormed() || !isValid(() => text(title, 'title', 200)))
      .map(({ title }) => message('Ticket {id} "{ticket}" contains the HTML draft "{title}", whose title is not valid', { id, ticket, title: title.toWellFormed() })),
    ...diagrams.filter((diagram) => !diagram.title.isWellFormed() || !isValid(() => label(diagram.title, 'title', LIMITS.title)) || !isValid(() => validateDiagram(diagram)))
      .map(({ title }) => message('Ticket {id} "{ticket}" contains the process diagram "{title}", which is not valid', { id, ticket, title: title.toWellFormed() })),
  ];
}

/** Without the short ids, like every diagram in an encrypted project. */
const contentOf = (diagram: SourceDiagram): ProcessDiagramInput => validateDiagram(diagram);

function draftItems(ticketId: string, { id, version, title, agentId, createdAt, review, approvedAt, screenshots }: SourceDraft, names: Names): PlannedItem[] {
  const draftId = names.newId('draft', id);
  const shotId = (each: string): string => names.newId('screenshot', each);
  const origin: DraftOrigin = {
    id, version, author: names.nameOf(agentId), createdAt, approvedAt,
    review: review === null ? null : { status: review.status, findings: review.findings, author: names.nameOf(review.agentId), createdAt: review.createdAt, screenshotIds: review.screenshotIds.map(shotId) },
  };
  return [
    { kind: 'draft.save', objectId: draftId, parentId: ticketId, texts: { title, [ORIGIN]: JSON.stringify(origin) }, source: { draftId: id, version } },
    ...screenshots.map((screenshot): PlannedItem => ({
      kind: 'draft.screenshot', objectId: shotId(screenshot.id), parentId: ticketId, values: { draft: draftId }, source: { draftId: id, version, screenshot },
      texts: {
        info: JSON.stringify({ width: screenshot.width, height: screenshot.height, theme: screenshot.theme }),
        [ORIGIN]: JSON.stringify({ id: screenshot.id, author: names.nameOf(screenshot.agentId), createdAt: screenshot.createdAt } satisfies ScreenshotOrigin),
      },
    })),
  ];
}

function diagramItem(ticketId: string, diagram: SourceDiagram, names: Names): PlannedItem {
  const { id, version, title, agentId, createdAt, nodes, flows } = diagram;
  const origin: DiagramOrigin = {
    id, version, author: names.nameOf(agentId), createdAt,
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node.ref ?? ''])), flows: flows.map(({ from, to, ref = '' }) => [from, to, ref] as const),
  };
  return { kind: 'diagram.save', objectId: names.newId('diagram', id), parentId: ticketId, texts: { title, diagram: JSON.stringify(contentOf(diagram)), [ORIGIN]: JSON.stringify(origin) } };
}

export function attachmentItems(ticketId: string, { drafts, diagrams }: SourceTicket, names: Names): PlannedItem[] {
  return [...drafts.flatMap((draft) => draftItems(ticketId, draft, names)), ...diagrams.map((diagram) => diagramItem(ticketId, diagram, names))];
}

/** Reads and checks one file. The owner signs nothing that could not be shown later. */
export async function readFile(api: Api, projectId: string, { draftId, version, screenshot }: SourceFile): Promise<Buffer> {
  const draft = route`/takeovers/${projectId}/drafts/${draftId}/${version}`;
  if (screenshot === undefined) {
    const { html } = await api.call<{ html: unknown }>('GET', draft);
    return Buffer.from(text(html, 'html', HTML_SIZE), 'utf8');
  }
  const { id, width, height, theme } = screenshot;
  const { png_base64 } = await api.call<Pick<ScreenshotInput, 'png_base64'>>('GET', `${draft}${route`/screenshots/${id}`}`);
  return checkScreenshot({ png_base64, width, height, theme }).png;
}

/** Every file at these tickets. */
export const filesIn = (tickets: readonly SourceTicket[]): SourceFile[] => tickets.flatMap(({ drafts }) => drafts.flatMap(
  ({ id: draftId, version, screenshots }) => [{ draftId, version }, ...screenshots.map((screenshot) => ({ draftId, version, screenshot }))]));

export interface LoadedFiles { readonly read: (source: SourceFile) => Promise<Buffer>; readonly digests: readonly string[] }
/** Reads each of them once, so that everything that follows is about the same bytes. */
export async function loadFiles(files: readonly SourceFile[], read: (source: SourceFile) => Promise<Buffer>, progress: (done: number, total: number) => void = (): void => undefined): Promise<LoadedFiles> {
  const nameOf = ({ draftId, version, screenshot }: SourceFile): string => JSON.stringify([draftId, version, screenshot?.id ?? null]);
  const contents = new Map<string, Buffer>();
  const digests: string[] = [];
  for (const [index, file] of files.entries()) {
    progress(index, files.length);
    const content = await read(file);
    contents.set(nameOf(file), content);
    digests.push(createHash('sha256').update(content).digest('hex'));
  }
  return { digests, read: (file) => Promise.resolve(contents.get(nameOf(file)) as Buffer) };
}

// ---- Comparison ----

/** Names what differs, except the content of files. */
export function attachmentDifferences(taken: BoardTicket, items: readonly PlannedItem[]): string[] {
  const itemsOf = (kind: string): readonly PlannedItem[] => items.filter((item) => item.kind === kind);
  const expectedShots = (draftId: string): unknown[] =>
    itemsOf('draft.screenshot').filter(({ values }) => values?.['draft'] === draftId).map(({ objectId, texts }) => [objectId, texts?.['info'], texts?.[ORIGIN]]);
  const expectedDrafts = itemsOf('draft.save').map(({ objectId, texts }) => [objectId, [[texts?.['title'], texts?.[ORIGIN], null, null]]]);
  const drafts = taken.drafts.map(({ id, versions }) => [id, versions.map(({ texts, review, approvedAt }) => [textOf(texts['title']), textOf(texts[ORIGIN]), review, approvedAt])]);
  const shots = ({ versions }: BoardDraft): unknown[] => versions.flatMap(({ screenshots }) => screenshots.map(({ id, info, origin }) => [id, textOf(info), textOf(origin)]));
  const expectedDiagrams = itemsOf('diagram.save').map(({ objectId, texts }) => [objectId, null, [[texts?.['title'], texts?.['diagram'], texts?.[ORIGIN]]]]);
  const diagrams = taken.diagrams.map(({ id, deleted, versions }) => [id, deleted, versions.map(({ texts }) => ['title', 'diagram', ORIGIN].map((field) => textOf(texts[field])))]);
  const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  return [
    ...(isSame(expectedDrafts, drafts) ? [] : ['HTML drafts']),
    ...(isSame(expectedDrafts.map(([id]) => expectedShots(id as string)), taken.drafts.map(shots)) ? [] : ['screenshots']),
    ...(isSame(expectedDiagrams, diagrams) ? [] : ['process diagrams']),
  ];
}

/** One file as the new project has it. Throws an `E2eError` if it is gone. */
export function takenFile(project: Project, { objectId, parentId = '', values }: PlannedItem): Buffer {
  const draftId = values?.['draft'] ?? objectId;
  const version = project.state.tickets.get(parentId)?.drafts.find(({ id }) => id === draftId)?.versions[0] as DraftVersion;
  const { file } = draftId === objectId ? version : version.screenshots.find(({ id }) => id === objectId) as BoardScreenshot;
  return project.content(file);
}

/** Whether it has exactly the bytes the old one shows now. */
export const isSameFile = async (project: Project, item: PlannedItem, read: (source: SourceFile) => Promise<Buffer>): Promise<boolean> =>
  takenFile(project, item).equals(await read(item.source as SourceFile));

// ---- Reading what is written next to taken over attachments ----

/** Null if it was not taken over. */
export const readOrigin = (origin: Text | undefined): unknown => parse(origin ?? 'null');

export const originOfDraft = ({ texts }: DraftVersion): DraftOrigin | null => readOrigin(texts[ORIGIN]) as DraftOrigin | null;
export const originOfScreenshot = ({ origin }: BoardScreenshot): ScreenshotOrigin | null => readOrigin(origin) as ScreenshotOrigin | null;
export const originOfDiagram = ({ versions }: BoardDiagram): DiagramOrigin | null => readOrigin(versions[0]?.texts[ORIGIN]) as DiagramOrigin | null;

/** The diagram with the short ids it had before, so that steps keep the ones people have quoted. */
export function withFormerRefs({ lanes, nodes, flows }: ProcessDiagramInput, origin: DiagramOrigin | null): ProcessDiagramInput | undefined {
  if (origin === null) return undefined;
  const known = new Map(origin.flows.map(([from, to, ref]) => [`${from}>${to}`, ref]));
  const named = <T extends object>(each: T, ref: string | undefined): (T & { ref: string })[] => (ref !== undefined && REF.test(ref) ? [{ ...each, ref }] : []);
  return {
    lanes, nodes: nodes.flatMap((node) => named(node, origin.nodes[node.id])),
    flows: flows.flatMap((flow) => named(flow, known.get(`${flow.from}>${flow.to}`))),
  };
}
