import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { hashSecret } from '../credentials.js';
import type { Decided, ProjectDirectory } from '../e2e/directory.js';
import { entryHash, type Entry } from '../e2e/entry.js';
import { wrappedKeyHash, type WrappedKey } from '../e2e/wrapped-key.js';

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
    return this.db.prepare('SELECT 1 FROM sealed_restores WHERE project_id = ?').get(projectId) !== undefined;
  }

  open(projectId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO sealed_restores (project_id) VALUES (?)').run(projectId);
  }

  /** The owner went back to this entry on purpose, although later ones are known. */
  stopAt(projectId: string, hash: string | null): void {
    this.db.prepare('UPDATE sealed_restores SET stop_at = ? WHERE project_id = ?').run(hash, projectId);
  }

  stop(projectId: string): string | null {
    return (this.db.prepare('SELECT stop_at AS hash FROM sealed_restores WHERE project_id = ?').get(projectId) as { hash: string | null } | undefined)?.hash ?? null;
  }

  close(projectId: string): void {
    this.db.prepare('DELETE FROM sealed_restores WHERE project_id = ?').run(projectId);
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

  /** What is there already keeps its sender and only gets blocks that were missing. */
  addAside(entry: Entry, blocks: readonly (Buffer | null)[], sender?: { readonly agentId: string; readonly isUnchecked: boolean }): void {
    const { projectId, seq, author } = entry;
    this.db.prepare('INSERT OR IGNORE INTO sealed_aside (project_id, hash, seq, entry, agent_id, unchecked) VALUES (?, ?, ?, ?, ?, ?)')
      .run(projectId, entryHash(entry), seq, JSON.stringify(entry), sender?.agentId ?? null, sender?.isUnchecked === true ? 1 : 0);
    const insert = this.db.prepare(`INSERT INTO sealed_blocks (project_id, id, hash, author, data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET data = COALESCE(data, excluded.data)`);
    entry.blocks.forEach(({ id, hash }, index) => { insert.run(projectId, id, hash, author, blocks[index] ?? null); });
  }

  /** Hashes of what this agent has delivered. */
  asideFrom(projectId: string, agentId: string): { hash: string; isUnchecked: boolean }[] {
    const rows = this.db.prepare('SELECT hash, unchecked FROM sealed_aside WHERE project_id = ? AND agent_id = ?').all(projectId, agentId) as { hash: string; unchecked: number }[];
    return rows.map(({ hash, unchecked }) => ({ hash, isUnchecked: unchecked === 1 }));
  }

  /** By hash, in the order of their numbers. */
  aside(projectId: string): Map<string, Entry> {
    const rows = this.db.prepare('SELECT hash, entry FROM sealed_aside WHERE project_id = ? ORDER BY seq, hash').all(projectId) as { hash: string; entry: string }[];
    return new Map(rows.map(({ hash, entry }) => [hash, JSON.parse(entry) as Entry]));
  }

  countAside(projectId: string): number {
    return this.db.prepare('SELECT COUNT(*) FROM sealed_aside WHERE project_id = ?').pluck().get(projectId) as number;
  }

  /** The entry is part of the history now. Its blocks stay. */
  removeAside(projectId: string, hash: string): void {
    this.db.prepare('DELETE FROM sealed_aside WHERE project_id = ? AND hash = ?').run(projectId, hash);
  }

  addKey(key: WrappedKey): void {
    this.db.prepare('INSERT OR IGNORE INTO sealed_aside_keys (project_id, hash, wrapped) VALUES (?, ?, ?)').run(key.projectId, wrappedKeyHash(key), JSON.stringify(key));
  }

  keys(projectId: string): Map<string, WrappedKey> {
    const rows = this.db.prepare('SELECT hash, wrapped FROM sealed_aside_keys WHERE project_id = ?').all(projectId) as { hash: string; wrapped: string }[];
    return new Map(rows.map(({ hash, wrapped }) => [hash, JSON.parse(wrapped) as WrappedKey]));
  }

  removeKeys(projectId: string): number {
    return this.db.prepare('DELETE FROM sealed_aside_keys WHERE project_id = ?').run(projectId).changes;
  }
}
