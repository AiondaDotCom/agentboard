import type Database from 'better-sqlite3';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainEntry } from '../../src/e2e/entry.js';
import { generateKeyPair, keyId } from '../../src/e2e/keys.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { Workspace, type Project } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { Restore, type ProjectRestore } from '../src/restore.js';
import { TakeOver } from '../src/take-over.js';
import { ticketViews } from '../src/view.js';
import { ADMIN_KEY, answering, TestServer } from './server.js';

vi.setConfig({ testTimeout: 60_000 });

/** The server shows one thing to the person and another one before the signature. */
let server: TestServer;
let owner: Workspace;
let id: string;
let project: Project;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  ({ id } = project);
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

type Change = (answer: any, req: Request) => unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
const answers = (method: string, end: string, change: Change): void => {
  server.tamper = (req, answer): unknown => (req.method === method && req.path.endsWith(end) ? change(answer, req) : answer);
};
const sqlite = (): Database.Database => (server.db as unknown as { db: Database.Database }).db;
const viewOf = async (workspace: Workspace, projectId = id): Promise<ProjectRestore> => (await new Restore(workspace).view()).projects.find((each) => each.id === projectId) as ProjectRestore;
const signedNow = (from: number): string[] => server.requests.slice(from).filter((request) => /^(POST|PUT|DELETE) .*(entries|directory)$/.test(request) && !request.includes('/restore/'));
const CHANGED = /changed since you looked at it/;
/** A computer of the owner without a copy: it can only believe or refuse. */
const fresh = (): Workspace => new Workspace({ ...owner.identity, credential: server.service.signIn(ADMIN_KEY) as string }, server.store('fresh'));

