import type Database from 'better-sqlite3';
import { FORMAT } from '../e2e/block.js';
import type { BlockRef, Entry, ProjectCard } from '../e2e/entry.js';
import type { WrappedKey } from '../e2e/wrapped-key.js';
import type { StoredEntry } from '../e2e/wire.js';

export interface StoredProject { readonly id: string; readonly format: number; readonly card: ProjectCard }
export interface BlockPlace { readonly id: string; readonly seq: number; readonly index: number }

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

/**
 * Bytes of one answer. With keys and headers it still fits into a message of 4 MiB, see
 * `src/e2e/transport.ts`. A single entry can be larger, and then travels in parts.
 */
export const PAGE_SIZE = (4 * 1024 - 256) * 1024;

/** Data access for end-to-end encrypted projects. No rules, no cryptography. */
export class E2eStore {
  constructor(private readonly db: Database.Database) {}

  /** Also by a project of another format. */
  isIdUsed(id: string): boolean {
    return ['projects', 'sealed_projects', 'purged_objects'].some((table) => this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined) || this.unreadableIds().includes(id);
  }

  /** A readable project with this id was deleted for good. */
  isPurged(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM purged_objects WHERE id = ?').get(id) !== undefined;
  }

  // ---- Projects ----

  /** Encrypted projects of format 1, left by an earlier version. */
  unreadableIds(): string[] {
    if (this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'e2e_projects'`).get() === undefined) return [];
    return this.db.prepare('SELECT id FROM e2e_projects ORDER BY created_at, id').pluck().all() as string[];
  }

  createProject(id: string, card: ProjectCard): void {
    this.db.prepare('INSERT INTO sealed_projects (id, format, card) VALUES (?, ?, ?)').run(id, card.format, JSON.stringify(card));
  }

  setCard(id: string, card: ProjectCard): void {
    this.db.prepare('UPDATE sealed_projects SET card = ? WHERE id = ?').run(JSON.stringify(card), id);
  }

  /** Those this version can read. */
  projectIds(): string[] {
    return this.projects().filter(({ format }) => format === FORMAT).map(({ id }) => id);
  }

  projects(): StoredProject[] {
    return (this.db.prepare('SELECT id, format, card FROM sealed_projects ORDER BY created_at, id').all() as { id: string; format: number; card: string }[])
      .map(({ id, format, card }) => ({ id, format, card: JSON.parse(card) as ProjectCard }));
  }

  /** Encrypted projects that took over this readable one, rejected ones included. */
  takeoversOf(sourceId: string): string[] {
    return this.db.prepare(`SELECT p.id FROM sealed_projects p JOIN sealed_entries e ON e.project_id = p.id AND e.seq = 1
      WHERE p.format = ? AND json_extract(e.entry, '$.admin.takeover.step') = 'start' AND json_extract(e.entry, '$.admin.takeover.source') = ?`)
      .pluck().all(FORMAT, sourceId) as string[];
  }

  // ---- Entries of the history that counts ----

  /** Blocks that are known already, from another history, only get their place. */
  addEntry(entry: Entry, blocks: readonly (Buffer | null)[]): void {
    const { projectId, seq, operationId } = entry;
    this.db.prepare('INSERT INTO sealed_entries (project_id, seq, operation_id, entry) VALUES (?, ?, ?, ?)').run(projectId, seq, operationId, JSON.stringify(entry));
    this.placeBlocks(entry, blocks);
  }

  private placeBlocks({ projectId, seq, author, blocks: refs }: Entry, blocks: readonly (Buffer | null)[]): void {
    const insert = this.db.prepare(`INSERT INTO sealed_blocks (project_id, id, hash, author, seq, position, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET author = excluded.author, seq = excluded.seq, position = excluded.position, data = COALESCE(data, excluded.data)`);
    refs.forEach(({ id, hash }, index) => { insert.run(projectId, id, hash, author, seq, index, blocks[index] ?? null); });
  }

  /** The signed entries say which blocks there are and what they contain, not the rows of a backup. */
  renewPlaces(projectId: string, others: Iterable<Entry>): void {
    this.db.prepare('DELETE FROM sealed_blocks WHERE project_id = ? AND data IS NULL').run(projectId);
    this.db.prepare('UPDATE sealed_blocks SET seq = NULL, position = NULL WHERE project_id = ?').run(projectId);
    const add = this.db.prepare('INSERT OR IGNORE INTO sealed_blocks (project_id, id, hash, author) VALUES (?, ?, ?, ?)');
    for (const { author, blocks } of others) for (const { id, hash } of blocks) add.run(projectId, id, hash, author);
    for (const entry of this.chain(projectId)) this.placeBlocks(entry, []);
  }

  /** Removes the entries after `seq`. Their blocks stay for the other history. */
  shorten(projectId: string, seq: number): void {
    this.db.prepare('DELETE FROM sealed_entries WHERE project_id = ? AND seq > ?').run(projectId, seq);
    this.db.prepare('UPDATE sealed_blocks SET seq = NULL, position = NULL WHERE project_id = ? AND seq > ?').run(projectId, seq);
  }

  entryOf(projectId: string, operationId: string): Entry | undefined {
    const row = this.db.prepare('SELECT entry FROM sealed_entries WHERE project_id = ? AND operation_id = ?').pluck().get(projectId, operationId) as string | undefined;
    return row === undefined ? undefined : JSON.parse(row) as Entry;
  }

  /** The signed part only. */
  *chain(projectId: string, after = 0): Generator<Entry> {
    const next = this.db.prepare('SELECT seq, entry FROM sealed_entries WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT 200');
    let last = after;
    for (;;) {
      const rows = next.all(projectId, last) as { seq: number; entry: string }[];
      if (rows.length === 0) return;
      for (const { seq, entry } of rows) {
        last = seq;
        yield JSON.parse(entry) as Entry;
      }
    }
  }

  entryAt(projectId: string, seq: number): Entry | undefined {
    const row = this.db.prepare('SELECT entry FROM sealed_entries WHERE project_id = ? AND seq = ?').pluck().get(projectId, seq) as string | undefined;
    return row === undefined ? undefined : JSON.parse(row) as Entry;
  }

  /** The next entries without their blocks. */
  signedPage(projectId: string, after: number): Entry[] {
    const page: Entry[] = [];
    let size = 0;
    for (const entry of this.chain(projectId, after)) {
      size += JSON.stringify(entry).length;
      if (page.length > 0 && size > PAGE_SIZE) break;
      page.push(entry);
    }
    return page;
  }

  /** The next entries, as many as fit into one answer. */
  entries(projectId: string, after: number): StoredEntry[] {
    return this.page(projectId, this.chain(projectId, after));
  }

  /** The first of these with their blocks. At least one, or a reader would never get past a large entry. */
  page(projectId: string, entries: Iterable<Entry>): StoredEntry[] {
    const page: StoredEntry[] = [];
    let size = 0;
    for (const entry of entries) {
      const blocks = this.blocksOf(projectId, entry.blocks);
      size += JSON.stringify(entry).length + blocks.reduce((sum, block) => sum + (block?.length ?? 0), 0);
      if (page.length > 0 && size > PAGE_SIZE) break;
      page.push({ entry, blocks });
    }
    return page;
  }

  // ---- Blocks ----

  /** Null for those that are missing or removed. */
  blocksOf(projectId: string, refs: readonly BlockRef[]): (Buffer | null)[] {
    const find = this.db.prepare('SELECT data FROM sealed_blocks WHERE project_id = ? AND id = ? AND hash = ?').pluck();
    return refs.map(({ id, hash }) => (find.get(projectId, id, hash) as Buffer | null | undefined) ?? null);
  }

  /** In the history that counts. The earliest one if it is there twice. */
  placeOf(projectId: string, id: string): BlockPlace | undefined {
    return this.db.prepare('SELECT id, seq, position AS "index" FROM sealed_blocks WHERE project_id = ? AND id = ? AND seq IS NOT NULL ORDER BY seq LIMIT 1').get(projectId, id) as BlockPlace | undefined;
  }

  /** Also in another history, and also if it was removed. */
  isBlockKnown(projectId: string, id: string): boolean {
    return ['sealed_blocks', 'sealed_removed'].some((table) => this.db.prepare(`SELECT 1 FROM ${table} WHERE project_id = ? AND id = ?`).get(projectId, id) !== undefined);
  }

  /** Blocks without data in the history that counts, in their order. */
  emptyBlocks(projectId: string): BlockPlace[] {
    return this.db.prepare('SELECT id, seq, position AS "index" FROM sealed_blocks WHERE project_id = ? AND data IS NULL AND seq IS NOT NULL ORDER BY seq, position').all(projectId) as BlockPlace[];
  }

  /** The next ids after this one, the same in all histories. Without those that were removed for good. */
  emptyBlockIds(projectId: string, after: string, limit: number, owner: string): string[] {
    return this.db.prepare(`SELECT DISTINCT id FROM sealed_blocks WHERE project_id = ? AND data IS NULL AND id > ?
      AND NOT EXISTS (SELECT 1 FROM sealed_removed gone WHERE gone.project_id = sealed_blocks.project_id AND gone.id IN (sealed_blocks.id, '*') AND gone.owner = ?) ORDER BY id LIMIT ?`)
      .pluck().all(projectId, after, owner, limit) as string[];
  }

  /** Every block that is there, for checking them. */
  *allBlocks(): Generator<{ row: number; hash: string; data: Buffer }> {
    const next = this.db.prepare('SELECT rowid AS "row", hash, data FROM sealed_blocks WHERE rowid > ? AND data IS NOT NULL ORDER BY rowid LIMIT 200');
    let rows: { row: number; hash: string; data: Buffer }[] = [];
    do {
      rows = next.all(rows.at(-1)?.row ?? 0) as typeof rows;
      yield* rows;
    } while (rows.length > 0);
  }

  /** What is there is not what was signed. */
  dropBlock(row: number): void {
    this.db.prepare('UPDATE sealed_blocks SET data = NULL WHERE rowid = ?').run(row);
  }

  /** Blocks this author has stored in the history that counts. */
  countBlocks(projectId: string, author: string): number {
    return this.db.prepare('SELECT COUNT(*) FROM sealed_blocks WHERE project_id = ? AND author = ? AND data IS NOT NULL AND seq IS NOT NULL').pluck().get(projectId, author) as number;
  }

  /** A block that was missing or damaged is there again. */
  fillBlock(projectId: string, { id, hash }: BlockRef, data: Buffer): void {
    this.db.prepare('UPDATE sealed_blocks SET data = ? WHERE project_id = ? AND id = ? AND hash = ? AND data IS NOT ?').run(data, projectId, id, hash, data);
  }

  /** Ids of all blocks this owner key has removed for good, or `*` for everything. */
  removedIds(projectId: string, owner: string): Set<string> {
    return new Set(this.db.prepare('SELECT id FROM sealed_removed WHERE project_id = ? AND owner = ?').pluck().all(projectId, owner) as string[]);
  }

  addRemoved(projectId: string, ids: Iterable<string>, owner: string): void {
    const add = this.db.prepare('INSERT OR REPLACE INTO sealed_removed (project_id, id, owner) VALUES (?, ?, ?)');
    for (const id of ids) add.run(projectId, id, owner);
  }

  /** In every history. Returns how many were still there. */
  removeBlocks(projectId: string, ids: Iterable<string>): number {
    const remove = this.db.prepare('UPDATE sealed_blocks SET data = NULL WHERE project_id = ? AND id = ? AND data IS NOT NULL');
    let removed = 0;
    for (const id of ids) removed += remove.run(projectId, id).changes;
    return removed;
  }

  removeAllBlocks(projectId: string): number {
    return this.db.prepare('UPDATE sealed_blocks SET data = NULL WHERE project_id = ? AND data IS NOT NULL').run(projectId).changes;
  }

  // ---- Project keys, wrapped ----

  addWrappedKey(key: WrappedKey): void {
    this.db.prepare('INSERT OR REPLACE INTO sealed_keys (project_id, epoch, recipient, wrapped) VALUES (?, ?, ?, ?)')
      .run(key.projectId, key.epoch, key.recipient, JSON.stringify(key));
  }

  /** Without a recipient, those of everybody. */
  wrappedKeys(projectId: string, recipient?: string): WrappedKey[] {
    return (this.db.prepare('SELECT wrapped FROM sealed_keys WHERE project_id = ? AND recipient = COALESCE(?, recipient) ORDER BY epoch, recipient').pluck().all(projectId, recipient ?? null) as string[])
      .map((wrapped) => JSON.parse(wrapped) as WrappedKey);
  }

  removeWrappedKeys(projectId: string): number {
    return this.db.prepare('DELETE FROM sealed_keys WHERE project_id = ?').run(projectId).changes;
  }

  // ---- Pairing ----

  createPairing(id: string, agentId: string, expiresAt: number): void {
    this.db.prepare('DELETE FROM e2e_pairings WHERE agent_id = ? OR expires_at < ?').run(agentId, Date.now() - 86_400_000);
    this.db.prepare('INSERT INTO e2e_pairings (id, agent_id, expires_at) VALUES (?, ?, ?)').run(id, agentId, expiresAt);
  }

  getPairing(id: string): PairingRow | undefined {
    return this.db.prepare(`SELECT id, agent_id AS agentId, expires_at AS expiresAt, request, owner_nonce AS ownerNonce,
      agent_nonce AS agentNonce, approval, rejected, claimed_at AS claimedAt FROM e2e_pairings WHERE id = ?`).get(id) as PairingRow | undefined;
  }

  openPairings(): string[] {
    return this.db.prepare('SELECT id FROM e2e_pairings WHERE expires_at >= ? AND rejected = 0').pluck().all(Date.now()) as string[];
  }

  /** Stores a value once. Returns the stored one, which may be an earlier one. */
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
