import type { Express, Request, RequestHandler } from 'express';
import type { BoardTicket } from '../../src/e2e/board.js';
import { approveDraft, deleteDiagram, requireDiagram } from './attachments.js';
import { onSeenVersion, onVersion } from './expected.js';
import { diagramVersions, diagramViews, draftViews, type DiagramView, type DraftView } from './attachment-view.js';
import type { Previews } from './previews.js';
import type { Project } from './project.js';

/** What the frontend needs for drafts and process diagrams. Only here a person can approve a draft. */
export function attachmentRoutes(app: Express, base: string, previews: Previews, answer: (work: (req: Request) => unknown) => RequestHandler, ticketOf: (req: Request) => [Project, BoardTicket]): void {
  const list = (project: Project, id: string): DraftView[] => draftViews(project, project.requireTicket(id), { previews, origin: '' });
  app.get(`${base}/drafts`, answer((req) => { const [project, { id }] = ticketOf(req); return list(project, id); }));
  app.post(`${base}/drafts/:draftId/versions/:version/approve`, answer(async (req) => {
    const [project, { id: ticketId }] = ticketOf(req);
    const [id, version] = [String(req.params['draftId']), Number(req.params['version'])];
    const show = (number: number): DraftView => list(project, ticketId).find((draft) => draft.id === id && draft.version === number) as DraftView;
    await onSeenVersion(() => project.requireTicket(ticketId).drafts.find((draft) => draft.id === id), version, (req.body as { expected_version?: string }).expected_version, show, (check) => approveDraft(project, { ticketId, id, version }, check));
    return show(version);
  }));
  app.get(`${base}/process-diagrams`, answer((req) => diagramViews(...ticketOf(req))));
  app.delete(`${base}/process-diagrams/:diagramId`, answer(async (req) => {
    const [project, { id: ticketId }] = ticketOf(req);
    const id = String(req.params['diagramId']);
    const show = (number: number): DiagramView => { const ticket = project.requireTicket(ticketId); return diagramVersions(project, ticket, requireDiagram(ticket, id))[number - 1] as DiagramView; };
    const versions = await onVersion(project, () => project.requireTicket(ticketId).diagrams.find((diagram) => diagram.id === id && diagram.deleted === null), (req.body as { expected_version?: string }).expected_version, show,
      (expected) => deleteDiagram(project, ticketId, id, expected));
    return { deleted: true, id, versions };
  }));
}
