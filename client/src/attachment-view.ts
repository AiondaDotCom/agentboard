import type { AttachmentVersion, BoardDiagram, BoardDraft, BoardScreenshot, DraftVersion } from '../../src/e2e/attachments.js';
import type { BoardTicket, Change } from '../../src/e2e/board.js';
import {
  checkReview, checkScreenshot, checkViewport, text, VISUAL_REVIEW_INSTRUCTIONS, type DraftPresentation, type DraftReview, type DraftScreenshot,
} from '../../src/services/html-drafts.js';
import { assignRefs, label, LIMITS, validateDiagram, type ProcessDiagramInput, type ProcessDiagramVersion } from '../../src/services/process-diagrams.js';
import { versionIdOf } from './expected.js';
import type { Previews } from './previews.js';
import { textOf, type Project } from './project.js';
import { originOfDiagram, originOfDraft, originOfScreenshot, withFormerRefs, type DiagramOrigin, type DraftOrigin, type ScreenshotOrigin } from './take-over-attachments.js';
import { agentOf, iso } from './view.js';

/**
 * Drafts and process diagrams in the shapes of the REST API. A member may have
 * signed anything, so everything is checked again here. What is not valid becomes
 * an `error` and is never shown.
 */
export interface DraftView extends DraftPresentation {
  readonly version_id: string;
  readonly contentUrl: string;
  readonly screenshots: (DraftScreenshot & { url: string; takenOver?: ScreenshotOrigin })[];
  readonly error?: string;
  /** What the old project said about it. Its review and approval do not count, so they never appear in the usual fields. */
  readonly takenOver?: DraftOrigin & { readonly note: string };
}
export type DiagramView = ProcessDiagramVersion & { readonly version_id: string; readonly error?: string; readonly takenOver?: Omit<DiagramOrigin, 'nodes' | 'flows'> & { readonly note: string } };

const NOT_SIGNED = 'Taken over from a project without encryption. Not signed by the original authors. A review or approval mentioned here does not count';

const NO_DIAGRAM: ProcessDiagramInput = { lanes: [], nodes: [], flows: [] };

const titleOf = ({ texts }: AttachmentVersion): string => textOf(texts['title']);

/** Runs a check of content. Returns why it failed, so that the rest can still be shown. */
function attempt<T>(name: string, problems: string[], work: () => T): T | undefined {
  try {
    return work();
  } catch (error) {
    problems.push(`${name} is not valid: ${error instanceof SyntaxError ? 'it cannot be read' : (error as Error).message}`);
    return undefined;
  }
}

export function screenshotsOf(project: Project, { screenshots }: DraftVersion): { valid: DraftScreenshot[]; problems: string[] } {
  const problems: string[] = [];
  const valid = screenshots.flatMap((shot) => attempt(`Screenshot ${shot.id}`, problems, () => {
    const { width, height, theme } = checkViewport(JSON.parse(textOf(shot.info)) as DraftScreenshot | null);
    return [{ id: shot.id, width, height, theme, agentId: agentOf(project, shot.author) as string, createdAt: iso(shot.time) }];
  }) ?? []);
  return { valid, problems };
}

export function htmlOf(project: Project, { file }: DraftVersion): string {
  return text(new TextDecoder('utf-8', { fatal: true }).decode(project.content(file)), 'html', 512 * 1024);
}

export function pngOf(project: Project, version: DraftVersion, id: string): Buffer | undefined {
  const shot = version.screenshots.find((other) => other.id === id);
  if (shot === undefined) return undefined;
  const png = project.content(shot.file);
  const { width, height, theme } = JSON.parse(textOf(shot.info)) as DraftScreenshot;
  return checkScreenshot({ png_base64: png.toString('base64'), width, height, theme }).png;
}

function reviewOf(project: Project, { review }: DraftVersion, screenshots: readonly DraftScreenshot[], problems: string[]): DraftReview | null {
  if (review === null) return null;
  return attempt('The review', problems, () => {
    const { status, findings, screenshotIds } = JSON.parse(textOf(review.text)) as DraftReview;
    return { status, findings: checkReview(status, findings, screenshotIds, true, screenshots), screenshotIds, agentId: agentOf(project, review.author) as string, createdAt: iso(review.time) };
  }) ?? null;
}

/** `origin` is empty for the local board, which uses the addresses itself. */
export interface PreviewPlace { readonly previews: Previews; readonly origin: string }

