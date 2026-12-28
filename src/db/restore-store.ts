import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { hashSecret } from '../credentials.js';
import type { EntryContents } from '../e2e/board.js';
import { entryHash, type ChainEntry } from '../e2e/chain.js';
import type { Decided, ProjectDirectory } from '../e2e/directory.js';
import { wrappedKeyHash, type WrappedKey } from '../e2e/envelope.js';
import type { StoredEntry } from './e2e-store.js';

const SET = 'data_set';

/** Data access for restoring a backup. No rules. */
export class RestoreStore {
  constructor(private readonly db: Database.Database) {}

  // ---- Id of the data ----

  /** Random. Changes only when a backup is restored. */
  dataSet(): string {
    this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(SET, randomUUID());
    return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(SET) as { value: string }).value;
  }

  renewDataSet(): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SET, randomUUID());
  }

  /** From the signed project directory. */
  decided(id: string): Decided | undefined { return this.directory()?.decided?.[id]; }

  /** The owner has signed that this id belongs to an encrypted project, also if this server has lost it. */
  isEncrypted(id: string): boolean { return this.directory()?.projects[id] === 'encrypted'; }

  private directory(): ProjectDirectory | undefined {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = 'e2e_project_directory'`).get() as { value: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.value) as { directory: ProjectDirectory }).directory;
  }

  // ---- Projects that wait for the owner ----

  isOpen(projectId: string): boolean {
    return this.db.prepare('SELECT 1 FROM e2e_restores WHERE project_id = ?').get(projectId) !== undefined;
  }

  open(projectId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO e2e_restores (project_id) VALUES (?)').run(projectId);
  }

  /** The owner went back to this entry on purpose, although later ones are known. */
  stopAt(projectId: string, hash: string | null): void {
    this.db.prepare('UPDATE e2e_restores SET stop_at = ? WHERE project_id = ?').run(hash, projectId);
  }

  stop(projectId: string): string | null {
    return (this.db.prepare('SELECT stop_at AS hash FROM e2e_restores WHERE project_id = ?').get(projectId) as { hash: string | null } | undefined)?.hash ?? null;
  }

  close(projectId: string): void {
    this.db.prepare('DELETE FROM e2e_restores WHERE project_id = ?').run(projectId);
  }

  // ---- Agents ----

  /** Ends every access, but no assignment. */
  suspendAgents(): void {
    const active = this.db.prepare('SELECT id FROM agents WHERE deactivated_at IS NULL').all() as { id: string }[];
    const suspend = this.db.prepare("UPDATE agents SET deactivated_at = datetime('now'), api_key_hash = ? WHERE id = ?");
    for (const { id } of active) {
      suspend.run(hashSecret(randomUUID()), id);
      this.db.prepare('INSERT OR IGNORE INTO suspended_agents (agent_id) VALUES (?)').run(id);
    }
    for (const table of ['mcp_sessions', 'agent_devices', 'e2e_pairings', 'e2e_checks']) this.db.prepare(`DELETE FROM ${table}`).run();
  }

  suspended(): { id: string; name: string }[] {
    return this.db.prepare('SELECT id, name FROM agents WHERE id IN (SELECT agent_id FROM suspended_agents) ORDER BY name, id').all() as { id: string; name: string }[];
  }

  /** The agent is back, or the owner has removed it. */
  resume(agentId: string): boolean {
    return this.db.prepare('DELETE FROM suspended_agents WHERE agent_id = ?').run(agentId).changes === 1;
  }

  setChecks(agentId: string, projectIds: readonly string[]): void {
    this.db.prepare('DELETE FROM e2e_checks WHERE agent_id = ?').run(agentId);
    for (const id of new Set(projectIds)) this.db.prepare('INSERT INTO e2e_checks (agent_id, project_id) VALUES (?, ?)').run(agentId, id);
  }

  /** Ends check access of every agent that is not in the list. */
  keepChecks(projectId: string, agentIds: readonly string[]): void {
    this.db.prepare('DELETE FROM e2e_checks WHERE project_id = ? AND agent_id NOT IN (SELECT value FROM json_each(?))').run(projectId, JSON.stringify(agentIds));
  }

  checks(): { agentId: string; projectId: string }[] {
    return this.db.prepare('SELECT agent_id AS agentId, project_id AS projectId FROM e2e_checks').all() as { agentId: string; projectId: string }[];
  }

  // ---- Other histories ----

  /** What is there already keeps its sender and only gets the new contents. */
  addAside(entry: ChainEntry, contents: EntryContents, sender?: { readonly agentId: string; readonly isUnchecked: boolean }): void {
    this.db.prepare('INSERT INTO e2e_aside (project_id, hash, seq, entry, contents, agent_id, unchecked) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET contents = excluded.contents')
      .run(entry.projectId, entryHash(entry), entry.seq, JSON.stringify(entry), JSON.stringify(contents), sender?.agentId ?? null, sender?.isUnchecked === true ? 1 : 0);
  }

  /** Hashes of what this agent has delivered. */
  asideFrom(projectId: string, agentId: string): { hash: string; isUnchecked: boolean }[] {
    const rows = this.db.prepare('SELECT hash, unchecked FROM e2e_aside WHERE project_id = ? AND agent_id = ?').all(projectId, agentId) as { hash: string; unchecked: number }[];
    return rows.map(({ hash, unchecked }) => ({ hash, isUnchecked: unchecked === 1 }));
  }

  aside(projectId: string): Map<string, StoredEntry> {
    const rows = this.db.prepare('SELECT hash, entry, contents FROM e2e_aside WHERE project_id = ? ORDER BY seq, hash').all(projectId) as { hash: string; entry: string; contents: string }[];
    return new Map(rows.map(({ hash, entry, contents }) => [hash, { entry: JSON.parse(entry) as ChainEntry, contents: JSON.parse(contents) as EntryContents }]));
  }

  removeAside(projectId: string, hash: string): void {
    this.db.prepare('DELETE FROM e2e_aside WHERE project_id = ? AND hash = ?').run(projectId, hash);
  }

  addKey(key: WrappedKey): void {
    this.db.prepare('INSERT OR IGNORE INTO e2e_aside_keys (project_id, hash, wrapped) VALUES (?, ?, ?)').run(key.projectId, wrappedKeyHash(key), JSON.stringify(key));
  }

  keys(projectId: string): Map<string, WrappedKey> {
    const rows = this.db.prepare('SELECT hash, wrapped FROM e2e_aside_keys WHERE project_id = ?').all(projectId) as { hash: string; wrapped: string }[];
    return new Map(rows.map(({ hash, wrapped }) => [hash, JSON.parse(wrapped) as WrappedKey]));
  }

  /** All of the project, in the history that counts. */
  currentKeys(projectId: string): WrappedKey[] {
    return (this.db.prepare('SELECT wrapped FROM e2e_wrapped_keys WHERE project_id = ?').all(projectId) as { wrapped: string }[]).map(({ wrapped }) => JSON.parse(wrapped) as WrappedKey);
  }

  removeCurrentKeys(projectId: string): void {
    this.db.prepare('DELETE FROM e2e_wrapped_keys WHERE project_id = ?').run(projectId);
  }

  removeKeys(projectId: string): void {
    this.db.prepare('DELETE FROM e2e_aside_keys WHERE project_id = ?').run(projectId);
  }

  // ---- The history that counts ----

  /** Removes the entries after `seq` with their contents. */
  shorten(projectId: string, seq: number): void {
    this.db.prepare('DELETE FROM e2e_entries WHERE project_id = ? AND seq > ?').run(projectId, seq);
  }

  setContent(projectId: string, seq: number, index: number, content: unknown): void {
    this.db.prepare('UPDATE e2e_contents SET content = ? WHERE project_id = ? AND seq = ? AND change_index = ?').run(JSON.stringify(content), projectId, seq, index);
  }

  addFile(projectId: string, hash: string, ticketId: string, envelope: unknown): void {
    this.db.prepare('INSERT OR IGNORE INTO e2e_files (project_id, hash, ticket_id, envelope) VALUES (?, ?, ?, ?)').run(projectId, hash, ticketId, JSON.stringify(envelope));
  }
}
