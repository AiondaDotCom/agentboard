import type { Entry } from '../../src/e2e/entry.js';
import { BoardRuleError } from '../../src/e2e/board.js';
import { ServerError } from './connection.js';
import type { Tool } from './mcp.js';
import type { Operation } from './plain-operations.js';
import type { Outcome } from './plain.js';
import type { Project } from './project.js';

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

const CREATED: Readonly<Record<string, string>> = {
  create_ticket: 'ticket.create', add_comment: 'comment.create', save_html_draft: 'draft.save', add_draft_screenshot: 'draft.screenshot', save_process_diagram: 'diagram.save',
};
type Tools = Readonly<Record<string, Tool>>;

/** The present state of what `entry` has done for each of these writes, in their order. */
export async function presentStates(project: Project, entry: Entry, operations: readonly Operation[], tools: Tools): Promise<Outcome[]> {
  const created = [...project.changesAt(entry.seq)];
  const outcomes: Outcome[] = [];
  for (const { op, args } of operations) {
    const index = created.findIndex(({ kind }) => kind === CREATED[op]);
    const id = index < 0 ? undefined : created.splice(index, 1)[0]?.objectId;
    // Meanwhile it can be gone. The call was carried out all the same
    const result = await present(project, entry.seq, { op, args }, id, tools).catch(() => ({ id: id ?? args['ticket_id'] ?? project.id }));
    outcomes.push({ op, ok: true, repeated: true, note: REPEATED, result });
  }
  return outcomes;
}

async function present(project: Project, seq: number, { op, args }: Operation, id: string | undefined, tools: Tools): Promise<unknown> {
  const read = (name: string, more: Operation['args'] = {}): Promise<unknown> => (tools[name] as Tool).run({ project_id: project.id, ticket_id: args['ticket_id'], ...more });
  const versionOf = (items: readonly { readonly id: string; readonly versions: readonly { readonly seq: number }[] }[]): number =>
    (items.find((item) => item.id === id)?.versions.findIndex((version) => version.seq === seq) ?? -1) + 1;
  if (op.startsWith('delete_')) return { deleted: true, id: args['diagram_id'] ?? args['ticket_id'] ?? project.id };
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

/** For a single call. What was not carried out now must not look as if it was. */
export const resultOf = ({ result, repeated, note }: Outcome): unknown => (repeated === undefined ? result : { repeated, note, result });

/** Only these say for sure that nothing was saved. */
export const isRefusal = (error: unknown): error is BoardRuleError | ServerError => error instanceof BoardRuleError || (error instanceof ServerError && error.status < 500);
