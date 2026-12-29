import type { Express, Request, RequestHandler } from 'express';
import type { BoardTicket } from '../../src/e2e/board.js';
import type { ColumnDef } from '../../src/types.js';
import { checkColumns, checkName, checkFields, checkTicket, withVersion, type Expected } from './expected.js';
import type { PlainOperations } from './plain-operations.js';
import type { Project, TicketUpdate } from './project.js';
import { UncertainError } from './repeated.js';
import { projectView, ticketView } from './view.js';

/** If the answer to the same change was lost before, it is found by its operation id and not carried out again. */
async function once(calls: PlainOperations, project: Project, op: string, args: Record<string, unknown>, work: (staged: Project) => Promise<void>): Promise<void> {
  const ids = await calls.beginTogether(project.id, [{ op, args }]);
  try {
    await project.together(work, ids.operationId);
  } catch (error) {
    await (error instanceof UncertainError || ids.isReused ? calls.release([ids]) : calls.finish([ids]));
    throw error;
  }
  await calls.finish([ids]);
}

/** What a person can change in the local board. The browser always names what it has shown. */
export function ticketRoutes(app: Express, base: string, answer: (work: (req: Request) => unknown) => RequestHandler, projectOf: (req: Request) => Project, ticketOf: (req: Request) => [Project, BoardTicket], calls: () => PlainOperations): void {
  const route = `${base}/tickets/:ticketId`;
  const versionOf = (req: Request): Expected => {
    const { expected_version } = req.body as { expected_version?: unknown };
    return typeof expected_version === 'string' ? expected_version : undefined;
  };
  app.get(route, answer((req) => { const [project, ticket] = ticketOf(req); return withVersion(project, ticketView(project, ticket)); }));
  app.patch(route, answer(async (req) => {
    const [project, { id }] = ticketOf(req);
    const { title, description, priority, blockedReason } = (req.body as { changes?: TicketUpdate }).changes ?? {};
    await once(calls(), project, 'update_ticket', { id, body: req.body as unknown }, (staged) => staged.updateTicket(id, { title, description, priority, blockedReason }, checkFields(staged, versionOf(req))));
    const ticket = project.state.tickets.get(id);
    return ticket === undefined ? { id } : withVersion(project, ticketView(project, ticket));
  }));
  app.delete(route, answer((req) => {
    const project = projectOf(req);
    const id = String(req.params['ticketId']);
    return once(calls(), project, 'delete_ticket', { id, body: req.body as unknown }, (staged) => staged.deleteTicket(id, checkTicket(staged, versionOf(req))));
  }));
  app.put(`${base}/name`, answer(async (req) => {
    const project = projectOf(req);
    const { name, shown } = req.body as { name?: string; shown?: string };
    await project.updateProject({ name: (name ?? '').trim() }, checkName(project, shown));
    return projectView(project);
  }));
  app.put(`${base}/columns`, answer(async (req) => {
    const project = projectOf(req);
    const { columns, shown } = req.body as { columns: ColumnDef[]; shown?: ColumnDef[] };
    await project.updateProject({ columns }, checkColumns(project, shown));
    return projectView(project);
  }));
}
