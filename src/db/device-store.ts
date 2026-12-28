import type Database from 'better-sqlite3';

export interface DeviceRow {
  readonly agentId: string;
  /** Public keys as JSON. */
  readonly keys: string;
  /** Null until the agent has collected its first access value. */
  readonly currentHash: string | null;
  readonly previousHash: string | null;
  readonly version: number;
  /** Connection of the last sign-in, and whether it has sent anything since. */
  readonly sessionId: string | null;
  readonly used: number;
  readonly blockedAt: string | null;
}

/** Data access for agents that sign in with a key pair. No rules, no cryptography. */
export class DeviceStore {
  constructor(private readonly db: Database.Database) {}

  get(agentId: string): DeviceRow | undefined {
    return this.db.prepare(`SELECT agent_id AS agentId, keys, current_hash AS currentHash, previous_hash AS previousHash, version,
      session_id AS sessionId, used, blocked_at AS blockedAt FROM agent_devices WHERE agent_id = ?`).get(agentId) as DeviceRow | undefined;
  }

  /** Replaces an earlier key pair and everything that belonged to it. */
  approve(agentId: string, keys: string): void {
    this.db.prepare('INSERT OR REPLACE INTO agent_devices (agent_id, keys) VALUES (?, ?)').run(agentId, keys);
  }

  start(agentId: string, accessHash: string): void {
    this.db.prepare('UPDATE agent_devices SET current_hash = ?, previous_hash = NULL, version = 1, session_id = NULL, used = 0 WHERE agent_id = ?').run(accessHash, agentId);
  }

  /** Only if `current` still is the current value. */
  advance(agentId: string, current: string, next: string, sessionId: string): boolean {
    return this.db.prepare(`UPDATE agent_devices SET previous_hash = current_hash, current_hash = ?, version = version + 1, session_id = ?, used = 0
      WHERE agent_id = ? AND current_hash = ? AND blocked_at IS NULL`).run(next, sessionId, agentId, current).changes === 1;
  }

  setSession(agentId: string, sessionId: string): void {
    this.db.prepare('UPDATE agent_devices SET session_id = ? WHERE agent_id = ?').run(sessionId, agentId);
  }

  markUsed(agentId: string, sessionId: string): void {
    this.db.prepare('UPDATE agent_devices SET used = 1 WHERE agent_id = ? AND session_id = ?').run(agentId, sessionId);
  }

  block(agentId: string): void {
    this.db.prepare("UPDATE agent_devices SET blocked_at = datetime('now') WHERE agent_id = ?").run(agentId);
  }

  remove(agentId: string): void {
    this.db.prepare('DELETE FROM agent_devices WHERE agent_id = ?').run(agentId);
  }
}
