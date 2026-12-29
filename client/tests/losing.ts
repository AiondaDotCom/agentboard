import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Change } from '../../src/e2e/board.js';
import type { Step } from '../../src/e2e/history.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { Project } from '../src/project.js';
import type { Store } from '../src/store.js';
import type { TestServer } from './server.js';

/** What goes missing on the server and in the copies of the clients. */

const databaseOf = (server: TestServer): Database.Database => (server.db as unknown as { db: Database.Database }).db;

/** Blocks with the content of the changes that match. The heads of their entries are in others. */
export function contentOf(project: Project, match: (change: Change) => boolean): string[] {
  const { steps } = project as unknown as { steps: readonly Step[] };
  return steps.flatMap(({ entry, content }) => {
    if (content === 'gone' || !('changes' in content)) return [];
    const places = content.changes.map(({ blocks }) => blocks);
    return project.changesAt(entry.seq).flatMap((change, index) => (match(change) ? places[index] ?? [] : []));
  });
}

/** The signed entries stay everywhere. */
export function loseBlocks(server: TestServer, projectId: string, ids: readonly string[], ...stores: readonly Store[]): void {
  if (ids.length === 0) throw new Error('Nothing to lose');
  const lost = new Set(ids);
  server.db.e2e.removeBlocks(projectId, ids);
  for (const store of stores) store.removeBlocks(projectId, store.entries(projectId), (id) => lost.has(id));
}

/** Which of these blocks a copy still has. */
export function blocksLeft(store: Store, projectId: string, ids: readonly string[], entries = store.entries(projectId)): string[] {
  return entries.flatMap((entry) => store.blocks(projectId, { entry }).flatMap((data, index) => {
    const id = entry.blocks[index]?.id as string;
    return data !== null && ids.includes(id) ? [id] : [];
  }));
}

/** A copy as it is sent. */
export const storedIn = (store: Store, projectId: string): StoredEntry[] => store.entries(projectId).map((entry) => ({ entry, blocks: store.blocks(projectId, { entry }) }));

/** Nobody can check this entry any more, or anything after it. The first one has the first member list. */
export function damageEntry(server: TestServer, projectId: string, seq: number, ...stores: readonly Store[]): void {
  const { changes } = databaseOf(server).prepare(`UPDATE sealed_entries SET entry = json_set(entry, '$.time', json_extract(entry, '$.time') + 1) WHERE project_id = ? AND seq = ?`).run(projectId, seq);
  if (changes !== 1) throw new Error('No such entry');
  server.service.e2e.checkAgain();
  for (const store of stores) store.remove(`projects/${projectId}.chain`);
}

/** The server was never told about this project. */
export function forgetProject(server: TestServer, projectId: string): void {
  const database = databaseOf(server);
  for (const table of ['sealed_blocks', 'sealed_entries', 'sealed_keys', 'sealed_restores']) database.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  database.prepare('DELETE FROM sealed_projects WHERE id = ?').run(projectId);
  server.replace(server.backup());
}

/** Everything a computer knows about its projects. Calling the result puts it back. */
export function snapshot({ directory }: Store): () => void {
  const [projects, saved] = [path.join(directory, 'projects'), fs.mkdtempSync(path.join(directory, 'saved-'))];
  fs.cpSync(projects, saved, { recursive: true });
  return () => {
    fs.rmSync(projects, { recursive: true });
    fs.cpSync(saved, projects, { recursive: true });
  };
}
