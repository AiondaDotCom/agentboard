import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendEntry, entryHash } from '../../src/e2e/entry.js';
import { fingerprint, keyId } from '../../src/e2e/keys.js';
import { PNG } from 'pngjs';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { addScreenshot, approveDraft, reviewDraft, saveDiagram, saveDraft } from '../src/attachments.js';
import { Directory } from '../src/directory.js';
import { confirmRestore, lostChanges, renewAccess } from '../src/after-restore.js';
import { ownerStatus } from '../src/owner-projects.js';
import { LOST, Project, Workspace } from '../src/project.js';
import { format, type Message } from '../src/message.js';
import { Invitation, pairAgent } from '../src/pairing.js';
import { Rescue } from '../src/rescue.js';
import { Restore, type ReviewedHead, waitingProjects, type ProjectRestore, type RestoreView } from '../src/restore.js';
import { ADMIN_KEY, TestServer } from './server.js';

// Several computers with real keys, next to all other tests
vi.setConfig({ testTimeout: 60_000 });

let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let iris: Workspace;
let id: string;

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  ({ id } = await owner.create('Secret', '', DEFAULT_COLUMNS));
  hermes = await server.agent(owner, 'Hermes', [id]);
  iris = await server.agent(owner, 'Iris', [id]);
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

/** Reads everything again, as a client does that was started a moment ago. */
const again = (workspace: Workspace): Workspace => new Workspace(workspace.store.requireIdentity(), workspace.store);
const add = async (workspace: Workspace, title: string): Promise<string> => (await workspace.open(id)).createTicket({ title });
const titlesOf = (project: Project): string[] => [...project.state.tickets.values()].filter(({ deleted }) => deleted === null).map((ticket) => project.text(ticket.sealed['title'], 'ticket', ticket.id, 'title')).sort();
const titles = async (workspace: Workspace): Promise<string[]> => titlesOf(await again(workspace).open(id));
const lines = (workspace: Workspace): string[] => lostChanges(workspace.store).flatMap(({ changes }) => changes.map(({ kind, texts }) => `${kind} ${Object.values(texts).join(' ')}`));
const restore = (): Restore => new Restore(owner);
const viewOf = async (): Promise<RestoreView> => restore().view();
const projectOf = async (): Promise<ProjectRestore> => (await viewOf()).projects.find((project) => project.id === id) as ProjectRestore;
const close = async (more: Partial<Parameters<Restore['close']>[1]> = {}): Promise<Project> => {
  const { head } = await projectOf();
  return restore().close(id, { head: head as ReviewedHead, ...more });
};
/** The same agent on the same computer, with a new key. */
const pairAgain = async (workspace: Workspace, projects = [id]): Promise<Workspace> => {
  const { agentId, name } = workspace.identity;
  const invitation = new Invitation(owner, { id: agentId as string, name }, projects);
  await invitation.start();
  const paired = pairAgent(workspace.store, invitation.code, () => undefined, 10);
  paired.catch(() => undefined);
  await expect.poll(() => invitation.check()).not.toBeNull();
  await invitation.approve();
  return new Workspace(await paired, workspace.store);
};
const sqlite = (): Database.Database => (server.db as unknown as { db: Database.Database }).db;
const copyOf = ({ store }: Workspace): string => path.join(store.directory, `projects/${id}.jsonl`);
const entriesOf = (workspace: Workspace): number => workspace.store.entries(id).length;

describe('pairing while projects wait for the restore', () => {
  it('Alter Schlüssel in wartenden Projekten: the owner is told, a project that cannot be read stops it, and closing replaces the key', async () => {
    const other = (await owner.create('Other', '', DEFAULT_COLUMNS)).id;
    const backup = server.backup();
    owner = await server.restore(backup, owner);
    const { head } = (await viewOf()).projects.find((each) => each.id === other) as ProjectRestore;
    await restore().close(other, { head: head as NonNullable<ProjectRestore['head']> });
    const { agentId, name, keys } = hermes.identity;
    const invite = (): Invitation => new Invitation(owner, { id: agentId as string, name }, []);
    server.tamper = (req, answer): unknown => (req.path.includes(`/projects/${other}/`) ? { nothing: true } : answer);
    await expect(invite().start()).rejects.toThrow(/could keep its old key/);
    server.tamper = undefined;
    const told = invite();
    await told.start();
    expect(format(told.notes[0] as Message)).toMatch(new RegExp(`${id}.*Until then, the old key`));
    hermes = await pairAgain(hermes, []);
    expect(keyId(hermes.identity.keys.publicKeys)).not.toBe(keyId(keys.publicKeys));
    const project = await close();
    expect(project.state.list?.members.filter((member) => member.agentId === agentId).map((member) => keyId(member.keys))).toEqual([keyId(hermes.identity.keys.publicKeys)]);
  });
});

