import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { anyBody } from '../../../src/api/middleware/json-bodies.js';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { generateKeyPair } from '../../../src/e2e/keys.js';
import { typeDefs } from '../../../src/graphql/schema.js';
import { pubsub } from '../../../src/graphql/pubsub.js';
import { BoardService } from '../../../src/services/board.service.js';
import { callServer, idsOf, SealedForge, type Submission } from './sealed-forge.js';

/**
 * Everything the server keeps, logs and sends about encrypted projects. Whoever adds
 * something here shows it to everybody who breaks into the server, so it needs a
 * reason, and a line in docs/e2e-encryption.md.
 */
const TABLES: Record<string, readonly string[]> = {
  sealed_projects: ['id', 'format', 'card', 'created_at'],
  sealed_entries: ['project_id', 'seq', 'operation_id', 'entry'],
  sealed_blocks: ['project_id', 'id', 'hash', 'author', 'seq', 'position', 'data'],
  sealed_keys: ['project_id', 'epoch', 'recipient', 'wrapped'],
  sealed_removed: ['project_id', 'id', 'owner'],
  sealed_restores: ['project_id', 'stop_at', 'closing', 'closed'],
  sealed_aside: ['project_id', 'hash', 'seq', 'prev', 'blocks', 'entry', 'agent_id', 'unchecked'],
  sealed_aside_keys: ['project_id', 'hash', 'wrapped'],
};
const ENTRY = ['admin', 'author', 'blocks', 'epoch', 'format', 'operationId', 'prev', 'projectId', 'seq', 'sig', 'time'];
const ADMIN_KEY = 'a'.repeat(40);

let dir: string;
let db: AgentboardDB;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-visible-'));
  db = new AgentboardDB(path.join(dir, 'board.db'));
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const keysOf = (value: object | undefined): string[] => Object.keys(value ?? {}).sort();

it('stores nothing but what is listed here', () => {
  const raw = new Database(path.join(dir, 'board.db'), { readonly: true });
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  expect(Object.fromEntries(tables.filter((name) => name.startsWith('sealed_')).map((name) => [name, raw.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(name)]))).toEqual(TABLES);
  // Only pairing and check access. Those of the first version are not made any more
  expect(tables.filter((name) => name.startsWith('e2e_')).sort()).toEqual(['e2e_checks', 'e2e_pairings']);
  raw.close();
});

it('answers, sends and logs nothing else either', async () => {
  const service = new BoardService(db);
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  const app = express();
  app.use(anyBody({ limit: 72 * 1024 * 1024 }));
  app.use('/api/e2e', createE2eRoutes(service));
  const [owner, keys, agent] = [generateKeyPair(), generateKeyPair(), service.createAgent('Hermes')];
  service.e2e.setOwner(owner.publicKeys);
  const forge = new SealedForge(owner);
  const [person, member] = [{ 'X-Admin-Key': ADMIN_KEY }, { 'X-Api-Key': agent.apiKey }];
  const publish = vi.spyOn(pubsub, 'publish');
  const post = async (submission: Submission, headers: object, route = `/projects/${forge.projectId}/entries`): Promise<void> => {
    const { status, body } = await callServer(app, 'post', route, headers, submission);
    expect([status, keysOf(body as object)]).toEqual([200, ['hash', 'seq']]);
    forge.accept(submission);
  };
  await post(forge.creation([{ agentId: agent.id, name: 'Hermes', keys: keys.publicKeys }]), person, '/projects');
  const written = forge.sign(keys);
  await post(written, member);
  await post(forge.removal(idsOf(written).slice(1)), person);
  await post(forge.sign(keys, { admin: { project: { step: 'delete' } } }), member);

  const read = (await callServer(app, 'get', `/projects/${forge.projectId}/entries`, member)).body as { entries: { entry: object }[] };
  expect(keysOf(read)).toEqual(['entries', 'head', 'keys']);
  for (const stored of read.entries) {
    expect(keysOf(stored)).toEqual(['blocks', 'entry']);
    expect(ENTRY).toEqual(expect.arrayContaining(keysOf(stored.entry)));
  }
  const [listed] = (await callServer(app, 'get', '/projects', member)).body as object[];
  expect(keysOf(listed)).toEqual(['card', 'deleted', 'format', 'head', 'id', 'purged']);

  // Not even which block an entry is about
  expect(publish.mock.calls.filter(([name]) => name.includes('ENCRYPTED')).map(([, payload]) => keysOf(payload as object))).toEqual(Array.from({ length: 4 }, () => ['head', 'projectId', 'stored']));
  const fields = typeDefs.definitions.flatMap((each) => (each.kind === 'ObjectTypeDefinition' && each.name.value === 'EncryptedEntry' ? each.fields ?? [] : []));
  expect(fields.map(({ name }) => name.value).sort()).toEqual(['hash', 'projectId', 'seq', 'stored']);
  const logged = service.getAllAuditEntries(100).filter(({ method }) => method === 'ENCRYPTED').map(({ requestBody, path: route }) => [route, requestBody]);
  expect(logged.reverse().map(([, text]) => text).sort()).toEqual(['entry 1, access', 'entry 2', 'entry 3, remove', 'entry 4, project delete']);
  expect(new Set(logged.map(([route]) => route))).toEqual(new Set([`/e2e/projects/${forge.projectId}`]));
});