describe('what the owner signs is what was shown', () => {
  it('a shorter history at the second reading is not closed', async () => {
    const old = await project.createTicket({ title: 'A, deleted later' });
    await project.createTicket({ title: 'B, after the backup' });
    await project.deleteTicket(old);
    server.db.restores.open(id);
    const { head } = await viewOf(owner);
    let readings = 0;
    const prefix = server.db.e2e.entries(id, 2, 1)[0]?.entry.prev;
    const from = server.requests.length;
    answers('GET', `/projects/${id}/entries`, (answer, req) => {
      if (req.query['after'] === '0') readings++;
      return readings < 2 ? answer : { ...answer, entries: answer.entries.filter(({ entry }: { entry: ChainEntry }) => entry.seq <= 2), head: { seq: 2, hash: prefix } };
    });
    await expect(new Restore(owner).close(id, { head: head as never })).rejects.toThrow(CHANGED);
    expect(readings).toBe(2);
    expect(signedNow(from)).toEqual([]);
  });

  it('more lost content than was shown is not given up', async () => {
    await project.createTicket({ title: 'Lost and shown' });
    await project.createTicket({ title: 'Said to be lost afterwards' });
    const at = fresh();
    owner = await server.restore(server.backup(), owner);
    const lose = (seq: number): void => { sqlite().prepare('UPDATE e2e_contents SET content = NULL WHERE project_id = ? AND seq = ?').run(id, seq); server.service.e2e.checkAgain(); };
    lose(2);
    const other = new Workspace(owner.identity, at.store);
    const { head, missing } = await viewOf(other);
    expect(missing.map(({ seq }) => seq)).toEqual([2]);
    lose(3);
    const from = server.requests.length;
    const values = Object.fromEntries((await viewOf(other)).missing.map(({ objectId, needed }) => [objectId, needed])) as never;
    await expect(new Restore(other).close(id, { head: head as never, acceptLost: true, values })).rejects.toThrow(CHANGED);
    expect(signedNow(from)).toEqual([]);
  });

  it('another history that was not shown is not given up with the signature', async () => {
    const backup = server.backup();
    await project.createTicket({ title: 'Only in the other history' });
    server.replace(backup);
    const at = fresh();
    await (await at.open(id)).createTicket({ title: 'Goes on' });
    server.db.restores.open(id);
    server.service.e2e.checkAgain();
    owner = new Workspace(at.identity, owner.store);
    // The owner's first computer has brought back its history, and the server does not mention it
    expect((await viewOf(owner)).histories).toHaveLength(2);
    const other = new Workspace(owner.identity, at.store);
    answers('GET', '/aside', () => ({ entries: [], keys: [], next: null }));
    const { head, histories } = await viewOf(other);
    expect(histories).toHaveLength(1);
    server.tamper = undefined;
    const from = server.requests.length;
    await expect(new Restore(other).close(id, { head: head as never })).rejects.toThrow(CHANGED);
    expect(signedNow(from)).toEqual([]);
  });

  it('nobody becomes a member who was not shown as one', async () => {
    owner = await server.restore(server.backup(), owner);
    const hermes = await server.agent(owner, 'Hermes', [id]);
    const real = (await new Restore(owner).status()).set;
    // With another data set, nobody counts as set up again
    answers('GET', '/restore', (answer) => ({ ...answer, set: 'another-set' }));
    const other = await viewOf(owner);
    expect(other.agents.filter(({ ready }) => ready)).toEqual([]);
    server.tamper = undefined;
    const from = server.requests.length;
    await expect(new Restore(owner).close(id, { head: other.head as never })).rejects.toThrow(CHANGED);
    const before = await viewOf(owner);
    // Shown, although the project did not know this agent before the restore
    expect(before.agents).toEqual([{ id: hermes.identity.agentId, name: 'Hermes', ready: true }]);
    await server.agent(owner, 'Iris', [id]);
    await expect(new Restore(owner).close(id, { head: before.head as never })).rejects.toThrow(CHANGED);
    expect(signedNow(from).filter((request) => request.includes(id))).toEqual([]);
    const { head, agents } = await viewOf(owner);
    const closed = await new Restore(owner).close(id, { head: head as never });
    expect(closed.state.closing).toMatchObject({ number: 1 });
    expect(closed.entries.at(-1)?.changes[0]?.closing?.set).toBe(real);
    expect(closed.state.list?.members.map(({ name }) => name).sort()).toEqual(agents.map(({ name }) => name).sort());
  });

  it('a project that cannot be checked is only given up with the old project that was shown', async () => {
    const [first, second] = ['Old', 'Other'].map((name) => server.service.createProject(name).id) as [string, string];
    const [lost, running] = [await owner.create('New', '', DEFAULT_COLUMNS, [], { source: first, origin: '{}' }), await owner.create('Newer', '', DEFAULT_COLUMNS, [], { source: second, origin: '{}' })];
    const { entry } = server.db.e2e.entries(running.id, 0, 1)[0] as { entry: ChainEntry };
    owner = await server.restore(server.backup(), owner);
    sqlite().prepare('UPDATE e2e_contents SET content = NULL WHERE seq = 1 AND change_index = 1 AND project_id = ?').run(lost.id);
    owner.store.remove(`projects/${lost.id}.jsonl`);
    const { stuck } = await viewOf(owner, lost.id);
    expect(stuck?.source).toBe(first);
    const from = server.requests.length;
    // An entry of another project is signed as well, but says nothing about this one
    answers('GET', '/chain', (answer) => ({ ...answer, entries: [{ entry, contents: [null, null, null] }] }));
    expect((await viewOf(owner, lost.id)).stuck?.source).toBeNull();
    await expect(new Restore(owner).giveUp(lost.id, first)).rejects.toThrow(CHANGED);
    server.tamper = undefined;
    await expect(new Restore(owner).giveUp(lost.id, second)).rejects.toThrow(CHANGED);
    expect(signedNow(from)).toEqual([]);
    await new Restore(owner).giveUp(lost.id, first);
    expect(owner.directory.decided).toEqual({ [lost.id]: { as: 'givenUp', of: first } });
  });

  it('unchecked content is only brought over as it was shown', async () => {
    const ticket = await project.createTicket({ title: 'Shown' });
    await project.createTicket({ title: 'Second' });
    const entries = owner.store.entries(id);
    const all = { counted: [], others: entries.slice(0, 2), keys: server.db.e2e.wrappedKeys(id, keyId(owner.identity.owner)) };
    const rescue = new Rescue(owner);
    const read = vi.spyOn(rescue as unknown as { entries: () => unknown }, 'entries').mockResolvedValue(all);
    const shown = await rescue.view(id);
    await project.updateTicket(ticket, { title: 'Exchanged' });
    read.mockResolvedValue({ ...all, others: owner.store.entries(id) });
    const from = server.requests.length;
    await expect(rescue.bring(shown, 'Saved', [ticket])).rejects.toThrow(CHANGED);
    expect(signedNow(from)).toEqual([]);
    expect(server.requests.slice(from)).not.toContain('POST /api/e2e/projects');
    expect(ticketViews(await rescue.bring(await rescue.view(id), 'Saved', [ticket])).map(({ title }) => title)).toEqual(['Exchanged']);
  });
});