describe('bringing back what the backup does not have', () => {
  it('Nur ein Agent hat die vollständige Kopie: everything is back after the closing entry, and no alarm stays', async () => {
    await add(owner, 'Before');
    const backup = server.backup();
    const project = await hermes.open(id);
    const first = await add(hermes, 'After');
    const second = await project.createTicket({ title: 'Depends', dependsOn: [first] });
    await project.addComment(second, 'Comment');
    const draft = await saveDraft(project, second, { title: 'Screen', html: '<p>x</p>' });
    const png = PNG.sync.write(new PNG({ width: 390, height: 200 }));
    await addScreenshot(project, { ticketId: second, id: draft.id, version: 1 }, { png_base64: png.toString('base64'), width: 390, height: 200, theme: 'light' });
    owner = await server.restore(backup, owner);
    // Set up first, but without the newest entries
    iris = await pairAgain(iris);
    await expect(iris.open(id)).rejects.toThrow();
    hermes = await pairAgain(hermes);
    await hermes.refresh().catch(() => undefined);
    const view = await projectOf();
    expect(view).toMatchObject({ open: true, problem: null, gaps: [], missing: [], orders: [], agents: [{ name: 'Hermes', ready: true }, { name: 'Iris', ready: true }] });
    await close();
    for (const workspace of [owner, hermes, iris]) {
      expect(await titles(workspace)).toEqual(['After', 'Before', 'Depends']);
      const copy = await again(workspace).open(id);
      const ticket = copy.state.tickets.get(second);
      expect(ticket).toMatchObject({ dependsOn: [first] });
      expect(copy.text(ticket?.comments[0]?.body, 'comment', ticket?.comments[0]?.id as string, 'body')).toBe('Comment');
      const [saved] = [...ticket?.drafts.values() ?? []];
      expect(saved?.versions[0]?.screenshots).toHaveLength(1);
    }
    await add(again(hermes), 'Hermes writes');
    await add(again(iris), 'Iris writes');
    expect(await titles(owner)).toEqual(['After', 'Before', 'Depends', 'Hermes writes', 'Iris writes']);
    expect((await viewOf()).projects).toEqual([]);
  });

  it('Projekt erst nach dem Backup angelegt: comes back from the copy of the owner', async () => {
    const backup = server.backup();
    const other = await owner.create('Later', '', DEFAULT_COLUMNS);
    await other.createTicket({ title: 'New' });
    owner = await server.restore(backup, owner);
    const found = (await viewOf()).projects.find((project) => project.id === other.id) as ProjectRestore;
    expect(found).toMatchObject({ name: 'Later', open: true });
    await restore().close(other.id, { head: found.head as ReviewedHead });
    expect(titlesOf(await again(owner).open(other.id))).toEqual(['New']);
  });

  it('Server kennt ein Projekt nicht mehr: it waits for the owner also when nothing else does, and other projects can still be shared', async () => {
    const other = await owner.create('Later', '', DEFAULT_COLUMNS);
    const listed = server.service.e2e.stateOf(other.id);
    expect(listed).toBeDefined();
    expect(await waitingProjects(owner)).toEqual(new Set());
    const sql = sqlite();
    for (const table of ['e2e_contents', 'e2e_entries', 'e2e_wrapped_keys']) sql.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(other.id);
    sql.prepare('DELETE FROM e2e_projects WHERE id = ?').run(other.id);
    server.replace(server.backup());
    expect(await waitingProjects(owner)).toEqual(new Set([other.id]));
    const late = await server.agent(owner, 'Late', [id]);
    expect(await titles(late)).toEqual([]);
  });

  it('Agent nach dem Backup eingerichtet: is offered and set up again under its id, also after the project was closed without it', async () => {
    const backup = server.backup();
    const late = await server.agent(owner, 'Late', [id]);
    const removed = await server.agent(owner, 'Removed', [id]);
    await add(late, 'Only Late has it');
    const project = await owner.open(id);
    await project.setMembers((project.state.list?.members ?? []).filter(({ agentId }) => agentId !== removed.identity.agentId));
    owner = await server.restore(backup, owner);
    const offered = async (): Promise<unknown[]> => (await viewOf()).agents.map(({ name, suspended }) => [name, suspended]);
    expect(await offered()).toEqual([['Hermes', true], ['Iris', true], ['Late', true]]);
    await close();
    hermes = await pairAgain(hermes);
    expect(await offered()).toEqual([['Hermes', false], ['Iris', true], ['Late', true]]);
    const back = await pairAgain(late);
    expect(back.identity.agentId).toBe(late.identity.agentId);
    expect(await titles(back)).toContain('Only Late has it');
    await add(again(back), 'Goes on');
    expect((await viewOf()).agents.map(({ name }) => name).sort()).toEqual(['Hermes', 'Iris', 'Late']);
  });
});

describe('returning clients', () => {
  it.each([true, false])('Agent kehrt nach dem Abschluss zurück: follows the closing entry and keeps his changes aside (owner knew: %s)', async (isKnown) => {
    await add(owner, 'Before');
    await hermes.open(id);
    const backup = server.backup();
    await add(hermes, 'Lost 1');
    await add(hermes, 'Lost 2');
    owner = await server.restore(backup, owner);
    if (isKnown) await hermes.api.call('GET', '/restore').catch(() => undefined);
    await close();
    await add(owner, 'Later');
    const known = entriesOf(hermes);
    hermes = await pairAgain(hermes, []);
    // Check access is enough to end the alarm, not to read or write
    await restore().grant(hermes.identity.agentId as string, [id]);
    await hermes.refresh().catch(() => undefined);
    expect(entriesOf(hermes)).toBeLessThan(known);
    expect(lines(hermes)).toEqual(['ticket.create Lost 1', 'ticket.create Lost 2']);
    expect(lostChanges(hermes.store, 'other')).toEqual([]);
    await expect(hermes.open(id)).rejects.toThrow();
    hermes = await pairAgain(hermes);
    expect(await titles(hermes)).toEqual(['Before', 'Later']);
    await add(hermes, 'Again');
    expect(await titles(owner)).toEqual(['Again', 'Before', 'Later']);
  });

  it('Server liefert mit neuer Kennung einen kürzeren Verlauf: alarm without a closing entry, and nothing is written', async () => {
    const backup = server.backup();
    await add(owner, 'After');
    const known = entriesOf(owner);
    server.replace(backup);
    server.db.restores.renewDataSet();
    owner = again(owner);
    await expect(owner.open(id)).rejects.toThrow(/Do not trust/);
    expect(entriesOf(owner)).toBe(known);
  });

  it('Alter Abschluss: does not explain that newer entries are gone', async () => {
    const first = server.backup();
    owner = await server.restore(first, owner);
    await close();
    await add(owner, 'One');
    const later = server.backup();
    await add(owner, 'Two');
    const known = entriesOf(owner);
    server.replace(later);
    await expect(again(owner).open(id)).rejects.toThrow(/Do not trust/);
    expect(entriesOf(owner)).toBe(known);
  });

  it('Zwei Abschlüsse für denselben Stand: the first one does not replace the second', async () => {
    const start = server.backup();
    const copy = owner.store.entries(id);
    owner = await server.restore(start, owner);
    await close();
    const first = server.backup();
    // The second one starts from the same state and knows the first
    owner.store.shorten(id, copy.length, () => undefined);
    owner = await server.restore(start, owner);
    await close();
    await (await owner.open(id)).setMembers((await owner.open(id)).state.list?.members.filter(({ agentId }) => agentId !== iris.identity.agentId) ?? []);
    const known = entriesOf(owner);
    server.replace(first);
    const { store, identity } = owner;
    owner = new Workspace({ ...identity, credential: server.service.signIn(ADMIN_KEY) as string }, store);
    await expect(owner.open(id)).rejects.toThrow(/Do not trust/);
    expect(entriesOf(owner)).toBe(known);
  });
});

