import { z } from 'zod';
import { VISUAL_REVIEW_INSTRUCTIONS } from '../../src/services/html-drafts.js';
import { LIMITS, NODE_TYPES, PROCESS_DIAGRAM_INSTRUCTIONS } from '../../src/services/process-diagrams.js';
import type { BoardDiagram, BoardDraft } from '../../src/e2e/attachments.js';
import { BoardRuleError, type BoardTicket } from '../../src/e2e/board.js';
import { addScreenshot, deleteDiagram, requireDiagram, requireDraft, reviewDraft, saveDiagram, saveDraft } from './attachments.js';
import { diagramVersions, diagramViews, draftView, draftViews, screenshotsOf, type DiagramView, type DraftView } from './attachment-view.js';
import { onSeenVersion, onVersion, type Expected } from './expected.js';
import { tool, type Tool } from './mcp.js';
import type { PreviewServer } from './previews.js';
import type { Project } from './project.js';

const target = { project_id: z.string().describe('Project ID'), ticket_id: z.string().describe('Ticket ID') };
const version = z.number().int().positive();
const draftVersion = { ...target, draft_id: z.string(), version };
const expected = z.union([z.string(), version]).optional().describe('REQUIRED for something that exists: in encrypted projects the `version_id` of the version you have read, in projects with `encrypted: false` its number `version`. If it is missing or no longer the newest, nothing is changed and you get the newest one.');

const seen = z.string().optional().describe('REQUIRED in encrypted projects: the `version_id` of the draft version you have looked at. If this version has other content now, nothing is saved and you get the present one. Leave it out in projects with `encrypted: false`.');

/** Something new has no version yet. Any number is refused there. */
const unexpected = (given: Expected): number | undefined => (given === undefined ? undefined : 0);

