import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { PNG } from 'pngjs';
import type { TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { Project as OldProject } from '../../src/types.js';
import { diagramVersions, draftView } from '../src/attachment-view.js';
import type { Project, Workspace } from '../src/project.js';
import { TakeOver } from '../src/take-over.js';
import { TakeOverRuns } from '../src/take-over-runs.js';
import { commentViews, deletedTicketViews, projectView, ticketViews } from '../src/view.js';
import { ADMIN_KEY, answering, TestServer } from './server.js';

const png = (width: number): string => PNG.sync.write(new PNG({ width, height: 200 })).toString('base64');
const FLOW = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', label: 'Go', lane: 'user' }, { id: 'b', type: 'end', label: 'End', lane: 'user' }], flows: [{ from: 'a', to: 'b' }] };

let server: TestServer;
let owner: Workspace;
let old: OldProject;
let shown: string[];
let hermes: string;
let ids: Record<'one' | 'two' | 'draft' | 'flow', string>;

const taken = async (): Promise<Project> => (await owner.refresh()).find(({ state }) => state.takeover?.source === old.id) as Project;
/** Answers the questions with a choice in this order. Everything else gets a yes. */
const remove = (choices: string[] = [], no?: RegExp, key = (): Promise<string> => Promise.resolve(ADMIN_KEY)): Promise<void> => {
  const dialog = answering(shown, no);
  return new TakeOver(owner, old.id, { ...dialog, choose: async (question, options): Promise<string> => {
    await dialog.choose(question, options);
    const next = choices.shift();
    if (next === undefined || !options.some(({ id }) => id === next)) throw new Error(`Not expected: ${question.text}`);
    return next;
  } }).deleteSource(key);
};
const isThere = (): boolean => server.db.getProject(old.id) !== undefined;
/** A restored backup has ended the write protection, and somebody has worked in the old project. */
const work = (change: () => void): void => {
  const protection = vi.spyOn(server.service.e2e, 'takeoverOf').mockReturnValue(undefined);
  change();
  protection.mockRestore();
};
const saved = async (): Promise<Project> => {
  const found = (await owner.refresh()).filter(({ state }) => state.takeover === null && state.deleted === null);
  expect(found).toHaveLength(1);
  return found[0] as Project;
};
const said = (): string => shown.join('\n');

beforeEach(async () => {
  shown = [];
  server = await new TestServer().start();
  owner = await server.owner();
  const { service } = server;
  const known = await owner.create('Known agents', '', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  hermes = (await server.agent(owner, 'Hermes', [known.id])).identity.agentId ?? '';
  await known.delete();
  old = service.createProject('Old project', 'About');
  const one = service.createTicket(old.id, 'One', 'Text', undefined, hermes).id;
  const two = service.createTicket(old.id, 'Two').id;
  service.assignTicket(old.id, one, hermes);
  service.createComment(old.id, one, hermes, 'First');
  const draft = service.htmlDrafts.save(old.id, one, 'Screen', '<p>one</p>', hermes).id;
  service.htmlDrafts.screenshot(old.id, one, draft, 1, { png_base64: png(390), width: 390, height: 200, theme: 'light' }, hermes);
  const flow = service.processDiagrams.save(old.id, one, 'Flow', FLOW, hermes).id;
  ids = { one, two, draft, flow };
  await new TakeOver(owner, old.id, answering(shown)).run();
  shown = [];
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

describe('deleting the old project', () => {
  it('asks nothing more if it is what was taken over, whatever happened in the new one', async () => {
    const project = await taken();
    const { id } = ticketViews(project).find(({ title }) => title === 'One') ?? { id: '' };
    await project.updateTicket(id, { title: 'Renamed', assignee: null });
    await project.addComment(id, 'New work');
    await project.setMembers([]);
    await remove();
    expect(said()).not.toContain('What should happen');
    expect(isThere()).toBe(false);
  });

  it('names a change that only the history shows', async () => {
    work(() => {
      server.service.updateTicket(old.id, ids.two, { priority: 'low' });
      server.service.updateTicket(old.id, ids.two, { priority: 'medium' });
    });
    await remove(['stop']);
    expect(said()).toMatch(/Changed: ticket \S+ "Two": history/);
  });

  it('names other data about a screenshot or a deletion, also if the content is the same', async () => {
    const { service } = server;
    old = service.createProject('With a deleted ticket');
    const ticket = service.createTicket(old.id, 'With a draft').id;
    const draft = service.htmlDrafts.save(old.id, ticket, 'Screen', '<p>one</p>', hermes).id;
    service.htmlDrafts.screenshot(old.id, ticket, draft, 1, { png_base64: png(390), width: 390, height: 200, theme: 'light' }, hermes);
    service.deleteTicket(old.id, service.createTicket(old.id, 'Gone').id);
    await new TakeOver(owner, old.id, answering(shown)).run();
    server.tamper = (req, answer): unknown => {
      if (req.method !== 'GET' || !req.originalUrl.startsWith('/api/e2e/takeovers/')) return answer;
      for (const { drafts, deletion } of (answer as Partial<TakeoverSource>).tickets ?? []) {
        if (deletion !== null) Object.assign(deletion, { time: '2020-01-01 00:00:00' });
        for (const { screenshots } of drafts) for (const shot of screenshots) Object.assign(shot, { theme: 'dark' });
      }
      return answer;
    };
    shown = [];
    await remove(['stop']);
    expect(said()).toMatch(/New or changed: screenshot of the HTML draft "Screen"/);
    expect(said()).toMatch(/Changed: ticket \S+ "Gone": deletion/);
  });

  it('names each new or changed thing, and deletes nothing before the owner has decided', async () => {
    const { service } = server;
    work(() => {
      service.createTicket(old.id, 'Three');
      service.updateTicket(old.id, ids.one, { title: 'One!', description: 'Other', priority: 'high' });
      service.unassignTicket(old.id, ids.one);
      service.createComment(old.id, ids.one, hermes, 'Second');
      const { id } = service.htmlDrafts.save(old.id, ids.one, 'Screen', '<p>two</p>', hermes, ids.draft, 1);
      service.htmlDrafts.screenshot(old.id, ids.one, id, 2, { png_base64: png(1280), width: 1280, height: 200, theme: 'dark' }, hermes);
      service.processDiagrams.save(old.id, ids.one, 'Flow 2', FLOW, hermes, ids.flow, 1);
      service.htmlDrafts.save(old.id, ids.two, 'Another', '<p>x</p>', hermes);
      service.processDiagrams.save(old.id, ids.two, 'Another flow', FLOW, hermes);
      service.deleteTicket(old.id, ids.two);
      service.updateProject(old.id, { name: 'New name', description: 'New text', columns: [...old.columns, { id: 'late', title: 'Late' }] });
    });
    await remove(['stop']);
    const text = said();
    for (const line of [
      /New: ticket \S+ "Three"/, /Changed: ticket \S+ "One!": title, description, priority, assignee/, /New: comment by Hermes of .* at ticket \S+ "One!"/, /HTML draft "Screen", version 2, at ticket \S+ "One!"/,
      /screenshot of the HTML draft "Screen" at ticket \S+ "One!"/, /process diagram "Flow 2", version 2/, /HTML draft "Another", version 1, at ticket \S+ "Two"/, /process diagram "Another flow"/, /"Two": deletion/,
      /name of the project, now "New name"/, /Changed: the description/, /columns or their instructions, now .*Late/,
    ]) expect(text).toMatch(line);
    expect(text.match(/New: comment/g)).toHaveLength(1);
    expect(shown.at(-1)).toBe('Nothing was deleted.');
    // Giving up needs a second yes
    await remove(['give-up'], /Give this up/);
    expect(isThere()).toBe(true);
    await remove(['give-up']);
    expect(isThere()).toBe(false);
  });

  it('names content that no encrypted project could hold, which can only be given up', async () => {
    server.tamper = (req, answer): unknown => {
      if (req.method === 'GET' && req.originalUrl.startsWith('/api/e2e/takeovers/')) Object.assign((answer as Partial<TakeoverSource>).tickets?.[0] ?? {}, { description: 'Half a character: \ud800' });
      return answer;
    };
    await expect(remove(['save'])).rejects.toThrow(/cannot be saved in an encrypted project/);
    expect(said()).toContain('"One" now has content that is not valid');
    await remove(['give-up']);
    expect(isThere()).toBe(false);
  });

  it('saves the affected tickets completely where the owner can go on, and only then deletes', async () => {
    const { service } = server;
    let three = '';
    let gone = '';
    work(() => {
      const base = service.createTicket(old.id, 'Base', '', 'done').id;
      three = service.createTicket(old.id, 'Three', 'Text', 'in_progress', hermes, 'web', null, [base]).id;
      service.assignTicket(old.id, three, hermes);
      // Reopening breaks the rule for dependencies
      service.moveTicket(old.id, base, 'backlog');
      service.updateTicket(old.id, ids.two, { dependsOn: [ids.one] });
      service.createComment(old.id, three, hermes, 'Please keep');
      const draft = service.htmlDrafts.save(old.id, three, 'Late', '<p>late</p>', hermes).id;
      service.htmlDrafts.screenshot(old.id, three, draft, 1, { png_base64: png(390), width: 390, height: 200, theme: 'light' }, hermes);
      const shot = service.htmlDrafts.get(old.id, three, draft, 1).screenshots[0]?.id ?? '';
      service.htmlDrafts.review(old.id, three, draft, 1, 'needs_changes', 'Button is cut off', [shot], true, hermes);
      service.htmlDrafts.approve(old.id, three, draft, 1);
      service.processDiagrams.save(old.id, three, 'Late flow', FLOW, hermes);
      gone = service.createTicket(old.id, 'Deleted late').id;
      service.deleteTicket(old.id, gone);
    });
    await remove(['save'], /Delete the old project for good/);
    expect(isThere()).toBe(true);
    const project = await saved();
    expect(projectView(project)).toMatchObject({ name: 'Old project (2)', description: 'About' });
    expect(said()).toContain(project.id);
    // Whoever was in the old or the new project gets no access by itself
    expect(project.state.members).toEqual([]);
    expect(said()).toContain('Only you have access to it');
    const tickets = Object.fromEntries(ticketViews(project).map((ticket) => [ticket.title, ticket]));
    expect(Object.keys(tickets).sort()).toEqual(['Base', 'Three', 'Two']);
    expect(tickets['Two']?.dependsOn).toEqual([]);
    expect(tickets['Three']).toMatchObject({ description: 'Text', group: 'web', assigneeId: null, column: projectView(project).columns[0]?.id, dependsOn: [tickets['Base']?.id] });
    expect(deletedTicketViews(project)).toMatchObject([{ title: 'Deleted late' }]);
    const ticket = project.requireTicket(tickets['Three']?.id ?? '');
    const comments = commentViews(project, ticket).map(({ body }) => body).join('\n');
    for (const text of [/Created by Hermes on/, /Was assigned to Hermes/, /^Hermes, .* UTC:$/m, /Please keep/, /^"Late": Hermes/m, /Review by Hermes on .* UTC: needs_changes\n\nButton is cut off/, /Approved on .* UTC.*does not count/, /^"Late flow": Hermes/m]) expect(comments).toMatch(text);
    const view = draftView(project, ticket, ticket.drafts[0] as never, 1, { previews: { pathOf: () => '/draft/x' } as never, origin: '' }, true);
    expect(view).toMatchObject({ html: '<p>late</p>', screenshots: [{ width: 390 }] });
    expect(diagramVersions(project, ticket, ticket.diagrams[0] as never)).toMatchObject([{ title: 'Late flow', nodes: [{ id: 'a' }, { id: 'b' }] }]);

    // Work can go on there, and a second attempt adds nothing
    await project.addComment(ticket.id, 'Go on');
    const before = project.state.head.seq;
    await remove(['save']);
    expect((await saved()).state.head.seq).toBe(before);
    expect(isThere()).toBe(false);
  });

  it('keeps the rule for dependencies along a whole chain', async () => {
    const { service } = server;
    work(() => {
      const [c, b] = [service.createTicket(old.id, 'C', '', 'done').id, service.createTicket(old.id, 'B', '', 'done').id];
      service.updateTicket(old.id, b, { dependsOn: [c] });
      service.createTicket(old.id, 'A', '', 'in_progress', hermes, undefined, null, [b]);
      service.moveTicket(old.id, c, 'concept_backlog');
    });
    await remove(['save']);
    const first = projectView(await saved()).columns[0]?.id;
    expect(ticketViews(await saved()).map(({ title, column }) => [title, column]).sort()).toEqual([['A', first], ['B', first], ['C', first]]);
    expect(isThere()).toBe(false);
  });

  it('continues a saving that was interrupted, and begins a new one if some of it was deleted for good', async () => {
    work(() => { for (let number = 0; number < 12; number++) server.service.createTicket(old.id, `Late ${String(number)}`); });
    const append = server.service.e2e.append.bind(server.service.e2e);
    let count = 0;
    const broken = vi.spyOn(server.service.e2e, 'append').mockImplementation((...args) => {
      if (++count === 3) throw new Error('Disk full');
      return append(...args);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(remove(['save'])).rejects.toThrow();
    expect(isThere()).toBe(true);
    broken.mockRestore();
    const project = await saved();
    expect(ticketViews(project).length).toBeLessThan(12);
    await remove(['save'], /Delete the old project for good/);
    expect(ticketViews(await saved())).toHaveLength(12);

    // Deleted for good there: then it is not saved any more
    const { id } = ticketViews(project)[0] ?? { id: '' };
    await project.deleteTicket(id);
    await project.purgeTicket(id, project.state.tickets.get(id)?.deleted ?? { seq: 0, hash: '' });
    await remove(['save']);
    expect(isThere()).toBe(false);
    expect((await owner.refresh()).filter(({ state }) => state.takeover === null && state.deleted === null).map((each) => ticketViews(each).length).sort()).toEqual([11, 12]);
  });

  it('stops if somebody changes the old project while the owner decides', async () => {
    const late = async (): Promise<string> => { work(() => { server.service.createComment(old.id, ids.one, hermes, 'Late'); }); return Promise.resolve(ADMIN_KEY); };
    await expect(remove([], undefined, late)).rejects.toThrow(/changed since the comparison/);
    expect(isThere()).toBe(true);
    await remove(['give-up']);
    expect(said()).toContain('New: comment by Hermes');
  });

  it('compares again when a restored backup brings it back after the deletion', async () => {
    const { service } = server;
    // The state after such a restore: the decision is in the chain, and the old project is there with new work
    const project = await taken();
    const deletion = vi.spyOn(server.db, 'deleteProject').mockReturnValue(undefined as never);
    await remove();
    deletion.mockRestore();
    expect(project.state.takeover?.sourceDeleted).toBe(true);
    expect(isThere()).toBe(true);
    work(() => { service.createTicket(old.id, 'After the restore'); });
    await remove(['stop']);
    expect(said()).toContain('"After the restore"');
    expect(isThere()).toBe(true);
    await remove(['save']);
    expect(isThere()).toBe(false);
    expect(ticketViews(await saved())).toMatchObject([{ title: 'After the restore' }]);
    // Nothing left to compare
    await remove();
    expect(shown.at(-1)).toBe('Deleted for good.');
  });

  it('passes on every other failure to read it', async () => {
    server.tamper = (req: Request, answer): unknown => { if (req.originalUrl.startsWith('/api/e2e/takeovers/')) server.cut(); return answer; };
    await expect(remove()).rejects.toThrow();
    server.tamper = undefined;
    expect(isThere()).toBe(true);
  });
});

describe('content that is gone in the new project', () => {
  it('names a ticket that was deleted for good there as not comparable', async () => {
    const project = await taken();
    const { id } = ticketViews(project).find(({ title }) => title === 'One') ?? { id: '' };
    await project.deleteTicket(id);
    await project.purgeTicket(id, project.state.tickets.get(id)?.deleted ?? { seq: 0, hash: '' });
    await remove(['save']);
    expect(said()).toMatch(/Not comparable any more.*"One"/);
    expect(said()).not.toContain('"Two"');
    expect(ticketViews(await saved())).toMatchObject([{ title: 'One', commentCount: 5 }]);
    expect(isThere()).toBe(false);
  });

  it('still lets the owner delete the archive after the whole project, and decide about each ticket', async () => {
    const project = await taken();
    await project.delete();
    await project.purge(project.state.deleted ?? { seq: 0, hash: '' });
    const runs = new TakeOverRuns(() => undefined, () => Promise.resolve());
    expect(runs.view(old.id)).toBeNull();
    // Another computer of the owner knows it from the server only
    owner = await server.owner();
    await remove(['each', 'save', 'give-up'], /Give this up/);
    expect(said()).toContain('was already deleted for good');
    expect(said()).toMatch(/Not comparable any more: name/);
    expect(said()).toMatch(/You give up: \S+ "Two"$/m);
    expect(isThere()).toBe(true);
    expect(ticketViews(await saved())).toMatchObject([{ title: 'One' }]);

    const purged = owner.purged.find(({ id }) => id === project.id) as Project;
    await expect(purged.restore()).rejects.toThrow(/removed for good/);
    await expect(purged.setMembers([])).rejects.toThrow(/removed for good/);
    await remove(['each', 'give-up', 'give-up']);
    expect(isThere()).toBe(false);
    expect(purged.state).toMatchObject({ purged: true, takeover: { status: 'released', sourceDeleted: true } });
    expect(purged.entries.at(-1)).toMatchObject({ blocks: [], admin: { takeover: { step: 'delete-source', source: old.id } } });
  });
});