describe('different histories', () => {
  it.each([1, 4])('Stand anerkannt, dann ein Backup des früheren Verlaufs: the history with the closing entry goes on (%i other entries)', async (count) => {
    const early = server.backup();
    // Shorter than the history that counts, or longer
    for (let done = 0; done < count; done++) await add(hermes, 'Other history');
    const other = server.backup();
    owner = await server.restore(early, owner);
    await close();
    await add(owner, 'Counts');
    owner = await server.restore(other, owner);
    const view = await projectOf();
    expect(view.histories).toHaveLength(2);
    const best = view.histories.find(({ recommended }) => recommended) as ProjectRestore['histories'][number];
    expect(best).toMatchObject({ current: false, closing: 1 });
    expect(best.changes.map(({ texts }) => texts['title'])).toContain('Counts');
    await expect(add(again(owner), 'No')).rejects.toThrow();
    await restore().choose(id, best.hash);
    hermes = await pairAgain(hermes);
    await close();
    expect(await titles(owner)).toEqual(['Counts']);
    expect(await titles(hermes)).toEqual(['Counts']);
    expect(lines(hermes)).toEqual(Array(count).fill('ticket.create Other history'));
  });

  it('Löschung im anderen Verlauf: stays in force, and the content leaves every copy', async () => {
    const ticket = await add(owner, 'Secret text');
    await hermes.open(id);
    const backup = server.backup();
    const project = await owner.open(id);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    owner = await server.restore(backup, owner);
    await add(again(owner), 'x').catch(() => undefined);
    const view = await projectOf();
    // The order continues the history, so it simply comes back
    expect(view.orders).toEqual([]);
    hermes = await pairAgain(hermes);
    await close();
    expect(await titles(owner)).toEqual([]);
    expect(await titles(hermes)).toEqual([]);
    expect(JSON.stringify(hermes.store.entries(id).filter(({ entry }) => entry.changes.some(({ objectId }) => objectId === ticket)).map(({ contents }) => contents))).not.toContain('ct');
  });
});

