import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AgentboardDB } from '../../src/db/database.js';
import { BoardService } from '../../src/services/board.service.js';
import { runKeysCommand } from '../../src/keys.js';

const AGENT_KEY = 'ab-11111111-2222-4333-8444-555555555555';
const ADMIN_KEY = 'admin-11111111-2222-4333-8444-555555555555';
const RUNTIME_KEY = 'runtime-11111111-2222-4333-8444-555555555555';
const SESSION = '99999999-2222-4333-8444-555555555555';
const OLD_SCHEMA = fs.readFileSync(new URL('../fixtures/schema-58513c6.sql', import.meta.url), 'utf8');

let dir: string;
let file: string;

/** A database exactly as release 58513c6 leaves it. */
function createOldDatabase(settings: Record<string, string> = { admin_api_key: ADMIN_KEY, runtime_api_key: RUNTIME_KEY }): void {
  const old = new Database(file);
  old.pragma('journal_mode = WAL');
  old.exec(OLD_SCHEMA);
  for (const [key, value] of Object.entries(settings)) old.prepare('INSERT INTO settings VALUES (?, ?)').run(key, value);
  old.exec(`
    INSERT INTO agents (id, name, api_key) VALUES ('agent-1', 'Hermes', '${AGENT_KEY}');
    INSERT INTO sessions (token) VALUES ('${SESSION}');
    INSERT INTO projects (id, name) VALUES ('project-1', 'Old project');
    INSERT INTO tickets (id, project_id, title, agent_id, assignee_id) VALUES ('ticket-1', 'project-1', 'Old ticket', 'agent-1', 'agent-1');
    INSERT INTO comments (id, ticket_id, agent_id, body) VALUES ('comment-1', 'ticket-1', 'agent-1', 'Old comment');
    INSERT INTO audit_log (id, method, path) VALUES ('audit-1', 'CREATE', 'ticket ''Old ticket''');
  `);
  old.close();
}

/** Everything on disk, including the write-ahead log. */
function rawFiles(): string {
  return fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'latin1')).join('');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-migration-'));
  file = path.join(dir, 'board.db');
});

afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('upgrade of an existing installation', () => {
  it('keeps every key, session and content valid', () => {
    createOldDatabase();
    const db = new AgentboardDB(file);
    const service = new BoardService(db);
    expect(service.getAgentByApiKey(AGENT_KEY)).toMatchObject({ id: 'agent-1', name: 'Hermes', deactivatedAt: null });
    expect(service.isAdminKey(ADMIN_KEY)).toBe(true);
    expect(service.isRuntimeKey(RUNTIME_KEY)).toBe(true);
    expect(service.hasSession(SESSION)).toBe(true);
    expect(service.getTicket('project-1', 'ticket-1')).toMatchObject({ title: 'Old ticket', assigneeId: 'agent-1', commentCount: 1 });
    expect(service.getCommentsByTicket('project-1', 'ticket-1')[0]?.body).toBe('Old comment');
    expect(service.isAdminKey('wrong')).toBe(false);
    db.close();
  });

  it('leaves no key or token readable on disk, not even in free pages', () => {
    createOldDatabase();
    const secrets = [AGENT_KEY, ADMIN_KEY, RUNTIME_KEY, SESSION];
    for (const secret of secrets) expect(rawFiles()).toContain(secret);
    const db = new AgentboardDB(file);
    const whileOpen = rawFiles();
    db.close();
    for (const secret of secrets) {
      expect(whileOpen).not.toContain(secret);
      expect(rawFiles()).not.toContain(secret);
    }
  });

  it('upgrades only once', () => {
    createOldDatabase();
    new AgentboardDB(file).close();
    const db = new AgentboardDB(file);
    expect(db.getAgentByApiKey(AGENT_KEY)?.id).toBe('agent-1');
    expect(db.hasSession(SESSION)).toBe(true);
    db.close();
  });

  it('upgrades a database without keys', () => {
    createOldDatabase({});
    const db = new AgentboardDB(file);
    expect(new BoardService(db).hasKey('admin')).toBe(false);
    db.close();
  });

  it('stops before any change if stored keys are too short, and names the way out', () => {
    createOldDatabase({ admin_api_key: 'secret', runtime_api_key: 'short' });
    const before = fs.readFileSync(file);
    expect(() => new AgentboardDB(file)).toThrow(/nothing was changed.*admin and runtime key.*reset admin runtime.*ADMIN_API_KEY and RUNTIME_API_KEY/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    // Replacing just one of them still stops
    expect(() => runKeysCommand(['reset', 'admin'], { DB_PATH: file }, true)).toThrow(/stored runtime key/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    const output = runKeysCommand(['reset', 'admin', 'runtime'], { DB_PATH: file }, true).join('\n');
    const db = new AgentboardDB(file);
    const service = new BoardService(db);
    expect(service.isAdminKey('secret')).toBe(false);
    expect(service.isRuntimeKey('short')).toBe(false);
    expect(service.isAdminKey(/admin-[\w-]+/.exec(output)?.[0] ?? '')).toBe(true);
    expect(service.isRuntimeKey(/runtime-[\w-]+/.exec(output)?.[0] ?? '')).toBe(true);
    expect(service.hasSession(SESSION)).toBe(false);
    expect(service.getAgentByApiKey(AGENT_KEY)?.id).toBe('agent-1');
    db.close();
  });

  it('replaces short stored keys by longer ones from the environment', () => {
    createOldDatabase({ admin_api_key: 'secret', runtime_api_key: 'short' });
    const keys = { admin: 'a'.repeat(32), runtime: 'r'.repeat(32) };
    const db = new AgentboardDB(file, ['admin', 'runtime']);
    const service = new BoardService(db);
    service.applyEnvironmentKeys(keys);
    expect(service.isAdminKey(keys.admin)).toBe(true);
    expect(service.isRuntimeKey(keys.runtime)).toBe(true);
    expect(service.isAdminKey('secret')).toBe(false);
    expect(service.hasSession(SESSION)).toBe(false);
    db.close();
  });

  it('stops if the stored admin key was replaced but the variable still holds another one', () => {
    createOldDatabase();
    const before = fs.readFileSync(file);
    expect(() => new AgentboardDB(file, ['admin'], 'former-key-'.repeat(4))).toThrow(/nothing was changed.*Start once without ADMIN_API_KEY/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    new AgentboardDB(file, ['admin'], ADMIN_KEY).close();
    // Once converted, the variable decides
    new AgentboardDB(file, ['admin'], 'other-key-'.repeat(4)).close();
    new AgentboardDB(path.join(dir, 'new.db'), ['admin'], ADMIN_KEY).close();
  });

  it('keeps sessions if the environment holds the key that was stored', () => {
    createOldDatabase();
    const db = new AgentboardDB(file, ['admin']);
    const service = new BoardService(db);
    service.applyEnvironmentKeys({ admin: ADMIN_KEY });
    expect(service.isAdminKey(ADMIN_KEY)).toBe(true);
    expect(service.hasSession(SESSION)).toBe(true);
    db.close();
  });

  it('rolls everything back if the upgrade fails halfway', () => {
    createOldDatabase();
    const broken = new Database(file);
    // The index on this column fails after keys were already converted
    broken.exec('DROP TABLE runtime_reports; CREATE TABLE runtime_reports (host TEXT)');
    broken.close();
    expect(() => new AgentboardDB(file)).toThrow();
    const raw = new Database(file, { readonly: true });
    expect(raw.prepare('SELECT api_key FROM agents').get()).toEqual({ api_key: AGENT_KEY });
    raw.close();
  });

  it('wipes later if another process still reads the old state', () => {
    createOldDatabase();
    const reader = new Database(file);
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM projects').all();
    const db = new AgentboardDB(file);
    expect(db.getSetting('scrub_pending')).toBe('1');
    expect(db.scrubIfPending()).toBe(false);
    reader.exec('COMMIT');
    reader.close();
    expect(db.scrubIfPending()).toBe(true);
    expect(rawFiles()).not.toContain(AGENT_KEY);
    db.close();
  });

  it('keeps the admin key if an old version ran on the converted file', () => {
    createOldDatabase();
    const converted = new AgentboardDB(file);
    converted.setSetting('admin_api_key', 'admin-never-shown-2222-4333-8444-555555555555');
    converted.close();
    const db = new AgentboardDB(file);
    const service = new BoardService(db);
    expect(service.isAdminKey(ADMIN_KEY)).toBe(true);
    expect(service.isAdminKey('admin-never-shown-2222-4333-8444-555555555555')).toBe(false);
    expect(rawFiles()).not.toContain('never-shown');
    db.close();
  });

  it('completes databases from before assignees and project activities', () => {
    createOldDatabase();
    const old = new Database(file);
    old.exec('UPDATE tickets SET assignee_id = NULL; ALTER TABLE tickets DROP COLUMN assignee_id; ALTER TABLE activity_log DROP COLUMN project_id');
    old.close();
    const db = new AgentboardDB(file);
    const service = new BoardService(db);
    service.assignTicket('project-1', 'ticket-1', 'agent-1', 'agent-1');
    service.deactivateAgent('agent-1');
    expect(service.getTicket('project-1', 'ticket-1').assigneeId).toBeNull();
    expect(service.getActivitiesByProject('project-1').length).toBeGreaterThan(0);
    db.close();
  });

  it('overwrites removed content at once, and the wipe drops the free pages', () => {
    const db = new AgentboardDB(file);
    const { id } = db.createProject('Free pages', 'x'.repeat(200_000));
    const raw = new Database(file);
    expect(raw.pragma('secure_delete', { simple: true })).toBeDefined();
    db.setSetting('marker', 'secret-marker-'.repeat(1000));
    db.deleteSetting('marker');
    raw.prepare('DELETE FROM projects WHERE id = ?').run(id);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    // Overwritten by secure_delete alone
    expect(rawFiles().includes('secret-marker')).toBe(false);
    expect(raw.pragma('freelist_count', { simple: true })).toBeGreaterThan(0);
    raw.close();
    db.setSetting('scrub_pending', '1');
    expect(db.scrubIfPending()).toBe(true);
    const after = new Database(file);
    expect(after.pragma('freelist_count', { simple: true })).toBe(0);
    after.close();
    db.close();
  });

  it('reports a failed wipe instead of throwing', () => {
    const db = new AgentboardDB(file);
    db.setSetting('scrub_pending', '1');
    // VACUUM is refused inside a transaction
    expect(db.transaction(() => db.scrubIfPending())).toBe(false);
    expect(db.scrubIfPending()).toBe(true);
    db.close();
  });
});
