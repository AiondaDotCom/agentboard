import type Database from 'better-sqlite3';
import type { ChainEntry } from '../e2e/chain.js';
import { ticketIdOf, type ChangeContent, type EntryContents } from '../e2e/board.js';
import type { SignedFile } from '../e2e/attachments.js';
import type { Envelope, WrappedKey } from '../e2e/envelope.js';

export interface StoredEntry { readonly entry: ChainEntry; readonly contents: EntryContents }

export interface PairingRow {
  readonly id: string;
  readonly agentId: string;
  readonly expiresAt: number;
  readonly request: string | null;
  readonly ownerNonce: string | null;
  readonly agentNonce: string | null;
  readonly approval: string | null;
  readonly rejected: number;
  readonly claimedAt: number;
}

const PAIRING_COLUMNS = { request: 'request', ownerNonce: 'owner_nonce', agentNonce: 'agent_nonce', approval: 'approval' } as const;

/** Characters of one answer. A single entry can be larger, and then travels in parts, see `src/e2e/parts.ts`. */
const PAGE_SIZE = 4 * 1024 * 1024;

/** Data access for end-to-end encrypted projects. No rules, no cryptography. */
export class E2eStore {
  constructor(private readonly db: Database.Database) {}

  isIdUsed(id: string): boolean {
    return ['projects', 'e2e_projects', 'purged_objects'].some((table) => this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined);
  }

  /** A readable project with this id was deleted for good. */
  isPurged(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM purged_objects WHERE id = ?').get(id) !== undefined;
  }

  createProject(id: string): void {
    this.db.prepare('INSERT INTO e2e_projects (id) VALUES (?)').run(id);
  }

  projectIds(): string[] {
    return (this.db.prepare('SELECT id FROM e2e_projects ORDER BY created_at, id').all() as { id: string }[]).map((row) => row.id);
  }

  addEntry(entry: ChainEntry, contents: EntryContents): void {
    this.db.prepare('INSERT INTO e2e_entries (project_id, seq, operation_id, entry) VALUES (?, ?, ?, ?)')
      .run(entry.projectId, entry.seq, entry.operationId, JSON.stringify(entry));
    const insert = this.db.prepare('INSERT INTO e2e_contents (project_id, seq, change_index, ticket_id, content) VALUES (?, ?, ?, ?, ?)');
    entry.changes.forEach((change, index) => {
      insert.run(entry.projectId, entry.seq, index, ticketIdOf(change), JSON.stringify(contents[index]));
    });
  }

  entryOf(projectId: string, operationId: string): ChainEntry | undefined {
    const row = this.db.prepare('SELECT entry FROM e2e_entries WHERE project_id = ? AND operation_id = ?').get(projectId, operationId) as { entry: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.entry) as ChainEntry;
  }

  /** The next entries, fewer than `limit` if they are large. */
  entries(projectId: string, after: number, limit: number): StoredEntry[] {
    const rows = this.db.prepare('SELECT seq, entry FROM e2e_entries WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?')
      .all(projectId, after, limit) as { seq: number; entry: string }[];
    const contents = this.db.prepare('SELECT content FROM e2e_contents WHERE project_id = ? AND seq = ? ORDER BY change_index');
    const page: StoredEntry[] = [];
    let size = 0;
    for (const row of rows) {
      const stored = contents.all(projectId, row.seq) as { content: string | null }[];
      size += row.entry.length + stored.reduce((sum, { content }) => sum + (content?.length ?? 0), 0);
      // At least one, or a reader would never get past a large entry
      if (page.length > 0 && size > PAGE_SIZE) break;
      page.push({ entry: JSON.parse(row.entry) as ChainEntry, contents: stored.map(({ content }) => (content === null ? null : JSON.parse(content) as ChangeContent)) });
    }
    return page;
  }

  /** Encrypted projects that took over this readable one, rejected ones included. */
  takeoversOf(sourceId: string): string[] {
    return (this.db.prepare(`SELECT p.id FROM e2e_projects p JOIN e2e_entries e ON e.project_id = p.id AND e.seq = 1
      WHERE EXISTS (SELECT 1 FROM json_each(e.entry, '$.changes') c WHERE json_extract(c.value, '$.kind') = 'takeover.start' AND json_extract(c.value, '$.parentId') = ?)`)
      .all(sourceId) as { id: string }[]).map((row) => row.id);
  }