describe('lost content', () => {
  /** Out of the server and the copies of both agents, but the signed entry stays everywhere. */
  const lose = async (match: (kind: string) => boolean): Promise<number> => {
    const found = owner.store.entries(id).filter(({ entry }) => entry.changes.some(({ kind }) => match(kind)));
    for (const { entry } of found) sqlite().prepare('UPDATE e2e_contents SET content = NULL WHERE project_id = ? AND seq = ?').run(id, entry.seq);
    const hashes = new Set(found.map(({ entry }) => entryHash(entry)));
    for (const { store } of [owner, hermes, iris]) {
      const rows = store.entries(id).map((local) => (hashes.has(entryHash(local.entry)) ? { ...local, contents: local.contents.map(() => null) } : local));
      store.write(`projects/${id}.jsonl`, {});
      fs.writeFileSync(path.join(store.directory, `projects/${id}.jsonl`), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    }
    await Promise.resolve();
    return found.length;
  };

  it('Inhalt fehlt überall: is named, accepted and shown as lost, and the project can be written again', async () => {
    const ticket = await add(owner, 'Kept');
    await (await owner.open(id)).addComment(ticket, 'Gone');
    owner = await server.restore(server.backup(), owner);
    expect(await lose((kind) => kind === 'comment.create')).toBe(1);
    const view = await projectOf();
    expect(view.missing).toMatchObject([{ ticketId: ticket, title: 'Kept', fields: ['body'], needed: {} }]);
    await expect(close()).rejects.toThrow(/Content is missing/);
    await close({ acceptLost: true });
    const project = await again(owner).open(id);
    const comment = project.state.tickets.get(ticket)?.comments[0];
    expect(project.text(comment?.body, 'comment', comment?.id as string, 'body')).toBe(LOST);
    await project.addComment(ticket, 'Next');
    expect(titlesOf(project)).toEqual(['Kept']);
  });

  it('Screenshot fehlt in jeder Kopie: is named with its ticket, accepted and gone, and everything else is there', async () => {
    const ticket = await add(hermes, 'With a draft');
    const project = await hermes.open(id);
    const draft = await saveDraft(project, ticket, { title: 'Draft', html: '<p>Draft</p>' });
    await addScreenshot(project, { ...draft, ticketId: ticket } as never, { png_base64: PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64'), width: 390, height: 200, theme: 'light' });
    await owner.open(id);
    const backup = server.backup();
    const { hash } = [...project.state.tickets.get(ticket)?.drafts[0]?.versions[0]?.screenshots ?? []].map(({ file }) => ({ hash: file }))[0] as { hash: string };
    owner = await server.restore(backup, owner);
    sqlite().prepare('DELETE FROM e2e_files WHERE hash = ?').run(hash);
    fs.rmSync(path.join(owner.store.directory, `projects/${id}.files/${ticket}/${hash}.json`));
    const found = await projectOf();
    expect(found.missing).toMatchObject([{ file: hash, ticketId: ticket, title: 'With a draft' }]);
    await expect(add(owner, 'Too early')).rejects.toThrow();
    await expect(close()).rejects.toThrow(/missing/);
    await close({ acceptLost: true });
    const after = await again(owner).open(id);
    expect(after.state.lost.has(hash)).toBe(true);
    expect(after.state.tickets.get(ticket)?.drafts).toHaveLength(1);
    await add(again(owner), 'Goes on');
    expect(await titles(owner)).toEqual(['Goes on', 'With a draft']);
  });

  it('Spalte fehlt: needs a new value, the last known one is suggested', async () => {
    const ticket = await add(owner, 'Moved');
    await (await owner.open(id)).updateTicket(ticket, { column: 'done' });
    owner = await server.restore(server.backup(), owner);
    await lose((kind) => kind === 'ticket.update');
    const [missing] = (await projectOf()).missing;
    expect(missing).toMatchObject({ ticketId: ticket, needed: { column: 'concept_backlog' } });
    await expect(close({ acceptLost: true })).rejects.toThrow();
    await close({ acceptLost: true, values: { [ticket]: { column: 'done' } } });
    expect((await again(owner).open(id)).state.tickets.get(ticket)?.column).toBe('done');
  });
});

describe('check access', () => {
  it('Prüfzugang: cannot read content or write, whatever the agent asks for', async () => {
    await add(owner, 'Private');
    owner = await server.restore(server.backup(), owner);
    hermes = await pairAgain(hermes);
    const answer = await hermes.api.call<{ entries: { contents: ({ list?: object } | null)[] }[] }>('GET', `/restore/projects/${id}/chain?after=0`);
    expect(answer.entries.flatMap(({ contents }) => contents).every((content) => content === null || content.list !== undefined)).toBe(true);
    await expect(hermes.api.call('GET', `/projects/${id}/entries?after=0`)).rejects.toThrow();
    await expect(hermes.api.call('GET', `/restore/projects/${id}/aside?from=0`)).rejects.toThrow();
    await expect(hermes.api.call('PUT', `/restore/projects/${id}/choice`, { hash: 'a'.repeat(64) })).rejects.toThrow();
    const { state } = new Project(id, hermes.identity, hermes.api, hermes.store);
    const entry = appendEntry(state.head, { projectId: id, epoch: state.epoch, time: Date.now(), operationId: randomUUID(), changes: [{ kind: 'project.delete', objectId: id }] }, hermes.identity.keys);
    await expect(hermes.api.call('POST', `/projects/${id}/entries`, { entry, contents: [{}] })).rejects.toThrow();
  });

  it('Agent nicht neu gekoppelt: his old access is refused, and he is no member of the closing entry', async () => {
    owner = await server.restore(server.backup(), owner);
    await expect(again(hermes).open(id)).rejects.toThrow();
    const project = await close();
    expect(project.state.list?.members.every(({ computer }) => computer === true)).toBe(true);
    await add(owner, 'New');
    expect(await titles(owner)).toEqual(['New']);
    // Also with an extract of the database, his key opens nothing new
    const own = new Set([hermes, iris].map(({ identity }) => keyId(identity.keys.publicKeys)));
    const wrapped = sqlite().prepare('SELECT recipient FROM e2e_wrapped_keys WHERE project_id = ? AND epoch = ?').all(id, project.state.list?.epoch) as { recipient: string }[];
    expect(wrapped.length).toBeGreaterThan(0);
    expect(wrapped.filter(({ recipient }) => own.has(recipient))).toEqual([]);
  });
});

describe('an entry that was named but never arrived', () => {
  it('Erstes Laden abgebrochen: only a person who compares the accepted entry ends the alarm', async () => {
    const backup = server.backup();
    await add(owner, 'After');
    // The server names the newest entry and then breaks off
    const late = new Project(id, hermes.identity, hermes.api, hermes.store);
    late.past.named((await owner.open(id)).state.head);
    owner = await server.restore(backup, owner);
    owner.store.shorten(id, owner.store.entries(id).length - 1, () => undefined);
    const { head } = await projectOf();
    await close();
    hermes = await pairAgain(hermes);
    await expect(again(hermes).open(id)).rejects.toThrow(/confirm-restore/);
    const answers = (...given: string[]) => (): Promise<string> => Promise.resolve(given.shift() ?? '');
    await expect(confirmRestore(hermes.store, 'other-project', answers())).rejects.toThrow(/no copy/);
    await expect(confirmRestore(hermes.store, id, answers('x', 'y'))).rejects.toThrow(/Nothing was changed/);
    await confirmRestore(hermes.store, id, answers('1', 'b'.repeat(64)));
    await expect(again(hermes).open(id)).rejects.toThrow(/confirm-restore/);
    await confirmRestore(hermes.store, id, answers(String(head?.seq), head?.hash ?? ''));
    await add(again(hermes), 'Writes again');
    expect(await titles(owner)).toEqual(['Writes again']);
  });
});

describe('the computer of an agent was restored', () => {
  it('Agenten-Rechner zurückgesichert: the owner compares the fingerprint, and the same key goes on', async () => {
    const files = ['access.json', 'identity.json'].map((name) => [name, hermes.store.read(name)] as const);
    await add(hermes, 'One');
    server.forgetConnections();
    await add(again(hermes), 'Two');
    server.forgetConnections();
    await add(again(hermes), 'Three');
    for (const [name, content] of files) hermes.store.write(name, content);
    server.forgetConnections();
    await expect(again(hermes).open(id)).rejects.toThrow();
    const agentId = hermes.identity.agentId as string;
    const agent = (await viewOf()).agents.find((each) => each.id === agentId);
    expect(agent?.blocked).toBe(fingerprint(hermes.identity.keys.publicKeys));
    await expect(restore().unblock(agentId, 'wrong')).rejects.toThrow(/not the fingerprint/);
    await restore().unblock(agentId, agent?.blocked as string);
    await expect(restore().unblock(agentId, 'x')).rejects.toThrow(/not blocked/);
    await renewAccess(hermes.store);
    await add(again(hermes), 'Four');
    expect(await titles(owner)).toEqual(['Four', 'One', 'Three', 'Two']);
    await expect(renewAccess(owner.store)).rejects.toThrow(/Only for an agent/);
  });
});

describe('what the owner signs', () => {
  it('is refused for a project that changed meanwhile or is not there', async () => {
    owner = await server.restore(server.backup(), owner);
    await expect(restore().close('00000000-0000', { head: { seq: 1, hash: 'a'.repeat(64), review: '' } })).rejects.toThrow(/not found/i);
    await expect(restore().close(id, { head: { seq: 1, hash: 'a'.repeat(64), review: '' } })).rejects.toThrow(/Look at it again/);
  });

  it('Lücke: names the missing entries, and only an explicit confirmation gives them up', async () => {
    const early = server.backup();
    await add(hermes, 'Gap');
    await add(hermes, 'Behind the gap');
    const all = hermes.store.entries(id);
    owner.store.shorten(id, all.length - 2, () => undefined);
    owner = await server.restore(early, owner);
    hermes = await pairAgain(hermes);
    server.db.e2e.entries(id, 0, 1);
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: all.slice(-1) });
    const view = await projectOf();
    expect(view.gaps).toMatchObject([{ missingUntil: all.length - 1, known: [{ seq: all.length, kinds: ['ticket.create'] }] }]);
    await expect(close()).rejects.toThrow(/missing/);
    await close({ acceptGaps: true });
    expect(await titles(owner)).toEqual([]);
  });

  it('Zwei Rechner mit unterschiedlichen Lücken: together they give the whole history, without a loss', async () => {
    const early = server.backup();
    for (const title of ['One', 'Two', 'Three']) await add(hermes, title);
    const all = hermes.store.entries(id);
    const start = all.length - 3;
    owner.store.shorten(id, start, () => undefined);
    owner = await server.restore(early, owner);
    const send = (entries: unknown[]): Promise<unknown> => owner.api.call('POST', `/restore/projects/${id}/entries`, { entries });
    await send([all[start + 2]]);
    expect((await projectOf()).gaps).toMatchObject([{ missingUntil: start + 2 }]);
    await send([all[start], all[start + 1]]);
    expect(await projectOf()).toMatchObject({ gaps: [], missing: [], head: { seq: all.length } });
    await close();
    expect(await titles(owner)).toEqual(['One', 'Three', 'Two']);
  });
});

describe('an entry of the valid history is gone', () => {
  it('Eintrag fehlt hinter dem ersten Abschluss, ein zweiter dahinter ist bekannt: only an explicit confirmation ends the alarm, for clients of both', async () => {
    const early = server.backup();
    await add(hermes, 'Rejected at first');
    const other = server.backup();
    const copy = server.store('second computer');
    owner = await server.restore(early, owner);
    await close();
    await add(owner, 'Before the gap');
    const known = entriesOf(owner);
    // This one knows the first closing entry only
    fs.cpSync(owner.store.directory, copy.directory, { recursive: true });
    await add(owner, 'Gone');
    owner = await server.restore(server.backup(), owner);
    await close();
    await add(owner, 'Behind the gap');
    const all = owner.store.entries(id);
    const whole = server.store('third computer');
    fs.cpSync(owner.store.directory, whole.directory, { recursive: true });
    owner.store.shorten(id, known, () => undefined);
    owner = await server.restore(other, owner);
    await viewOf();
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: all.slice(known + 1) });
    const { histories } = await projectOf();
    const valid = histories.find(({ changes }) => changes.some(({ texts }) => texts['title'] === 'Before the gap')) as ProjectRestore['histories'][number];
    expect(valid).toMatchObject({ recommended: true });
    await restore().choose(id, valid.hash);
    const { gaps } = await projectOf();
    expect(gaps).toMatchObject([{ missingUntil: known + 1 }]);
    expect(gaps[0]?.known.flatMap(({ kinds }) => kinds)).toEqual(expect.arrayContaining(['restore.close', 'ticket.create']));
    await expect(close()).rejects.toThrow(/missing/);
    await expect(add(again(owner), 'No')).rejects.toThrow();
    await close({ acceptGaps: true });
    expect(await titles(owner)).toEqual(['Before the gap']);
    const at = ({ directory }: { directory: string }): Workspace => {
      const store = directory === copy.directory ? copy : whole;
      store.saveIdentity(owner.identity);
      return new Workspace(owner.identity, store);
    };
    // This one came only up to the gap
    expect(await titles(at(copy))).toEqual(['Before the gap']);
    // This one still has the missing entry: it tells, and the owner decides once more, now without a gap
    await expect(at(whole).open(id)).rejects.toThrow(/Do not trust/);
    const complete = await projectOf();
    expect(complete.gaps).toEqual([]);
    expect(complete.histories.flatMap(({ changes }) => changes.map(({ texts }) => texts['title']))).toEqual(expect.arrayContaining(['Gone', 'Behind the gap']));
    await close();
    for (const store of [copy, whole]) expect(await titles(at(store))).toEqual(['Before the gap']);
    await add(at(whole), 'Goes on');
  });

  it('Letzte Einträge und eine frühere Spalte fehlen: both are named, and the project goes on with a new value', async () => {
    const ticket = await add(hermes, 'Kept');
    await add(hermes, 'Also gone');
    const all = hermes.store.entries(id);
    const at = all.length - 2;
    owner.store.shorten(id, at + 1, () => undefined);
    const copies = [owner.store, hermes.store, iris.store];
    for (const store of copies) store.shorten(id, Math.min(store.entries(id).length, at + 1), () => undefined);
    const forget = sqlite();
    forget.prepare('DELETE FROM e2e_entries WHERE project_id = ? AND seq > ?').run(id, at + 1);
    const { content } = forget.prepare('SELECT content FROM e2e_contents WHERE project_id = ? AND seq = ?').get(id, at + 1) as { content: string };
    forget.prepare('UPDATE e2e_contents SET content = NULL WHERE project_id = ? AND seq = ?').run(id, at + 1);
    expect(content).toMatch(/column/);
    for (const store of copies) fs.rmSync(path.join(store.directory, `projects/${id}.jsonl`), { force: true });
    owner = await server.restore(server.backup(), owner);
    const view = await projectOf();
    expect(view.until).not.toBeNull();
    const [missing] = view.missing;
    expect(missing).toMatchObject({ ticketId: ticket });
    expect(Object.keys(missing?.needed ?? {})).toContain('column');
    await expect(close({ acceptLost: true })).rejects.toThrow();
    const project = await close({ acceptLost: true, values: { [ticket]: { ...missing?.needed, column: 'backlog' } as never } });
    expect(project.state.tickets.get(ticket)?.column).toBe('backlog');
    await add(owner, 'Goes on');
  });
});

