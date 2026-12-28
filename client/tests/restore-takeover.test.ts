import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileHashOf, type DraftVersion } from '../../src/e2e/attachments.js';
import type { ChainChange } from '../../src/e2e/chain.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { pngOf } from '../src/attachment-view.js';
import { addScreenshot, saveDraft } from '../src/attachments.js';
import { MessageError } from '../src/message.js';
import { Invitation, pairAgent } from '../src/pairing.js';
import { TamperError, Workspace, type Project } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { Restore, type ReviewedHead } from '../src/restore.js';
import { TakeOver } from '../src/take-over.js';
import { ticketViews } from '../src/view.js';
import { answering, TestServer } from './server.js';

// Several computers with real keys, next to all other tests
vi.setConfig({ testTimeout: 60_000 });

/** Takeovers of a readable project with a backup in between. */
let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let source: string;
let ticket: string;
let shown: string[];

beforeEach(async () => {
  shown = [];
  server = await new TestServer().start();
  owner = await server.owner();
  const known = await owner.create('Known agents', '', DEFAULT_COLUMNS);
  hermes = await server.agent(owner, 'Hermes', [known.id]);
  source = server.service.createProject('Old').id;
  ticket = server.service.createTicket(source, 'Readable').id;
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

const again = (workspace: Workspace): Workspace => new Workspace(workspace.store.requireIdentity(), workspace.store);
const takeOver = (): TakeOver => new TakeOver(again(owner), source, answering(shown));
const targetOf = async (): Promise<Project> => (await again(owner).refresh()).find(({ state }) => state.takeover?.source === source) as Project;
const titles = (project: Project): string[] => ticketViews(project).map(({ title }) => title).sort();
const isWritable = (): boolean => { try { server.service.createTicket(source, 'More'); return true; } catch { return false; } };
/** Everything is written, but not released. */
const interrupt = async (): Promise<Project> => {
  await new TakeOver(again(owner), source, answering(shown, /^Release/)).run();
  const target = await targetOf();
  expect(target.state.takeover?.status).toBe('running');
  return target;
};
const closeAll = async (): Promise<void> => {
  for (const { id, head, open } of (await new Restore(owner).view()).projects) if (open) await new Restore(owner).close(id, { head: head as ReviewedHead });
};
const pairAgain = async (projects: string[]): Promise<void> => {
  const invitation = new Invitation(again(owner), { id: hermes.identity.agentId as string, name: 'Hermes' }, projects);
  await invitation.start();
  const paired = pairAgent(hermes.store, invitation.code, () => undefined, 10);
  paired.catch(() => undefined);
  await expect.poll(() => invitation.check()).not.toBeNull();
  await invitation.approve();
  hermes = new Workspace(await paired, hermes.store);
};

describe('a takeover across a restored backup', () => {
  it('Backup mitten in einer Übernahme: agents cannot write, continuing is refused, and after rejecting it starts again', async () => {
    const first = await interrupt();
    owner = await server.restore(server.backup(), owner);
    await expect(takeOver().run()).rejects.toThrow();
    await closeAll();
    const other = (await again(owner).refresh()).find(({ state }) => state.takeover === null) as Project;
    await pairAgain([first.id, other.id]);
    expect((await targetOf()).state.list?.members.map(({ agentId }) => agentId)).toContain(hermes.identity.agentId);
    await (await again(hermes).open(other.id)).createTicket({ title: 'Works elsewhere' });
    await expect((await again(hermes).open(first.id)).createTicket({ title: 'Too early' })).rejects.toThrow(/taken over/);
    expect(isWritable()).toBe(false);
    const { seq } = (await targetOf()).state.head;
    await expect(takeOver().run()).rejects.toThrow(MessageError);
    expect((await targetOf()).state.head.seq).toBe(seq);
    await takeOver().reject();
    expect(isWritable()).toBe(true);
    await takeOver().run();
    const second = (await again(owner).refresh()).find(({ id, state }) => state.takeover?.source === source && id !== first.id) as Project;
    expect(second.state.takeover?.status).toBe('released');
    expect(titles(second)).toEqual(['More', 'Readable']);
  });

  it('Freigabe nach dem Backup: comes back with the ticket of an agent, and cannot be rejected', async () => {
    const target = await interrupt();
    const backup = server.backup();
    await takeOver().run();
    await (await targetOf()).setMembers([...(await targetOf()).state.list?.members.filter(({ agentId }) => agentId !== hermes.identity.agentId) ?? [], { agentId: hermes.identity.agentId as string, name: 'Hermes', keys: hermes.identity.keys.publicKeys }]);
    const project = await again(hermes).open(target.id);
    const created = await project.createTicket({ title: 'New work', dependsOn: [ticketViews(project)[0]?.id as string] });
    await project.addComment(created, 'Comment');
    owner = await server.restore(backup, owner);
    // Only the agent has the newest entries
    await pairAgain([target.id]);
    await hermes.refresh().catch(() => undefined);
    await closeAll();
    const back = await targetOf();
    expect(back.state.takeover).toEqual({ source, status: 'released' });
    expect(titles(back)).toEqual(['New work', 'Readable']);
    expect(back.state.tickets.get(created)?.comments).toHaveLength(1);
    expect(isWritable()).toBe(false);
    await expect(takeOver().reject()).rejects.toThrow();
    await back.createTicket({ title: 'Goes on' });
  });

  it.each([true, false])('Kürzeren Verlauf anerkannt und verworfen: the work of the returning agent can be brought into a new project (with the screenshot: %s)', async (hasShot) => {
    await interrupt();
    const target = await targetOf();
    const backup = server.backup();
    await takeOver().run();
    const members = (await targetOf()).state.list?.members ?? [];
    if (!members.some(({ agentId }) => agentId === hermes.identity.agentId)) await (await targetOf()).setMembers([...members, { agentId: hermes.identity.agentId as string, name: 'Hermes', keys: hermes.identity.keys.publicKeys }]);
    const project = await again(hermes).open(target.id);
    const base = await project.createTicket({ title: 'Comes first' });
    const created = await project.createTicket({ title: 'New work', dependsOn: [base] });
    await project.addComment(created, 'Comment');
    const draft = await saveDraft(project, created, { title: 'Screen', html: '<p>x</p>' });
    const image = PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64');
    await addScreenshot(project, { ticketId: created, id: draft.id, version: 1 }, { png_base64: image, width: 390, height: 200, theme: 'light' });
    const shot = fileHashOf(hermes.store.entries(target.id).flatMap(({ entry }) => entry.changes).find(({ kind }) => kind === 'draft.screenshot') as ChainChange) as string;
    const file = path.join(hermes.store.directory, 'projects', `${target.id}.files`, created, `${shot}.json`);
    expect(fs.existsSync(file)).toBe(true);
    if (!hasShot) fs.rmSync(file);
    await server.agent(again(owner), 'Iris', [target.id]);
    expect((await targetOf()).state.list?.members.map(({ name }) => name)).toContain('Iris');
    const length = server.db.e2e.entries(target.id, 0, 200).length;
    owner = await server.restore(backup, owner);
    const kept = server.db.e2e.entries(target.id, 0, 200).length;
    expect(kept).toBeLessThan(length);
    // Only the agent has what came after the backup, also of the files
    owner.store.shorten(target.id, kept, () => undefined);
    fs.rmSync(path.join(owner.store.directory, 'projects', `${target.id}.files`, created), { recursive: true, force: true });
    await closeAll();
    shown = [];
    await takeOver().reject();
    expect(shown.join('\n')).toMatch(/not set up again/);
    // He was a member in the backup already. Nobody here knows who came later
    expect(shown.join('\n')).toMatch(/are not set up again: Hermes$/m);
    expect(shown.join('\n')).not.toContain('Iris');
    expect(isWritable()).toBe(true);
    // He is no member any more, but says that he has a copy
    await pairAgain([]);
    await hermes.refresh().catch(() => undefined);
    const agent = (await new Restore(owner).view()).agents.find(({ name }) => name === 'Hermes');
    expect(agent?.claims).toContain(target.id);
    await new Restore(owner).grant(agent?.id as string, [target.id]);
    await again(hermes).refresh().catch(() => undefined);
    expect((await targetOf()).state.takeover?.status).toBe('rejected');
    const rescue = new Rescue(owner);
    const { tickets } = await rescue.view(target.id);
    expect(tickets).toMatchObject([{ title: 'Readable' }, { id: base, title: 'Comes first' }, { id: created, title: 'New work', comments: [{ body: 'Comment' }], missing: hasShot ? [] : [expect.stringContaining('screenshot')] }]);
    if (!hasShot) await expect(rescue.bring(await rescue.view(target.id), 'Rescued', [base, created])).rejects.toThrow(/screenshot/);
    const rescued = await rescue.bring(await rescue.view(target.id), 'Rescued', [base, created], !hasShot);
    expect(titles(rescued)).toEqual(['Comes first', 'New work']);
    const [before, after] = ['Comes first', 'New work'].map((title) => ticketViews(rescued).find((each) => each.title === title)?.id as string) as [string, string];
    const saved = rescued.state.tickets.get(after);
    expect(saved?.dependsOn).toEqual([before]);
    expect(saved?.comments.map(({ id, body }) => rescued.text(body, 'comment', id, 'body')).join('\n')).toContain('Comment');
    const [version] = [...saved?.drafts.values() ?? []].flatMap(({ versions }) => versions);
    expect(version?.screenshots).toHaveLength(hasShot ? 1 : 0);
    if (hasShot) expect(pngOf(rescued, after, version as DraftVersion, version?.screenshots[0]?.id as string)?.toString('base64')).toBe(image);
    await rescued.createTicket({ title: 'Writable' });
    expect((await targetOf()).state.takeover?.status).toBe('rejected');
  });

  it('Verworfenes Projekt vor der Rückkehr endgültig gelöscht: the agent removes his copy, and nothing is left to rescue', async () => {
    const target = await interrupt();
    const backup = server.backup();
    await takeOver().run();
    const members = (await targetOf()).state.list?.members.filter(({ agentId }) => agentId !== hermes.identity.agentId) ?? [];
    await (await targetOf()).setMembers([...members, { agentId: hermes.identity.agentId as string, name: 'Hermes', keys: hermes.identity.keys.publicKeys }]);
    await (await again(hermes).open(target.id)).createTicket({ title: 'New work' });
    owner = await server.restore(backup, owner);
    owner.store.shorten(target.id, server.db.e2e.entries(target.id, 0, 200).length, () => undefined);
    await closeAll();
    await takeOver().reject();
    const rejected = await targetOf();
    await rejected.purge(rejected.state.deleted as { seq: number; hash: string });
    await pairAgain([]);
    await hermes.refresh().catch(() => undefined);
    await new Restore(owner).grant(hermes.identity.agentId as string, [target.id]);
    await again(hermes).refresh().catch(() => undefined);
    const { store } = hermes;
    const left = [...store.entries(target.id), ...store.read(`projects/${target.id}.aside.json`) as ReturnType<typeof store.entries>];
    expect(left.length).toBeGreaterThan(0);
    expect(left.flatMap(({ contents }) => contents).filter((content) => content?.sealed !== undefined)).toEqual([]);
    expect((await new Rescue(owner).view(target.id)).tickets).toEqual([]);
  });

  it('Kommentar nur im neuen Projekt: is named before rejecting, and can be brought into another one', async () => {
    const backup = server.backup();
    server.service.createComment(source, ticket, hermes.identity.agentId as string, 'Written after the backup');
    const { id } = await interrupt();
    owner = await server.restore(backup, owner);
    await closeAll();
    expect((await targetOf()).state.takeover).toMatchObject({ status: 'running', interrupted: true });
    shown = [];
    await takeOver().reject();
    expect(shown.join('\n')).toMatch(/differs in: comments/);
    const [found] = (await new Rescue(owner).view(id)).tickets;
    expect(found).toMatchObject({ title: 'Readable', comments: [{ body: 'Written after the backup' }] });
  });

  it('Altes Projekt nach dem Backup nicht vergleichbar: says so, and can still be rejected', async () => {
    await interrupt();
    owner = await server.restore(server.backup(), owner);
    await closeAll();
    server.tamper = (req, answer): unknown => (req.originalUrl.startsWith(`/api/e2e/takeovers/${source}`) ? { broken: true } : answer);
    shown = [];
    await takeOver().reject();
    expect(shown.join('\n')).toMatch(/cannot be compared/);
  });

  it('Zurückgekehrter Server ohne Abschluss: a takeover released before is an alarm', async () => {
    await interrupt();
    const backup = server.backup();
    await takeOver().run();
    const { id } = await targetOf();
    server.replace(backup);
    await expect(again(owner).open(id)).rejects.toThrow(TamperError);
  });
});
