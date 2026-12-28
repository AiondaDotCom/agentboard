import { createHash } from 'node:crypto';
import type { AgentboardDB } from '../db/database.js';
import type { OperationNote } from '../db/operation-store.js';
import type { PubSub } from '../graphql/pubsub.js';
import type { BatchOp, BatchOperation, BatchOperationResult } from '../types.js';
import { ConflictError, ValidationError } from './errors.js';

/** How long a repetition is recognised. Afterwards the client asks what became of the object. */
export const OPERATION_LIFETIME = 7 * 24 * 60 * 60 * 1000;
/** Clocks are not exact. */
const MAX_AHEAD = 5 * 60 * 1000;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Args = Readonly<Record<string, unknown>>;
/** Reads the current state again for a repeated operation, from where the note says and not the request. No note that the agent has read it. */
type Reread = (read: (op: BatchOp, args: Record<string, unknown>) => unknown, args: Args, note: OperationNote) => unknown;

const placeOf = ({ projectId, ticketId }: OperationNote): Record<string, unknown> => ({ project_id: projectId, ticket_id: ticketId });
const changedTicket: Reread = (read, _args, note) => read('get_ticket', placeOf(note));
const changedProject: Reread = (read, _args, { projectId }) => read('get_project', { project_id: projectId });
const deleted: Reread = () => ({ deleted: true });

/** Every operation that changes something. The others need no protection from repetition. */
const WRITES: Partial<Record<BatchOp, Reread>> = {
  create_project: changedProject,
  update_project: changedProject,
  delete_project: deleted,
  create_ticket: changedTicket,
  update_ticket: changedTicket,
  move_ticket: changedTicket,
  assign_ticket: changedTicket,
  move_ticket_to_project: changedTicket,
  delete_ticket: deleted,
  add_comment: (read, _args, note) => (read('get_comments', placeOf(note)) as { id: string }[]).find(({ id }) => id === note.objectId),
  save_html_draft: (read, _args, note) => read('get_html_draft', { ...placeOf(note), draft_id: note.objectId, version: note.version }),
  review_html_draft: (read, args, note) => read('get_html_draft', { ...args, ...placeOf(note) }),
  add_draft_screenshot: (read, args, note) => (read('get_html_draft', { ...args, ...placeOf(note) }) as { screenshots: { id: string }[] }).screenshots.find(({ id }) => id === note.objectId),
  save_process_diagram: (read, _args, note) => read('get_process_diagram', { ...placeOf(note), diagram_id: note.objectId, version: note.version }),
  delete_process_diagram: deleted,
};
const CREATES: readonly BatchOp[] = ['create_project', 'create_ticket', 'add_comment'];

/** The order of the fields does not matter. */
const sorted = (value: unknown): unknown => (typeof value !== 'object' || value === null || Array.isArray(value) ? value
  : Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))));
const requestHash = (operationId: string, args: Args): string =>
  createHash('sha256').update(JSON.stringify([operationId, args], (_key, value: unknown) => sorted(value))).digest('hex');

/** Milliseconds, from the first 48 bits. */
const timeOf = (operationId: string): number => parseInt(operationId.replace('-', '').slice(0, 12), 16);

/** Checks the ids of a whole list before anything of it runs. */
export function checkOperationIds(operations: readonly BatchOperation[]): void {
  const seen = new Set<string>();
  operations.forEach(({ op, operationId, objectId, dataSet }, index) => {
    const refuse = (reason: string): never => { throw new ValidationError(`Operation #${String(index)} ("${op}"): ${reason}`); };
    if (dataSet !== undefined && typeof dataSet !== 'string') refuse('"data_set" must be a text');
    // A client that repeats after a lost answer could otherwise create again what was deleted, see `execute`
    if (operationId !== undefined && dataSet === undefined) refuse('"operation_id" needs a "data_set". Update the Agentboard client');
    if (operationId === undefined) {
      if (objectId !== undefined) refuse('"object_id" needs an "operation_id"');
      return;
    }
    if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) refuse('"operation_id" must be a UUID of version 7');
    if (seen.has(operationId)) refuse('"operation_id" is used twice');
    seen.add(operationId);
    if (objectId !== undefined && (typeof objectId !== 'string' || !OBJECT_ID.test(objectId) || !CREATES.includes(op))) refuse('"object_id" must be a UUID of version 4 for a new project, ticket or comment');
  });
}