describe('two confirmed histories', () => {
  /** Two owners' computers, each with a closing entry the other one does not know. */
  const twice = async (): Promise<{ early: Workspace }> => {
    const start = server.backup();
    const copy = server.store('copy');
    owner = await server.restore(start, owner);
    await close();
    await add(owner, 'First history');
    fs.cpSync(owner.store.directory, copy.directory, { recursive: true });
    const early = new Workspace(owner.identity, copy);
    // The second time nobody remembers the first
    const known = owner.store.entries(id);
    const length = known.findIndex(({ entry }) => entry.changes.some(({ kind }) => kind === 'restore.close'));
    owner.store.shorten(id, length, () => undefined);
    owner = await server.restore(start, owner);
    await close();
    await add(owner, 'Second history');
    const identity = { ...early.identity, credential: owner.identity.credential };
    copy.saveIdentity(identity);
    return { early: new Workspace(identity, copy) };
  };

  it.each(['First history', 'Second history'])('Zwei Abschlüsse ohne Kenntnis voneinander: the owner decides for "%s", and both computers follow', async (wanted) => {
    const { early } = await twice();
    await expect(early.open(id)).rejects.toThrow(/Do not trust/);
    // It has delivered its history with the alarm
    const { histories } = await projectOf();
    expect(histories).toHaveLength(2);
    const other = histories.find(({ current }) => !current) as ProjectRestore['histories'][number];
    expect(other.changes.map(({ texts }) => texts['title'])).toContain('First history');
    if (wanted === 'First history') await restore().choose(id, other.hash);
    const project = await close();
    expect(titlesOf(project)).toEqual([wanted]);
    expect(project.state.closing?.number).toBe(2);
    expect(await titles(owner)).toEqual([wanted]);
    expect(await titles(early)).toEqual([wanted]);
    const lost = [owner, early].flatMap(({ store }) => store.projectIds().flatMap((each) => new Project(each, owner.identity, owner.api, store).past.lostChanges())).map(({ texts }) => texts['title']);
    expect(lost).toEqual([wanted === 'First history' ? 'Second history' : 'First history']);
  });
});