export function draftView(project: Project, ticket: BoardTicket, draft: BoardDraft, version: number, { previews, origin }: PreviewPlace, withHtml = false): DraftView {
  const found = draft.versions[version - 1] as DraftVersion;
  const { valid, problems } = screenshotsOf(project, found);
  const review = reviewOf(project, found, valid, problems);
  const title = attempt('The title', problems, () => text(titleOf(found), 'title', 200)) ?? '';
  const html = withHtml ? attempt('The HTML', problems, () => htmlOf(project, found)) : undefined;
  const previewPath = previews.pathOf({ project, ticketId: ticket.id, draftId: draft.id, version, hash: found.hash });
  const previewUrl = origin + previewPath;
  const takenOver = version === 1 ? originOfDraft(found) : null;
  return {
    id: draft.id, ticketId: ticket.id, version, title, html, agentId: agentOf(project, found.author) as string, createdAt: iso(found.time), version_id: versionIdOf(found, 'draft', draft.id),
    review, reviewStatus: review?.status ?? 'pending', approvedAt: found.approvedAt === null ? null : iso(found.approvedAt),
    previewPath, previewUrl, contentUrl: previewUrl,
    screenshots: valid.map((shot) => {
      const from = originOfScreenshot(found.screenshots.find(({ id }) => id === shot.id) as BoardScreenshot);
      return { ...shot, url: `${previewUrl}/screenshots/${shot.id}`, ...(from === null ? {} : { takenOver: from }) };
    }),
    captureUrls: [390, 1280].flatMap((width) => ['light', 'dark'].map((theme) => ({ width, theme, url: `${previewUrl}?theme=${theme}` }))),
    instructions: VISUAL_REVIEW_INSTRUCTIONS,
    ...(takenOver === null ? {} : { takenOver: { note: NOT_SIGNED, ...takenOver } }),
    ...(problems.length === 0 ? {} : { error: problems.join('\n') }),
  };
}

const newestFirst = <T extends { createdAt: string; version: number }>(views: T[]): T[] =>
  views.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version - a.version);

export function draftViews(project: Project, ticket: BoardTicket, place: PreviewPlace): DraftView[] {
  return newestFirst(ticket.drafts.flatMap((draft) => draft.versions.map((_, index) => draftView(project, ticket, draft, index + 1, place))));
}

/** All versions, the oldest first: the short ids (S1, F1) of a version continue those of the one before. */
export function diagramVersions(project: Project, ticket: BoardTicket, diagram: BoardDiagram): DiagramView[] {
  const { id, versions } = diagram;
  const origin = originOfDiagram(diagram);
  let previous: ProcessDiagramInput | undefined;
  return versions.map((version, index) => {
    const problems: string[] = [];
    const title = attempt('The title', problems, () => label(titleOf(version), 'title', LIMITS.title)) ?? '';
    const valid = attempt('This process diagram', problems, () => validateDiagram(JSON.parse(textOf(version.texts['diagram']))));
    if (valid !== undefined) previous = assignRefs(valid, index === 0 ? withFormerRefs(valid, origin) : previous);
    return {
      id, ticketId: ticket.id, version: index + 1, title, ...(valid === undefined ? NO_DIAGRAM : previous as ProcessDiagramInput),
      agentId: agentOf(project, version.author) as string, createdAt: iso(version.time), version_id: versionIdOf(version, 'diagram', id),
      ...(origin === null || index > 0 ? {} : { takenOver: { note: NOT_SIGNED, id: origin.id, version: origin.version, author: origin.author, createdAt: origin.createdAt } }),
      ...(problems.length === 0 ? {} : { error: problems.join('\n') }),
    };
  });
}

export function diagramViews(project: Project, ticket: BoardTicket): DiagramView[] {
  return newestFirst(ticket.diagrams.filter(({ deleted }) => deleted === null).flatMap((diagram) => diagramVersions(project, ticket, diagram)));
}

/** Names for the list of deleted tickets. */
export function attachmentTitles(ticket: BoardTicket): { drafts: string[]; processDiagrams: string[] } {
  const titles = (items: readonly (BoardDraft | BoardDiagram)[]): string[] => [...new Set(items.flatMap(({ versions }) => (versions as readonly AttachmentVersion[]).map(titleOf)))];
  return { drafts: titles(ticket.drafts), processDiagrams: titles(ticket.diagrams.filter(({ deleted }) => deleted === null)) };
}

/** What the board shows as an event, in the words of plain projects. The frontend looks for them to reload a section. */
/** Everything in a takeover counts from its release on, not from its own entry, and brings the first version. */
function versionOf(versions: readonly AttachmentVersion[], { refers }: Change, seq: number): { readonly title: string; readonly number: string } {
  const found = versions.findIndex((version) => version.seq === (refers?.seq ?? seq));
  const index = found < 0 && refers === undefined ? 0 : found;
  const version = versions[index];
  return version === undefined ? { title: '', number: '' } : { title: titleOf(version), number: `v${String(index + 1)}` };
}

export function attachmentDetail(ticket: BoardTicket | undefined, change: Change, seq: number): string {
  const { kind, objectId } = change;
  const text = (...parts: string[]): string => parts.filter((part) => part !== '').join(' ');
  if (kind.startsWith('diagram.')) {
    const { title, number } = versionOf(ticket?.diagrams.find(({ id }) => id === objectId)?.versions ?? [], change, seq);
    return kind === 'diagram.delete' ? text('Process diagram removed:', title) : text('Process diagram:', title, number);
  }
  // The entry of a version belongs to one draft, unless it saved several. Then the screenshot itself tells
  const draft = ticket?.drafts.find(({ id, versions }) => id === objectId || versions.some(({ screenshots }) => screenshots.some((shot) => shot.id === objectId)));
  const { title, number } = versionOf(draft?.versions ?? [], change, seq);
  if (kind === 'draft.save') return text('HTML draft:', title, number);
  return text({ 'draft.screenshot': 'HTML draft screenshot', 'draft.review': 'HTML draft review' }[kind] ?? 'User approved HTML draft', number);
}
