import type { Express, Request, RequestHandler } from 'express';
import { boundsOf, isObjectId, unfinishedDependencies, type BoardState, type BoardTicket } from '../../src/e2e/board.js';
import type { Entry } from '../../src/e2e/entry.js';
import { reopenColumn } from '../../src/columns.js';
import type { ColumnDef } from '../../src/types.js';
import { checkColumns, checkName, checkFields, checkTicket, withProjectVersion, withVersion, type Expected } from './expected.js';
import type { PlainOperations } from './plain-operations.js';
import type { NewTicket, Project, TicketUpdate } from './project.js';
import { deletionState, UncertainError } from './repeated.js';
import { projectView, ticketView, ticketViews } from './view.js';

/**
 * If the answer to the same change was lost before, it is found by its operation id and not carried out again.
 * Then this returns its entry. A page names its requests with `request_id`, so that the same text can be sent
 * again on purpose. Without one, the content of the request counts.
 */
async function once(calls: PlainOperations, project: Project, op: string, args: { readonly body: unknown; readonly id?: string }, work: (staged: Project) => Promise<unknown>): Promise<Entry | undefined> {
  const run = async (staged: Project): Promise<void> => { await work(staged); };
  const { request_id: requestId } = args.body as { request_id?: unknown };
  if (typeof requestId === 'string' && isObjectId(requestId)) return project.together(run, requestId);
  const ids = await calls.beginTogether(project.id, [{ op, args }]);
  let earlier: Entry | undefined;
  try {
    earlier = await project.together(run, ids.operationId);
  } catch (error) {
    await (error instanceof UncertainError || ids.isReused ? calls.release([ids]) : calls.finish([ids]));
    throw error;
  }
  await calls.finish([ids]);
  return earlier;
}
const markOf = (earlier: Entry | undefined): { repeated?: true } => (earlier === undefined ? {} : { repeated: true });
/** What the entry has created. */
const createdIn = (project: Project, earlier: Entry, kind: string): string => project.changesAt(earlier.seq).find((change) => change.kind === kind)?.objectId ?? '';

/** What a person can change in the local board. The browser always names what it has shown. */
export function ticketRoutes(app: Express, base: string, answer: (work: (req: Request) => unknown) => RequestHandler, projectOf: (req: Request) => Project, ticketOf: (req: Request) => [Project, BoardTicket], calls: () => PlainOperations): void {
  const route = `${base}/tickets/:ticketId`;
  const versionOf = (req: Request): Expected => {
    const { expected_version } = req.body as { expected_version?: unknown };
    return typeof expected_version === 'string' ? expected_version : undefined;
  };
  const show = (project: Project, id: string): object => {
    const ticket = project.state.tickets.get(id);
    return ticket?.deleted === null ? withVersion(project, ticketView(project, ticket)) : { id };
  };
  app.get(route, answer((req) => { const [project, ticket] = ticketOf(req); return withVersion(project, ticketView(project, ticket)); }));
  app.get(`${base}/tickets`, answer((req) => {
    const project = projectOf(req);
    const data = ticketViews(project).map((view) => withVersion(project, view));
    return { data, total: data.length, page: 1, per_page: data.length, total_pages: 1 };
  }));
  app.post(`${base}/tickets`, answer(async (req) => {
    const project = projectOf(req);
    const { title, description, column, priority } = req.body as NewTicket;
    let id = '';
    const earlier = await once(calls(), project, 'create_ticket', { body: req.body as unknown }, async (staged) => { id = await staged.createTicket({ title, description, column, priority }); });
    return { ...show(project, earlier === undefined ? id : createdIn(project, earlier, 'ticket.create')), ...markOf(earlier) };
  }));
  app.post(`${route}/comments`, answer(async (req) => {
    const [project, { id: ticketId }] = ticketOf(req);
    let id = '';
    const earlier = await once(calls(), project, 'add_comment', { id: ticketId, body: req.body as unknown }, async (staged) => { id = await staged.addComment(ticketId, (req.body as { body?: string }).body ?? ''); });
    return { id: earlier === undefined ? id : createdIn(project, earlier, 'comment.create'), ...markOf(earlier) };
  }));
  const moveTo = (pick: (state: BoardState, ticket: BoardTicket) => string): RequestHandler => answer(async (req) => {
    const [project, ticket] = ticketOf(req);
    await project.updateTicket(ticket.id, { column: pick(project.state, ticket) });
    return show(project, ticket.id);
  });
  app.post(`${route}/close`, moveTo((state) => boundsOf(state).last));
  app.post(`${route}/open`, moveTo((state, found) => reopenColumn(state.columns, unfinishedDependencies(state, found).length > 0)));
  app.patch(route, answer(async (req) => {
    const [project, { id }] = ticketOf(req);
    const { title, description, priority, blockedReason } = (req.body as { changes?: TicketUpdate }).changes ?? {};
    const earlier = await once(calls(), project, 'update_ticket', { id, body: req.body as unknown }, (staged) => staged.updateTicket(id, { title, description, priority, blockedReason }, checkFields(staged, versionOf(req))));
    return { ...show(project, id), ...markOf(earlier) };
  }));
  app.delete(route, answer(async (req) => {
    const project = projectOf(req);
    const id = String(req.params['ticketId']);
    const earlier = await once(calls(), project, 'delete_ticket', { id, body: req.body as unknown }, (staged) => staged.deleteTicket(id, checkTicket(staged, versionOf(req))));
    // Restored since the first time, it is there again
    return { ...deletionState(project, id), ...markOf(earlier) };
  }));
  app.put(`${base}/name`, answer(async (req) => {
    const project = projectOf(req);
    const { name, shown } = req.body as { name?: string; shown?: string };
    await project.updateProject({ name: (name ?? '').trim() }, checkName(project, shown));
    return withProjectVersion(project, projectView(project));
  }));
  app.put(`${base}/columns`, answer(async (req) => {
    const project = projectOf(req);
    const { columns, shown } = req.body as { columns: ColumnDef[]; shown?: ColumnDef[] };
    await project.updateProject({ columns }, checkColumns(project, shown));
    return withProjectVersion(project, projectView(project));
  }));
}