describe('deletions that went missing', () => {
  it('Löschung ging verloren: a returning agent brings the order, and a further closing entry removes the content everywhere', async () => {
    const ticket = await add(owner, 'Delete me');
    await hermes.open(id);
    const backup = server.backup();
    const older = fs.readFileSync(copyOf(owner));
    const project = await owner.open(id);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    await hermes.open(id);
    // Only Iris is there at first, and she has seen nothing of it. The owner starts from an older copy
    fs.writeFileSync(copyOf(owner), older);
    owner = await server.restore(backup, owner);
    await close();
    expect((await again(owner).open(id)).state.tickets.has(ticket)).toBe(true);
    hermes = await pairAgain(hermes);
    await hermes.open(id).catch(() => undefined);
    const view = await projectOf();
    expect(view.orders).toMatchObject([{ certain: true, project: false, tickets: [{ id: ticket }] }]);
    await close({ orders: view.orders.map(({ hash }) => hash) });
    const after = await again(owner).open(id);
    expect(titlesOf(after)).toEqual([]);
    hermes = await pairAgain(hermes);
    await again(hermes).open(id);
    for (const { store } of [owner, hermes]) {
      const contents = store.entries(id).filter(({ entry }) => entry.changes.some(({ kind, objectId }) => kind === 'ticket.create' && objectId === ticket)).flatMap((local) => local.contents);
      expect(contents).toEqual([null]);
    }
  });

  it('Der Eigentümer lässt einen belegten Löschauftrag weg: this is refused', async () => {
    const ticket = await add(owner, 'Delete me');
    const backup = server.backup();
    const older = fs.readFileSync(copyOf(owner));
    const project = await owner.open(id);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    const all = owner.store.entries(id);
    fs.writeFileSync(copyOf(owner), older);
    owner = await server.restore(backup, owner);
    await close();
    await owner.api.call('POST', `/restore/projects/${id}/entries`, { entries: all });
    await expect(close()).rejects.toThrow(/stays deleted/);
  });
});

describe('members of the owner', () => {
  it('Einträge anderer Rechner des Eigentümers: a computer stays only after it was compared', async () => {
    owner = await server.restore(server.backup(), owner);
    expect((await projectOf()).computers).toEqual([]);
    expect((await viewOf()).accepted).toEqual([]);
    const { head } = await projectOf();
    await close();
    expect((await viewOf()).accepted).toEqual([{ id, head: { seq: head?.seq, hash: head?.hash } }]);
  });
});