  addFile(projectId: string, { hash, ticketId, envelope }: SignedFile): void {
    this.db.prepare('INSERT INTO e2e_files (project_id, hash, ticket_id, envelope) VALUES (?, ?, ?, ?)').run(projectId, hash, ticketId, JSON.stringify(envelope));
  }

  file(projectId: string, hash: string): Envelope | undefined {
    const row = this.db.prepare('SELECT envelope FROM e2e_files WHERE project_id = ? AND hash = ?').get(projectId, hash) as { envelope: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.envelope) as Envelope;
  }

  /** Without a ticket: everything of the project except its member lists. */
  removeContents(projectId: string, ticketId: string | null): void {
    this.db.prepare('DELETE FROM e2e_files WHERE project_id = ? AND ticket_id = COALESCE(?, ticket_id)').run(projectId, ticketId);
    if (ticketId !== null) {
      this.db.prepare('UPDATE e2e_contents SET content = NULL WHERE project_id = ? AND ticket_id = ?').run(projectId, ticketId);
      return;
    }
    this.db.prepare(`UPDATE e2e_contents SET content = NULL WHERE project_id = ? AND 'members.update' <> (
      SELECT json_extract(entry, '$.changes[' || change_index || '].kind') FROM e2e_entries
      WHERE e2e_entries.project_id = e2e_contents.project_id AND e2e_entries.seq = e2e_contents.seq)`).run(projectId);
    this.db.prepare('DELETE FROM e2e_wrapped_keys WHERE project_id = ?').run(projectId);
  }

  addWrappedKey(key: WrappedKey): void {
    this.db.prepare('INSERT OR REPLACE INTO e2e_wrapped_keys (project_id, epoch, recipient, wrapped) VALUES (?, ?, ?, ?)')
      .run(key.projectId, key.epoch, key.recipient, JSON.stringify(key));
  }

  wrappedKeys(projectId: string, recipient: string): WrappedKey[] {
    return (this.db.prepare('SELECT wrapped FROM e2e_wrapped_keys WHERE project_id = ? AND recipient = ? ORDER BY epoch').all(projectId, recipient) as { wrapped: string }[])
      .map((row) => JSON.parse(row.wrapped) as WrappedKey);
  }

  createPairing(id: string, agentId: string, expiresAt: number): void {
    this.db.prepare('DELETE FROM e2e_pairings WHERE agent_id = ? OR expires_at < ?').run(agentId, Date.now() - 86_400_000);
    this.db.prepare('INSERT INTO e2e_pairings (id, agent_id, expires_at) VALUES (?, ?, ?)').run(id, agentId, expiresAt);
  }

  getPairing(id: string): PairingRow | undefined {
    return this.db.prepare(`SELECT id, agent_id AS agentId, expires_at AS expiresAt, request, owner_nonce AS ownerNonce,
      agent_nonce AS agentNonce, approval, rejected, claimed_at AS claimedAt FROM e2e_pairings WHERE id = ?`).get(id) as PairingRow | undefined;
  }

  /** Stores a value once. Returns the stored one, which may be an earlier one. */
  openPairings(): string[] {
    return this.db.prepare('SELECT id FROM e2e_pairings WHERE expires_at >= ? AND rejected = 0').pluck().all(Date.now()) as string[];
  }

  setPairingValue(id: string, field: keyof typeof PAIRING_COLUMNS, value: string): string {
    const column = PAIRING_COLUMNS[field];
    this.db.prepare(`UPDATE e2e_pairings SET ${column} = COALESCE(${column}, ?) WHERE id = ?`).run(value, id);
    return (this.getPairing(id) as PairingRow)[field] as string;
  }

  setClaimed(id: string, time: number): void {
    this.db.prepare('UPDATE e2e_pairings SET claimed_at = ? WHERE id = ?').run(time, id);
  }

  /** Codes of a removed agent must not bring it back. */
  removePairings(agentId: string): void {
    this.db.prepare('DELETE FROM e2e_pairings WHERE agent_id = ?').run(agentId);
  }

  rejectPairing(id: string): void {
    this.db.prepare('UPDATE e2e_pairings SET rejected = 1 WHERE id = ?').run(id);
  }
}
