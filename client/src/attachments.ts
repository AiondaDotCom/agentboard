import { randomUUID } from 'node:crypto';
import type { AttachmentVersion, BoardDiagram, BoardDraft, DraftVersion } from '../../src/e2e/attachments.js';
import { BoardRuleError, type BoardTicket } from '../../src/e2e/board.js';
import type { ChainHead } from '../../src/e2e/entry.js';
import { checkReview, checkScreenshot, text, type DraftScreenshot, type ScreenshotInput } from '../../src/services/html-drafts.js';
import { label, LIMITS, validateDiagram } from '../../src/services/process-diagrams.js';
import { htmlOf, screenshotsOf } from './attachment-view.js';
import type { Project } from './project.js';

/** Writes drafts, screenshots and process diagrams. Content is checked here, because the server cannot read it. */

interface Target { readonly ticketId: string; readonly id: string; readonly version: number }
/** Runs on the newest state, and refuses a version that has other content than the one looked at. */
type Check = (found: DraftVersion) => void;
interface Save { readonly title: string; readonly id?: string | undefined; readonly expectedVersion?: number | undefined }

function requireExpected(versions: readonly unknown[], expected: number | undefined, name: string): void {
  if (expected !== versions.length) throw new BoardRuleError('outdated', `${name} changed; read latest version before saving or deleting`);
}

/** Id and next version of what is saved. */
function nextVersion(known: BoardDraft | BoardDiagram | undefined, { id, expectedVersion }: Save, name: string): number {
  if (id === undefined && expectedVersion !== undefined) throw new BoardRuleError('invalid', 'An expected version needs the id of what it belongs to');
  if (id === undefined) return 1;
  if (known === undefined) throw new BoardRuleError('not_found', `${name} not found`);
  requireExpected(known.versions, expectedVersion, name);
  return known.versions.length + 1;
}

export function requireDraft(ticket: BoardTicket, id: string, version: number): { draft: BoardDraft; found: DraftVersion } {
  const draft = ticket.drafts.find((other) => other.id === id);
  const found = draft?.versions[version - 1];
  if (draft === undefined || found === undefined) throw new BoardRuleError('not_found', 'Draft version not found');
  return { draft, found };
}

export function requireDiagram(ticket: BoardTicket, id: string): BoardDiagram {
  const diagram = ticket.diagrams.find((other) => other.id === id && other.deleted === null);
  if (diagram === undefined) throw new BoardRuleError('not_found', 'Diagram not found');
  return diagram;
}

const referTo = ({ seq, hash }: AttachmentVersion): ChainHead => ({ seq, hash });

function requireLatest(draft: BoardDraft, version: number): void {
  if (version !== draft.versions.length) throw new BoardRuleError('outdated', 'Only the latest version can be reviewed or approved');
}

export async function saveDraft(project: Project, ticketId: string, input: Save & { html: string }): Promise<Target> {
  const title = text(input.title, 'title', 200);
  const content = Buffer.from(text(input.html, 'html', 512 * 1024), 'utf8');
  const id = input.id ?? randomUUID();
  let version = 1;
  await project.changeAttachment(() => {
    const ticket = project.requireTicket(ticketId);
    version = nextVersion(ticket.drafts.find((draft) => draft.id === id), input, 'Draft');
    return { head: { kind: 'draft.save', objectId: id, parentId: ticket.id }, content: { title }, file: content };
  });
  return { ticketId, id, version };
}

export async function addScreenshot(project: Project, { ticketId, id: draftId, version }: Target, input: ScreenshotInput, check?: Check): Promise<string> {
  const { png, width, height, theme } = checkScreenshot(input);
  const id = randomUUID();
  await project.changeAttachment(() => {
    const ticket = project.requireTicket(ticketId);
    const { found } = requireDraft(ticket, draftId, version);
    check?.(found);
    return { head: { kind: 'draft.screenshot', objectId: id, parentId: ticket.id, refers: referTo(found) }, content: { info: JSON.stringify({ width, height, theme }), draft: draftId }, file: png };
  });
  return id;
}

export interface Review { readonly status: string; readonly findings: string; readonly screenshotIds: string[]; readonly visuallyInspected: unknown }

export function reviewDraft(project: Project, { ticketId, id, version }: Target, { status, findings, screenshotIds, visuallyInspected }: Review, check?: Check): Promise<void> {
  return project.changeAttachment(() => {
    const ticket = project.requireTicket(ticketId);
    const { draft, found } = requireDraft(ticket, id, version);
    check?.(found);
    requireLatest(draft, version);
    const available: DraftScreenshot[] = screenshotsOf(project, found).valid;
    const notes = checkReview(status, findings, screenshotIds, visuallyInspected, available);
    return { head: { kind: 'draft.review', objectId: id, parentId: ticket.id, refers: referTo(found) }, content: { review: JSON.stringify({ status, findings: notes, screenshotIds }) } };
  });
}

/** Only for the person at the local board. No tool leads here, and everyone refuses it from an agent. */
export function approveDraft(project: Project, { ticketId, id, version }: Target, check?: Check): Promise<void> {
  return project.changeAttachment(() => {
    const ticket = project.requireTicket(ticketId);
    const { draft, found } = requireDraft(ticket, id, version);
    check?.(found);
    requireLatest(draft, version);
    // Nobody can approve what cannot be shown
    htmlOf(project, found);
    return { head: { kind: 'draft.approve', objectId: id, parentId: ticket.id, refers: referTo(found) } };
  }, 'owner');
}

export async function saveDiagram(project: Project, ticketId: string, input: Save & { diagram: unknown }): Promise<Target> {
  const title = label(input.title, 'title', LIMITS.title);
  // Without the short ids: every client derives them from the versions
  const diagram = JSON.stringify(validateDiagram(input.diagram));
  const id = input.id ?? randomUUID();
  let version = 1;
  await project.changeAttachment(() => {
    const ticket = project.requireTicket(ticketId);
    version = nextVersion(ticket.diagrams.find((other) => other.id === id && other.deleted === null), input, 'Diagram');
    return { head: { kind: 'diagram.save', objectId: id, parentId: ticket.id }, content: { title, diagram } };
  });
  return { ticketId, id, version };
}

/** Returns how many versions it had. A version saved in the meantime survives. */
export async function deleteDiagram(project: Project, ticketId: string, id: string, expectedVersion: number | undefined): Promise<number> {
  await project.changeAttachment(() => {
    const ticket = project.requireTicket(ticketId);
    const { versions } = requireDiagram(ticket, id);
    requireExpected(versions, expectedVersion, 'Diagram');
    return { head: { kind: 'diagram.delete', objectId: id, parentId: ticket.id, refers: referTo(versions.at(-1) as AttachmentVersion) } };
  });
  return expectedVersion as number;
}
