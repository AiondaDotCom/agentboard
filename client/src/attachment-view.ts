import type { AttachmentVersion, BoardDiagram, BoardDraft, BoardScreenshot, DraftVersion } from '../../src/e2e/attachments.js';
import type { BoardTicket } from '../../src/e2e/board.js';
import type { ChainChange } from '../../src/e2e/chain.js';
import {
  checkReview, checkScreenshot, checkViewport, text, VISUAL_REVIEW_INSTRUCTIONS, type DraftPresentation, type DraftReview, type DraftScreenshot,
} from '../../src/services/html-drafts.js';
import { assignRefs, label, LIMITS, validateDiagram, type ProcessDiagramInput, type ProcessDiagramVersion } from '../../src/services/process-diagrams.js';
import { versionIdOf } from './expected.js';
import type { Previews } from './previews.js';
import type { Project } from './project.js';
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

function titleOf(project: Project, objectType: string, id: string, { sealed }: AttachmentVersion): string {
  return project.text(sealed['title'], objectType, id, 'title');
}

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
    const { width, height, theme } = checkViewport(JSON.parse(project.text(shot.info, 'screenshot', shot.id, 'info')) as DraftScreenshot | null);
    return [{ id: shot.id, width, height, theme, agentId: agentOf(project, shot.author) as string, createdAt: iso(shot.time) }];
  }) ?? []);
  return { valid, problems };
}

export function htmlOf(project: Project, ticketId: string, draftId: string, { file }: DraftVersion): string {
  return text(new TextDecoder('utf-8', { fatal: true }).decode(project.content(file, ticketId, { objectType: 'draft', objectId: draftId, field: 'html' })), 'html', 512 * 1024);
}

export function pngOf(project: Project, ticketId: string, version: DraftVersion, id: string): Buffer | undefined {
  const shot = version.screenshots.find((other) => other.id === id);
  if (shot === undefined) return undefined;
  const png = project.content(shot.file, ticketId, { objectType: 'screenshot', objectId: id, field: 'png' });
  const { width, height, theme } = JSON.parse(project.text(shot.info, 'screenshot', id, 'info')) as DraftScreenshot;
  return checkScreenshot({ png_base64: png.toString('base64'), width, height, theme }).png;
}

function reviewOf(project: Project, draftId: string, { review }: DraftVersion, screenshots: readonly DraftScreenshot[], problems: string[]): DraftReview | null {
  if (review === null) return null;
  return attempt('The review', problems, () => {
    const { status, findings, screenshotIds } = JSON.parse(project.text(review.text, 'draft', draftId, 'review')) as DraftReview;
    return { status, findings: checkReview(status, findings, screenshotIds, true, screenshots), screenshotIds, agentId: agentOf(project, review.author) as string, createdAt: iso(review.time) };
  }) ?? null;
}

/** `origin` is empty for the local board, which uses the addresses itself. */
export interface PreviewPlace { readonly previews: Previews; readonly origin: string }

export function draftView(project: Project, ticket: BoardTicket, draft: BoardDraft, version: number, { previews, origin }: PreviewPlace, withHtml = false): DraftView {
  const found = draft.versions[version - 1] as DraftVersion;
  const { valid, problems } = screenshotsOf(project, found);
  const review = reviewOf(project, draft.id, found, valid, problems);
  const title = attempt('The title', problems, () => text(titleOf(project, 'draft', draft.id, found), 'title', 200)) ?? '';
  const html = withHtml ? attempt('The HTML', problems, () => htmlOf(project, ticket.id, draft.id, found)) : undefined;
  const previewPath = previews.pathOf({ project, ticketId: ticket.id, draftId: draft.id, version });
  const previewUrl = origin + previewPath;
  const takenOver = version === 1 ? originOfDraft(project, draft, found) : null;
  return {
    id: draft.id, ticketId: ticket.id, version, title, html, agentId: agentOf(project, found.author) as string, createdAt: iso(found.time), version_id: versionIdOf(found, 'draft', draft.id),
    review, reviewStatus: review?.status ?? 'pending', approvedAt: found.approvedAt === null ? null : iso(found.approvedAt),
    previewPath, previewUrl, contentUrl: previewUrl,
    screenshots: valid.map((shot) => {
      const from = originOfScreenshot(project, found.screenshots.find(({ id }) => id === shot.id) as BoardScreenshot);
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
  const origin = originOfDiagram(project, diagram);
  let previous: ProcessDiagramInput | undefined;
  return versions.map((version, index) => {
    const problems: string[] = [];
    const title = attempt('The title', problems, () => label(titleOf(project, 'diagram', id, version), 'title', LIMITS.title)) ?? '';
    const valid = attempt('This process diagram', problems, () => validateDiagram(JSON.parse(project.text(version.sealed['diagram'], 'diagram', id, 'diagram'))));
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
export function attachmentTitles(project: Project, ticket: BoardTicket): { drafts: string[]; processDiagrams: string[] } {
  const titles = (objectType: string, items: readonly (BoardDraft | BoardDiagram)[]): string[] =>
    [...new Set(items.flatMap(({ id, versions }) => versions.map((version) => titleOf(project, objectType, id, version))))];
  return { drafts: titles('draft', ticket.drafts), processDiagrams: titles('diagram', ticket.diagrams.filter(({ deleted }) => deleted === null)) };
}

/** What the board shows as an event, in the words of plain projects. The frontend looks for them to reload a section. */
export function attachmentDetail(project: Project, ticket: BoardTicket | undefined, change: ChainChange, seq: number): string {
  const { kind, objectId, refers } = change;
  if (kind.startsWith('diagram.')) {
    const versions = ticket?.diagrams.find(({ id }) => id === objectId)?.versions ?? [];
    const index = versions.findIndex((version) => version.seq === (refers?.seq ?? seq));
    const title = index < 0 ? '' : titleOf(project, 'diagram', objectId, versions[index] as AttachmentVersion);
    return kind === 'diagram.delete' ? `Process diagram removed: ${title}` : `Process diagram: ${title} v${String(index + 1)}`;
  }
  // The entry of a version belongs to one draft, unless it saved several. Then the screenshot itself tells
  const draft = ticket?.drafts.find(({ id, versions }) => id === objectId || versions.some(({ screenshots }) => screenshots.some((shot) => shot.id === objectId)));
  const index = draft?.versions.findIndex((version) => version.seq === (refers?.seq ?? seq)) ?? -1;
  const number = `v${String(index + 1)}`;
  if (kind === 'draft.save') return `HTML draft: ${draft === undefined ? '' : titleOf(project, 'draft', draft.id, draft.versions[index] as AttachmentVersion)} ${number}`;
  return { 'draft.screenshot': `HTML draft screenshot ${number}`, 'draft.review': `HTML draft review ${number}` }[kind] ?? `User approved HTML draft ${number}`;
}
