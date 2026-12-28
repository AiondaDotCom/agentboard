import type { BoardDiagram, BoardDraft, BoardScreenshot, DraftVersion } from '../../src/e2e/attachments.js';
import { ORIGIN, type BoardTicket } from '../../src/e2e/board.js';
import type { Envelope } from '../../src/e2e/envelope.js';
import type { SourceDiagram, SourceDraft, SourceTicket } from '../../src/e2e/takeover.js';
import { checkScreenshot, text, type DraftReview, type DraftScreenshot, type ScreenshotInput } from '../../src/services/html-drafts.js';
import { label, LIMITS, validateDiagram, type ProcessDiagramInput } from '../../src/services/process-diagrams.js';
import type { Api } from './api.js';
import { message, type Message } from './message.js';
import type { Project, TakeoverItem } from './project.js';
import { route } from './route.js';

/**
 * Drafts, screenshots and process diagrams in a takeover. Only the latest version
 * is copied, because earlier ones are history. Reviews and approvals become part
 * of the origin: they were not signed, so they must not count here.
 */

/** Large content that still has to be read from the old project. */
export interface SourceFile { readonly draftId: string; readonly version: number; readonly screenshot?: DraftScreenshot }
export interface PlannedItem extends TakeoverItem { readonly source?: SourceFile }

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
export async function readFile(api: Api, projectId: string, { draftId, version, screenshot }: SourceFile): Promise<{ field: string; content: Buffer }> {
  const draft = route`/takeovers/${projectId}/drafts/${draftId}/${version}`;
  if (screenshot === undefined) {
    const { html } = await api.call<{ html: unknown }>('GET', draft);
    return { field: 'html', content: Buffer.from(text(html, 'html', HTML_SIZE), 'utf8') };
  }
  const { id, width, height, theme } = screenshot;
  const { png_base64 } = await api.call<Pick<ScreenshotInput, 'png_base64'>>('GET', `${draft}${route`/screenshots/${id}`}`);
  return { field: 'png', content: checkScreenshot({ png_base64, width, height, theme }).png };
}

// ---- Comparison ----

/** Names what differs, except the content of files. */
export function attachmentDifferences(project: Project, taken: BoardTicket, items: readonly PlannedItem[]): string[] {
  const read = (envelope: Envelope | null | undefined, type: string, id: string, field: string): string => project.text(envelope, type, id, field);
  const itemsOf = (kind: string): readonly PlannedItem[] => items.filter((item) => item.kind === kind);
  const expectedShots = (draftId: string): unknown[] =>
    itemsOf('draft.screenshot').filter(({ values }) => values?.['draft'] === draftId).map(({ objectId, texts }) => [objectId, texts?.['info'], texts?.[ORIGIN]]);
  const expectedDrafts = itemsOf('draft.save').map(({ objectId, texts }) => [objectId, [[texts?.['title'], texts?.[ORIGIN], null, null]]]);
  const drafts = taken.drafts.map(({ id, versions }) => [id, versions.map(({ sealed, review, approvedAt }) => [read(sealed['title'], 'draft', id, 'title'), read(sealed[ORIGIN], 'draft', id, ORIGIN), review, approvedAt])]);
  const shots = ({ versions }: BoardDraft): unknown[] => versions.flatMap(({ screenshots }) => screenshots.map(({ id, info, origin }) => [id, read(info, 'screenshot', id, 'info'), read(origin, 'screenshot', id, ORIGIN)]));
  const expectedDiagrams = itemsOf('diagram.save').map(({ objectId, texts }) => [objectId, null, [[texts?.['title'], texts?.['diagram'], texts?.[ORIGIN]]]]);
  const diagrams = taken.diagrams.map(({ id, deleted, versions }) => [id, deleted, versions.map(({ sealed }) => ['title', 'diagram', ORIGIN].map((field) => read(sealed[field], 'diagram', id, field)))]);
  const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  return [
    ...(isSame(expectedDrafts, drafts) ? [] : ['HTML drafts']),
    ...(isSame(expectedDrafts.map(([id]) => expectedShots(id as string)), taken.drafts.map(shots)) ? [] : ['screenshots']),
    ...(isSame(expectedDiagrams, diagrams) ? [] : ['process diagrams']),
  ];
}

/** Whether one file of the new project has exactly the bytes the old one shows now. */
export async function isSameFile(project: Project, { objectId, parentId = '', values, source }: PlannedItem, read: (source: SourceFile) => Promise<{ field: string; content: Buffer }>): Promise<boolean> {
  const draftId = values?.['draft'] ?? objectId;
  const version = project.state.tickets.get(parentId)?.drafts.find(({ id }) => id === draftId)?.versions[0] as DraftVersion;
  const isDraft = draftId === objectId;
  const { file } = isDraft ? version : version.screenshots.find(({ id }) => id === objectId) as BoardScreenshot;
  const { field, content } = await read(source as SourceFile);
  return project.content(file, parentId, { objectType: isDraft ? 'draft' : 'screenshot', objectId, field }).equals(content);
}

// ---- Reading what is written next to taken over attachments ----

const originOf = (project: Project, envelope: Envelope | null | undefined, type: string, id: string): unknown => parse(project.text(envelope, type, id, ORIGIN));

export const originOfDraft = (project: Project, { id }: BoardDraft, { sealed }: DraftVersion): DraftOrigin | null => originOf(project, sealed[ORIGIN], 'draft', id) as DraftOrigin | null;
export const originOfScreenshot = (project: Project, { id, origin }: BoardScreenshot): ScreenshotOrigin | null => originOf(project, origin, 'screenshot', id) as ScreenshotOrigin | null;
export const originOfDiagram = (project: Project, { id, versions }: BoardDiagram): DiagramOrigin | null => originOf(project, versions[0]?.sealed[ORIGIN], 'diagram', id) as DiagramOrigin | null;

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
