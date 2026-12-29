import type { Entry } from '../../src/e2e/entry.js';
import { BoardRuleError, isObjectId } from '../../src/e2e/board.js';
import { ServerError } from './connection.js';
import type { Tool } from './mcp.js';
import type { Ids, Operation, PlainOperations } from './plain-operations.js';
import type { Outcome } from './plain.js';
import type { Project, Workspace } from './project.js';

/** Said whenever a call was not carried out, because the same one had been before. */
export const REPEATED = 'This call was already carried out earlier, when its answer was lost, and was NOT carried out again now. The result is the present state, which others may have changed since. '
  + 'If it should take effect again, make the same call once more: that one counts as new.';

/** Whether something was saved is not known. Never to be confused with a refusal. */
export class UncertainError extends Error {
  constructor(cause: unknown) {
    super(`${(cause as Error).name === 'TamperError' ? 'The' : 'The connection broke, and the'} change may have been saved or not: ${told(cause)}. Read the project before you do anything else`, { cause });
    this.name = 'UncertainError';
  }
}
export const SAME_CALL = 'If the change is missing there, repeat exactly the same call: it is carried out at most once';

/** The server can write anything into its errors. Nobody should take that for a statement of this client. */
export function told(error: unknown): string {
  const { message } = error as Error;
  return error instanceof ServerError ? saidByServer(message) : message;
}
export const saidByServer = (message: string): string => `The server says: ${message.replace(/\s+/g, ' ')}`;

/** Calls that begin or end something: its id is in the entry. */
const ABOUT: Readonly<Record<string, string>> = {
  delete_ticket: 'ticket.delete', delete_process_diagram: 'diagram.delete', create_ticket: 'ticket.create', add_comment: 'comment.create', save_html_draft: 'draft.save', add_draft_screenshot: 'draft.screenshot', save_process_diagram: 'diagram.save',
};
type Tools = Readonly<Record<string, Tool>>;

/** The present state of what `entry` has done for each of these writes, in their order. */
export async function presentStates(project: Project, entry: Entry, operations: readonly Operation[], tools: Tools): Promise<Outcome[]> {
  const changes = [...project.changesAt(entry.seq)];
  const outcomes: Outcome[] = [];
  for (const { op, args } of operations) {
    const index = changes.findIndex(({ kind }) => kind === ABOUT[op]);
    const id = index < 0 ? undefined : changes.splice(index, 1)[0]?.objectId;
    // Meanwhile it can be gone. The call was carried out all the same
    const result = await present(project, entry.seq, { op, args }, id, tools).catch(() => ({ id: id ?? args['ticket_id'] ?? project.id }));
    outcomes.push({ op, ok: true, repeated: true, note: REPEATED, result });
  }
  return outcomes;
}

export const deletionState = (project: Project, ticketId: string): { deleted: boolean; id: string } => ({ deleted: project.state.tickets.get(ticketId)?.deleted !== null, id: ticketId });

async function present(project: Project, seq: number, { op, args }: Operation, id: string | undefined, tools: Tools): Promise<unknown> {
  const read = (name: string, more: Operation['args'] = {}): Promise<unknown> => (tools[name] as Tool).run({ project_id: project.id, ticket_id: args['ticket_id'], ...more });
  const versionOf = (items: readonly { readonly id: string; readonly versions: readonly { readonly seq: number }[] }[]): number =>
    (items.find((item) => item.id === id)?.versions.findIndex((version) => version.seq === seq) ?? -1) + 1;
  // The owner may have restored it since. What is not there at all was deleted for good
  if (op === 'delete_project') return { deleted: project.state.deleted !== null, id: project.id };
  if (op === 'delete_ticket') return deletionState(project, id as string);
  if (op === 'delete_process_diagram') return { deleted: true, id };
  if (op === 'update_project') return read('get_project');
  if (op === 'create_ticket') return read('get_ticket', { ticket_id: id });
  if (op === 'add_comment') return (await read('get_comments') as { id: string }[]).find((comment) => comment.id === id);
  if (op.includes('draft') || op.includes('diagram')) {
    const ticket = project.findTicket(String(args['ticket_id']));
    if (op === 'save_html_draft') return read('get_html_draft', { draft_id: id, version: versionOf(ticket.drafts) });
    if (op === 'save_process_diagram') return read('get_process_diagram', { diagram_id: id, version: versionOf(ticket.diagrams) });
    const draft = await read('get_html_draft', { draft_id: args['draft_id'], version: args['version'] }) as { screenshots: { id: string }[] };
    return op === 'add_draft_screenshot' ? draft.screenshots.find((shot) => shot.id === id) : draft;
  }
  return read('get_ticket');
}

/**
 * Creates an encrypted project once, although the answer may get lost. Its ids are remembered before the
 * first attempt, so the same call finds the project again instead of making another one. A page names its
 * requests itself: then the project gets that id, and nothing has to be remembered.
 */
export async function createOnce(workspace: Workspace, calls: PlainOperations, args: Operation['args'], create: (ids: Ids & { readonly objectId: string }) => Promise<Project>): Promise<{ project: Project; isRepeated: boolean }> {
  const { request_id: named } = args;
  const isNamed = typeof named === 'string' && isObjectId(named);
  const [begun] = isNamed ? [{ operationId: named, objectId: named, by: '', isReused: true }] : await calls.begin([{ op: 'create_project', args }], '');
  const ids = begun as Ids & { readonly objectId: string };
  try {
    const isRepeated = ids.isReused && (await workspace.ids()).listed.has(ids.objectId);
    const project = isRepeated ? await workspace.open(ids.objectId) : await create(ids);
    if (isRepeated) await workspace.signDirectory();
    if (!isNamed) await calls.finish([ids]);
    return { project, isRepeated };
  } catch (error) {
    // What the server says about a refusal is not certain. Trying again with the same ids does no harm
    if (!isNamed) await (ids.isReused || !(error instanceof BoardRuleError) ? calls.release([ids]) : calls.finish([ids]));
    throw error;
  }
}

/** For a single call. What was not carried out now must not look as if it was. */
export const resultOf = ({ result, repeated, note }: Outcome): unknown => (repeated === undefined ? result : { repeated, note, result });

/** Only these say for sure that nothing was saved. */
export const isRefusal = (error: unknown): error is BoardRuleError | ServerError => error instanceof BoardRuleError || (error instanceof ServerError && error.status < 500);