describe('decisions in the project directory', () => {
  const start = async (): Promise<{ source: string; target: Project }> => {
    const source = server.service.createProject('Old').id;
    server.service.createTicket(source, 'Readable');
    const target = await owner.create('New', '', DEFAULT_COLUMNS, [], { source, origin: '{}' });
    return { source, target };
  };
  const loseList = (projectId: string): void => {
    sqlite().prepare('UPDATE e2e_contents SET content = NULL WHERE seq = 1 AND change_index = 1 AND project_id = ?').run(projectId);
    owner.store.remove(`projects/${projectId}.jsonl`);
  };
  const isWritable = (source: string): boolean => { try { server.service.createTicket(source, 'More'); return true; } catch { return false; } };

  it('Erste Mitgliederliste fehlt überall: the project stays locked, and giving up its takeover opens the old one', async () => {
    const { source, target } = await start();
    owner = await server.restore(server.backup(), owner);
    loseList(target.id);
    const find = async (): Promise<ProjectRestore> => (await viewOf()).projects.find((project) => project.id === target.id) as ProjectRestore;
    expect(await find()).toMatchObject({ head: null, stuck: { source, sourceExists: true, givenUp: false } });
    expect((await find()).problem).toMatch(/first member list/);
    await expect(restore().giveUp(id, null)).rejects.toThrow(/cannot be checked/);
    expect(isWritable(source)).toBe(false);
    await restore().giveUp(target.id, source);
    expect(isWritable(source)).toBe(true);
    expect((await find()).stuck).toMatchObject({ givenUp: true });
    // It does not hold up anything else
    await close();
    expect(await waitingProjects(owner)).toEqual(new Set());
    expect((await ownerStatus(owner)).projects.filter(({ open }) => open)).toEqual([]);
    // Every computer sees it, and a server cannot take it back
    const other = new Directory(owner.api, server.store('other'), owner.identity);
    await other.load();
    expect(other.isGivenUp(target.id)).toBe(true);
    server.tamper = (req, answer: { directory: { decided?: object } }): unknown => { if (req.path.endsWith('/directory')) delete answer.directory.decided; return answer; };
    await expect(other.load()).rejects.toThrow(/not signed/);
  });

  it('Projekt ohne Übernahme ohne prüfbaren Anfang: is recorded as no longer checkable', async () => {
    const other = await owner.create('Alone', '', DEFAULT_COLUMNS);
    owner = await server.restore(server.backup(), owner);
    loseList(other.id);
    await restore().giveUp(other.id, null);
    expect(owner.directory.decided[other.id]).toEqual({ as: 'uncheckable', of: null });
    expect((await waitingProjects(owner)).has(other.id)).toBe(false);
  });

  it('Erste Mitgliederliste fehlt überall: what can be decrypted comes into a new project as unchecked, except what was deleted for good', async () => {
    const other = await owner.create('Alone', '', DEFAULT_COLUMNS);
    const kept = await other.createTicket({ title: 'Kept', description: 'Text', priority: 'high', group: 'g' });
    await other.updateTicket(kept, { title: 'Renamed' });
    await other.addComment(kept, 'A comment');
    const trashed = await other.createTicket({ title: 'Trashed' });
    await other.deleteTicket(trashed);
    const gone = await other.createTicket({ title: 'Gone' });
    await other.deleteTicket(gone);
    const { seq, hash } = other.state.tickets.get(gone)?.deleted as { seq: number; hash: string };
    await other.purgeTicket(gone, { seq, hash });
    owner = await server.restore(server.backup(), owner);
    loseList(other.id);
    const rescue = new Rescue(owner);
    const { name, tickets } = await rescue.view(other.id);
    expect(name).toBe('Alone');
    expect(tickets).toMatchObject([
      { id: kept, title: 'Renamed', description: 'Text', priority: 'high', group: 'g', deleted: false, comments: [{ body: 'A comment' }] },
      { id: trashed, title: 'Trashed', deleted: true, comments: [] },
    ]);
    await expect(rescue.bring(await rescue.view(other.id), 'New', [gone])).rejects.toThrow(/Choose tickets/);
    await expect(rescue.bring(await rescue.view(other.id), 'New', [])).rejects.toThrow(/Choose tickets/);
    await expect(rescue.view('no-such-project')).rejects.toThrow(/not found/);
    const project = await again(owner).open((await rescue.bring(await rescue.view(other.id), 'New', [kept])).id);
    expect(titlesOf(project)).toEqual(['Renamed']);
    const [ticket] = [...project.state.tickets.values()];
    const comments = ticket?.comments.map((comment) => project.text(comment.body, 'comment', comment.id, 'body')) ?? [];
    expect(comments[0]).toMatch(new RegExp(`Nobody could check who wrote this, .*: ticket ${kept}`));
    expect(comments[1]).toMatch(/^Owner, .*\n\nA comment$/);
  });

  it('Rettung mit Anhängen: brings over drafts, screenshots, diagrams and dependencies, names what is missing first, and continues after an interruption', async () => {
    const other = await owner.create('Alone', '', DEFAULT_COLUMNS);
    const base = await other.createTicket({ title: 'Base', column: 'done' });
    const top = await other.createTicket({ title: 'Top', dependsOn: [base] });
    const draft = await saveDraft(other, top, { title: 'Draft', html: '<p>Draft</p>' });
    const target = { ...draft, ticketId: top } as never;
    const png = (width: number): string => PNG.sync.write(new PNG({ width, height: 200 })).toString('base64');
    const kept = await addScreenshot(other, target, { png_base64: png(390), width: 390, height: 200, theme: 'light' });
    const lost = await addScreenshot(other, target, { png_base64: png(1280), width: 1280, height: 200, theme: 'dark' });
    await reviewDraft(other, target, { status: 'needs_changes', findings: 'All fine', screenshotIds: [kept, lost], visuallyInspected: true });
    await approveDraft(other, target);
    const diagram = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', label: 'Open', lane: 'user' }, { id: 'b', type: 'end', label: 'Done', lane: 'user' }], flows: [{ from: 'a', to: 'b' }] };
    await saveDiagram(other, top, { title: 'Flow', diagram });
    const shots = other.state.tickets.get(top)?.drafts[0]?.versions[0]?.screenshots ?? [];
    owner = await server.restore(server.backup(), owner);
    loseList(other.id);
    const { file } = shots.find((shot) => shot.id === lost) as { file: string };
    sqlite().prepare('DELETE FROM e2e_files WHERE hash = ?').run(file);
    fs.rmSync(path.join(owner.store.directory, `projects/${other.id}.files`), { recursive: true });

    const rescue = new Rescue(owner);
    const { tickets } = await rescue.view(other.id);
    const missing = `screenshot ${lost} of the HTML draft "Draft"`;
    expect(tickets).toMatchObject([{ id: base, missing: [] }, { id: top, dependsOn: [base], drafts: [{ title: 'Draft', screenshots: 1 }], diagrams: [{ title: 'Flow' }], missing: [missing] }]);
    await expect(rescue.bring(await rescue.view(other.id), 'New', [base, top])).rejects.toThrow(`${top} "Top": ${missing}`);
    let writes = 0;
    // From here on nothing gets through
    server.tamper = (req, answer): unknown => {
      if (req.method === 'POST' && req.path.endsWith('/entries')) writes++;
      return writes >= 3 ? null : answer;
    };
    await expect(rescue.bring(await rescue.view(other.id), 'New', [base, top], true)).rejects.toThrow();
    server.tamper = undefined;
    const { id: saved } = await new Rescue(again(owner)).bring(await rescue.view(other.id), 'New', [base, top], true);
    const all = (await again(owner).refresh()).filter(({ state }) => state.sealed['name'] !== undefined);
    expect(all.filter((project) => project.text(project.state.sealed['name'], 'project', project.id, 'name') === 'New').map((project) => project.id)).toEqual([saved]);
    const project = all.find((each) => each.id === saved) as Project;
    expect(titlesOf(project)).toEqual(['Base', 'Top']);
    expect(project.state.list?.members.filter(({ computer }) => computer !== true)).toEqual([]);
    const [first, second] = [...project.state.tickets.values()];
    expect(second?.dependsOn).toEqual([first?.id]);
    expect(second?.diagrams).toHaveLength(1);
    const version = second?.drafts[0]?.versions[0];
    expect(version).toMatchObject({ review: null, approvedAt: null });
    expect(version?.screenshots).toHaveLength(1);
    expect(project.content(version?.file as string, second?.id as string, { objectType: 'draft', objectId: second?.drafts[0]?.id as string, field: 'html' }).toString()).toContain('Draft');
    const comments = second?.comments.map((comment) => project.text(comment.body, 'comment', comment.id, 'body')).join('\n') ?? '';
    for (const part of [`Not brought over: ${missing}`, 'Review by', 'All fine', 'does not count here']) expect(comments).toContain(part);
  });

  it('Spätere Mitgliederliste fehlt überall: the owner accepts the shorter history, and later content can be brought into a new project', async () => {
    await add(owner, 'Before');
    const backup = server.backup();
    await (await owner.open(id)).setMembers([]);
    const later = await add(owner, 'After the list');
    owner = await server.restore(backup, owner);
    // The owner was the only one with it, and that copy is damaged
    const count = server.service.e2e.stateOf(id)?.head.seq ?? 0;
    const local = owner.store.entries(id);
    const damaged = local.map(({ entry, contents }, index) => ({ entry, contents: index > count - 1 && entry.changes.some(({ kind }) => kind === 'members.update') ? contents.map(() => null) : contents }));
    fs.writeFileSync(copyOf(owner), damaged.map((each) => `${JSON.stringify(each)}\n`).join(''));
    const found = await projectOf();
    fs.writeFileSync(copyOf(owner), damaged.slice(0, count).map((each) => `${JSON.stringify(each)}\n`).join(''));
    expect(found.gaps).toHaveLength(1);
    await expect(close()).rejects.toThrow();
    const { tickets } = await new Rescue(owner).view(id);
    expect(tickets.map((ticket) => ticket.id)).toEqual([later]);
    await close({ acceptGaps: true });
    expect(await titles(owner)).toEqual(['Before']);
  });

  it('Zwei freigegebene Ziele: the owner sees both and chooses one', async () => {
    const { source, target: first } = await start();
    await first.addTakenOver([{ kind: 'takeover.release', objectId: first.id }]);
    // The server forgets the first one, and the owner takes the project over again
    const backup = server.backup();
    owner = await server.restore(backup, owner);
    for (const table of ['e2e_contents', 'e2e_entries', 'e2e_wrapped_keys', 'e2e_restores']) sqlite().prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(first.id);
    sqlite().prepare('DELETE FROM e2e_projects WHERE id = ?').run(first.id);
    server.replace(server.backup());
    const second = await owner.create('Again', '', DEFAULT_COLUMNS, [], { source, origin: '{}' });
    await second.addTakenOver([{ kind: 'takeover.release', objectId: second.id }]);
    const { targets } = await viewOf();
    expect(targets).toEqual([{ source, name: 'Old', candidates: expect.arrayContaining([first.id, second.id]) as unknown }]);
    expect(isWritable(source)).toBe(false);
    await restore().chooseTarget(source, second.id);
    expect((await viewOf()).targets).toEqual([]);
    expect(server.service.getProject(source).takenOver?.projectId).toBe(second.id);
    const closeAll = async (): Promise<void> => {
      await again(owner).refresh().catch(() => undefined);
      for (const project of (await viewOf()).projects) if (project.open && project.head !== null) await restore().close(project.id, { head: project.head });
      await again(owner).refresh();
    };
    await closeAll();
    await (await again(owner).open(first.id)).createTicket({ title: 'The other one can still be written' });
    // The choice is signed, so it also holds after one more backup
    owner = await server.restore(backup, owner);
    await closeAll();
    expect((await viewOf()).targets).toEqual([]);
    expect(server.service.getProject(source).takenOver?.projectId).toBe(second.id);
  });
});