/**
 * Executes an operation at most once. The note is saved together with the change:
 * whoever repeats the operation after a lost answer gets the current state instead.
 */
export class OperationService {
  constructor(
    private readonly db: AgentboardDB,
    private readonly pubsub: PubSub,
    private readonly run: (op: BatchOp, args: Record<string, unknown>, actorId: string | null, objectId?: string) => unknown,
    private readonly audit: (agentId: string, action: string, resource: string, ticketId: string | null) => void,
  ) {}

  /** Notes that no repetition can refer to any more. */
  removeExpired(): void {
    this.db.operations.removeBefore(Date.now() - OPERATION_LIFETIME);
  }

  execute({ op, args, operationId, objectId, dataSet }: BatchOperation, actorId: string | null): BatchOperationResult {
    const reread = WRITES[op];
    // Notes about executed operations can be missing now, and what was deleted for good must not come back
    if (reread !== undefined && dataSet !== undefined && dataSet !== this.db.restores.dataSet()) {
      return { op, ok: false, error: 'The server was restored from a backup after this operation began. It was not executed now', code: 'data_set_changed' };
    }
    if (operationId === undefined || actorId === null || reread === undefined) return { op, ok: true, result: this.run(op, args, actorId) };
    const time = timeOf(operationId);
    if (time > Date.now() + MAX_AHEAD) throw new ValidationError('The operation is from the future. Check the clock of this computer');
    if (time < Date.now() - OPERATION_LIFETIME) {
      return { op, ok: false, error: 'This operation is older than seven days and was not executed now', code: 'operation_expired', object: objectId === undefined ? 'unknown' : this.db.operations.stateOf(objectId) };
    }
    this.removeExpired();
    const request = requestHash(operationId, args);
    const note = this.db.operations.find(actorId, operationId);
    if (note !== undefined) {
      if (note.op !== op || note.request !== request || (objectId !== undefined && note.objectId !== objectId)) throw new ConflictError('This operation id was used for something else');
      this.audit(actorId, 'REPEAT', `${op} on ${note.ticketId === null ? `project '${note.projectId}'` : `ticket '${note.ticketId}'`}`, note.ticketId);
      return { op, ok: true, repeated: true, result: this.again(reread, args, note) };
    }
    if (objectId !== undefined && (this.db.operations.stateOf(objectId) !== 'unknown' || this.db.e2e.isIdUsed(objectId) || this.db.restores.isEncrypted(objectId))) throw new ConflictError('This id is already in use');
    // Events go out after the change is saved, and not at all if it fails
    const result = this.pubsub.afterwards(() => this.db.transaction(() => {
      // Before the change, because the ticket can be gone or elsewhere afterwards. A shortened id can mean another one later
      const target = this.db.getTicket(String(args['project_id']), String(args['ticket_id']))?.id ?? null;
      const done = this.run(op, args, actorId, objectId);
      const { id = null, version = null } = done as { id?: string; version?: number };
      this.db.operations.add(actorId, operationId, time, {
        op, objectId: id, version, request,
        projectId: (op === 'create_project' ? id : args[op === 'move_ticket_to_project' ? 'target_project_id' : 'project_id']) as string,
        ticketId: op === 'create_ticket' ? id : target,
      });
      return done;
    }));
    return { op, ok: true, result };
  }

  /** Meanwhile the object can be gone. The operation was executed all the same. */
  private again(reread: Reread, args: Args, note: OperationNote): unknown {
    try {
      return reread((op, wanted) => this.run(op, wanted, null), args, note);
    } catch {
      return { id: note.objectId };
    }
  }
}
