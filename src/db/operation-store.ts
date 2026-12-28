import type Database from 'better-sqlite3';
import type { ObjectState } from '../types.js';

/** What is kept of an operation: never any content. */
export interface OperationNote {
  readonly op: string;
  readonly objectId: string | null;
  /** Of a draft or process diagram. */
  readonly version: number | null;
  /** Where the change was made. A ticket that was moved is where it was moved to. */
  readonly projectId: string;
  readonly ticketId: string | null;
  /** Hash of the whole request, to recognise a different one. */
  readonly request: string;
}

/** Data access for the notes about executed operations. No rules. */
export class OperationStore {
  constructor(private readonly db: Database.Database) {}

  find(agentId: string, id: string): OperationNote | undefined {
    return this.db.prepare('SELECT op, object_id AS objectId, version, project_id AS projectId, ticket_id AS ticketId, request FROM operations WHERE agent_id = ? AND id = ?').get(agentId, id) as OperationNote | undefined;
  }

  add(agentId: string, id: string, time: number, { op, objectId, version, projectId, ticketId, request }: OperationNote): void {
    this.db.prepare('INSERT INTO operations (agent_id, id, time, op, object_id, version, project_id, ticket_id, request) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(agentId, id, time, op, objectId, version, projectId, ticketId, request);
  }

  removeBefore(time: number): void {
    this.db.prepare('DELETE FROM operations WHERE time < ?').run(time);
  }

  /** What became of a project, ticket or comment. A hidden parent hides it as well. */
  stateOf(id: string): ObjectState {
    const found = this.db.prepare(`
      SELECT deleted_at IS NOT NULL AS hidden FROM projects WHERE id = @id
      UNION ALL SELECT t.deleted_at IS NOT NULL OR p.deleted_at IS NOT NULL FROM tickets t JOIN projects p ON p.id = t.project_id WHERE t.id = @id
      UNION ALL SELECT t.deleted_at IS NOT NULL OR p.deleted_at IS NOT NULL FROM comments c JOIN tickets t ON t.id = c.ticket_id JOIN projects p ON p.id = t.project_id WHERE c.id = @id
    `).get({ id }) as { hidden: number } | undefined;
    if (found !== undefined) return found.hidden === 1 ? 'deleted' : 'live';
    return this.db.prepare('SELECT 1 FROM purged_objects WHERE id = ?').get(id) === undefined ? 'unknown' : 'purged';
  }
}