describe('members who were removed on another computer', () => {
  it('do not come back when the server shows the removal only between looking and signing', async () => {
    const hermes = await server.agent(owner, 'Hermes', [id]);
    await project.sync();
    const members = project.state.list?.members ?? [];
    const other = await new Workspace(owner.identity, server.store('office')).open(id);
    await other.setMembers([]);
    const iris = { agentId: 'agent-iris', name: 'Iris', keys: generateKeyPair().publicKeys };
    await expect(project.setMembers([...members, iris])).rejects.toThrow(/members .* changed/);
    await project.sync();
    expect(project.state.list?.members).toEqual([]);
    await project.setMembers([...project.state.list?.members ?? [], iris]);
    expect(project.state.list?.members.map(({ name }) => name)).toEqual(['Iris']);
    await expect(hermes.open(id)).rejects.toThrow();
  });

  it('are no members of a closing entry, although this computer has approved them', async () => {
    const second = await owner.create('Second', '', DEFAULT_COLUMNS);
    owner = await server.restore(server.backup(), owner);
    const hermes = await server.agent(owner, 'Hermes', [id, second.id]);
    const restore = new Restore(owner);
    await restore.close(id, { head: (await viewOf(owner)).head as never });
    const office = await new Workspace(owner.identity, server.store('office')).open(id);
    expect(office.state.list?.members.map(({ agentId }) => agentId)).toEqual([hermes.identity.agentId]);
    await office.setMembers([]);
    const closed = await restore.close(second.id, { head: (await viewOf(owner, second.id)).head as never });
    expect(closed.state.list?.members).toEqual([]);
  });
});

describe('the takeover', () => {
  const start = async (): Promise<{ source: string; target: Project }> => {
    const source = server.service.createProject('Old').id;
    server.service.createTicket(source, 'Readable');
    await new TakeOver(owner, source, answering([], /^Release/)).run();
    return { source, target: (await owner.refresh()).find(({ state }) => state.takeover?.source === source) as Project };
  };

  it('is not rejected if the new project was changed after it was compared', async () => {
    const { source, target } = await start();
    const other = await new Workspace(owner.identity, server.store('office')).open(target.id);
    const dialog = answering([]);
    const confirm = async (...given: Parameters<typeof dialog.confirm>): Promise<boolean> => { await other.addTakenOver([{ kind: 'ticket.delete', objectId: ticketViews(other)[0]?.id as string }]); return dialog.confirm(...given); };
    await expect(new TakeOver(owner, source, { ...dialog, confirm }).reject()).rejects.toThrow(/changed since the comparison/);
    expect(target.state.takeover?.status).toBe('running');
    await new TakeOver(owner, source, dialog).reject();
    expect(target.state.takeover?.status).toBe('rejected');
  });

  it.each(['shorter', 'longer'])('does not delete the old project if the second reading of the new one is %s', async (what) => {
    const { source, target } = await start();
    await new TakeOver(owner, source, answering([])).run();
    const other = await new Workspace(owner.identity, server.store('office')).open(target.id);
    const { head } = target.state;
    let readings = 0;
    answers('GET', `/projects/${target.id}/entries`, (answer, req) => {
      if (req.query['after'] !== '0') return answer;
      readings++;
      return what === 'longer' ? answer : { ...answer, entries: answer.entries.filter(({ entry }: { entry: ChainEntry }) => entry.seq < head.seq), head: { seq: head.seq - 1, hash: target.entries.at(-1)?.prev } };
    });
    const readAgain = owner.readAgain.bind(owner);
    vi.spyOn(owner, 'readAgain').mockImplementationOnce(async (...given) => {
      if (what === 'longer') await other.createTicket({ title: 'Meanwhile' });
      return readAgain(...given);
    });
    const shown: string[] = [];
    await expect(new TakeOver(owner, source, answering(shown)).deleteSource(() => Promise.resolve(ADMIN_KEY))).rejects.toThrow(/new project was changed/);
    expect(readings).toBe(1);
    expect(shown).toEqual([]);
    expect(server.service.getProject(source).id).toBe(source);
  });

  it('does not delete the old project if the new one was deleted for good meanwhile', async () => {
    const { source, target } = await start();
    await new TakeOver(owner, source, answering([])).run();
    const other = await new Workspace(owner.identity, server.store('office')).open(target.id);
    const askAdminKey = async (): Promise<string> => { await other.delete(); await other.purge(other.state.deleted as never); return ADMIN_KEY; };
    await expect(new TakeOver(owner, source, answering([])).deleteSource(askAdminKey)).rejects.toThrow(/deleted for good/);
    expect(server.service.getProject(source).id).toBe(source);
  });
});