/** Drafts and process diagrams, with the same names and arguments as on the server. There is no tool for an approval. */
export function attachmentTools(open: (projectId: string) => Promise<Project>, server: PreviewServer): Record<string, Tool> {
  const find = async (projectId: string, ticketId: string): Promise<[Project, BoardTicket]> => {
    const project = await open(projectId);
    return [project, project.findTicket(ticketId)];
  };
  const draftOf = (project: Project, ticketId: string, id: string): BoardDraft | undefined => project.requireTicket(ticketId).drafts.find((draft) => draft.id === id);
  const place = async (): Promise<Parameters<typeof draftViews>[2]> => ({ previews: server.previews, origin: await server.start() });
  const showDraft = async (project: Project, ticketId: string, id: string, number: number): Promise<DraftView> => {
    const ticket = project.requireTicket(ticketId);
    return draftView(project, ticket, requireDraft(ticket, id, number).draft, number, await place(), true);
  };
  const showDiagram = (project: Project, ticketId: string, id: string, number: number): DiagramView => {
    const ticket = project.requireTicket(ticketId);
    const found = diagramVersions(project, ticket, requireDiagram(ticket, id))[number - 1];
    if (found === undefined) throw new BoardRuleError('not_found', 'Diagram version not found');
    return found;
  };
  return {
    save_html_draft: tool(`Create a static HTML/CSS mockup at a ticket or save a new immutable version (draft_id plus expected_version). Preview addresses work on this computer only. ${VISUAL_REVIEW_INSTRUCTIONS}`, {
      ...target, title: z.string(), html: z.string().max(524_288), draft_id: z.string().optional(), expected_version: expected,
    }, async ({ project_id, ticket_id, title, html, draft_id, expected_version }) => {
      const [project, { id: ticketId }] = await find(project_id, ticket_id);
      const save = async (expectedVersion?: number): Promise<DraftView> => {
        const saved = await saveDraft(project, ticketId, { title, html, id: draft_id, expectedVersion });
        return showDraft(project, ticketId, saved.id, saved.version);
      };
      if (draft_id === undefined) return save(unexpected(expected_version));
      return onVersion(project, () => draftOf(project, ticketId, draft_id), expected_version, (number) => showDraft(project, ticketId, draft_id, number), save);
    }),
    list_html_drafts: tool('List all HTML draft versions at a ticket, with screenshots and review status (without HTML source, so it names no `version_id`: read a draft with get_html_draft before you change it, add a screenshot or review it)', target, async ({ project_id, ticket_id }) =>
      draftViews(...await find(project_id, ticket_id), await place()).map(({ version_id: _version, ...rest }) => rest)),
    get_html_draft: tool('Read an exact HTML draft version and its preview URL, source and evidence', draftVersion, async ({ project_id, ticket_id, draft_id, version: number }) => {
      const [project, { id: ticketId }] = await find(project_id, ticket_id);
      return showDraft(project, ticketId, draft_id, number);
    }),
    add_draft_screenshot: tool('Attach an actual browser PNG screenshot to the exact draft version inspected. png_base64 is raw base64 (no data URL); width/height are browser viewport CSS pixels. Never upload fabricated evidence.', {
      ...draftVersion, png_base64: z.string().max(8_388_608), width: z.number().int(), height: z.number().int(), theme: z.enum(['light', 'dark']), expected_version: seen,
    }, async ({ project_id, ticket_id, draft_id, version: number, expected_version, ...image }) => {
      const [project, { id: ticketId }] = await find(project_id, ticket_id);
      const id = await onSeenVersion(() => draftOf(project, ticketId, draft_id), number, expected_version, (shown) => showDraft(project, ticketId, draft_id, shown),
        (check) => addScreenshot(project, { ticketId, id: draft_id, version: number }, image, check));
      return screenshotsOf(project, requireDraft(project.requireTicket(ticketId), draft_id, number).found).valid.find((shot) => shot.id === id);
    }),
    review_html_draft: tool('Record findings only AFTER actually viewing the attached screenshots. Passing requires mobile and desktop in both light and dark mode. This is an AI review, NEVER the approval of the person.', {
      ...draftVersion, status: z.enum(['passed', 'needs_changes']), findings: z.string(), screenshot_ids: z.array(z.string()).min(1), visually_inspected: z.literal(true), expected_version: seen,
    }, async ({ project_id, ticket_id, draft_id, version: number, expected_version, status, findings, screenshot_ids, visually_inspected }) => {
      const [project, { id: ticketId }] = await find(project_id, ticket_id);
      await onSeenVersion(() => draftOf(project, ticketId, draft_id), number, expected_version, (shown) => showDraft(project, ticketId, draft_id, shown),
        (check) => reviewDraft(project, { ticketId, id: draft_id, version: number }, { status, findings, screenshotIds: screenshot_ids, visuallyInspected: visually_inspected }, check));
      return showDraft(project, ticketId, draft_id, number);
    }),
    save_process_diagram: tool(`Attach a simplified BPMN diagram of the business process this ticket describes, or save a new immutable version (diagram_id plus expected_version). ${PROCESS_DIAGRAM_INSTRUCTIONS}`, {
      ...target, title: z.string(),
      lanes: z.array(z.object({ id: z.string(), name: z.string() })).min(1).max(LIMITS.lanes),
      nodes: z.array(z.object({ id: z.string(), type: z.enum(NODE_TYPES), label: z.string().max(LIMITS.label), lane: z.string().describe('Lane id') })).min(2).max(LIMITS.nodes),
      flows: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().optional() })).min(1).max(LIMITS.flows),
      diagram_id: z.string().optional(), expected_version: expected,
    }, async ({ project_id, ticket_id, title, diagram_id, expected_version, ...diagram }) => {
      const [project, { id: ticketId }] = await find(project_id, ticket_id);
      const save = async (expectedVersion?: number): Promise<DiagramView> => {
        const saved = await saveDiagram(project, ticketId, { title, diagram, id: diagram_id, expectedVersion });
        return showDiagram(project, ticketId, saved.id, saved.version);
      };
      if (diagram_id === undefined) return save(unexpected(expected_version));
      return onVersion(project, () => project.requireTicket(ticketId).diagrams.find(({ id, deleted }) => id === diagram_id && deleted === null), expected_version, (number) => showDiagram(project, ticketId, diagram_id, number), save);
    }),
    list_process_diagrams: tool('List all process diagram versions at a ticket (newest first), including lanes, nodes and flows', target, async ({ project_id, ticket_id }) =>
      diagramViews(...await find(project_id, ticket_id))),
    get_process_diagram: tool('Read one exact process diagram version', { ...target, diagram_id: z.string(), version }, async ({ project_id, ticket_id, diagram_id, version: number }) =>
    {
      const [project, { id: ticketId }] = await find(project_id, ticket_id);
      return showDiagram(project, ticketId, diagram_id, number);
    }),
    delete_process_diagram: tool('Remove a process diagram with all its versions from a ticket. Name the newest version you have read in expected_version (its `version_id` in encrypted projects), so that a newer one is not lost.', {
      ...target, diagram_id: z.string(), expected_version: expected,
    }, async ({ project_id, ticket_id, diagram_id, expected_version }) => {
      const [project, ticket] = await find(project_id, ticket_id);
      const diagram = (): BoardDiagram | undefined => project.requireTicket(ticket.id).diagrams.find(({ id, deleted }) => id === diagram_id && deleted === null);
      return onVersion(project, diagram, expected_version, (number) => showDiagram(project, ticket.id, diagram_id, number),
        async (expectedVersion) => ({ deleted: true, id: diagram_id, versions: await deleteDiagram(project, ticket.id, diagram_id, expectedVersion) }));
    }),
  };
}
