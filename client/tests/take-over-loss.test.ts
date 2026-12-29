import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORIGIN } from '../../src/e2e/board.js';
import { E2eError } from '../../src/e2e/encoding.js';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { Project as OldProject } from '../../src/types.js';
import { onlyThere, purgeProject } from '../src/only-there.js';
import { LOST, Project, Workspace } from '../src/project.js';
import type { Read } from '../src/reading.js';
import { Rescue } from '../src/rescue.js';
import { saveCopy, type CopySource } from '../src/save-copy.js';
import { TakeOver } from '../src/take-over.js';
import { blockers, TakeoverPlan } from '../src/take-over-plan.js';
import { listSources } from '../src/take-over-runs.js';
import { commentViews, ticketViews } from '../src/view.js';
import { ADMIN_KEY, answering, TestServer } from './server.js';

vi.setConfig({ testTimeout: 60_000 });

/** Nothing of a takeover may disappear without the owner knowing. */
const png = (width: number): string => PNG.sync.write(new PNG({ width, height: 200 })).toString('base64');
const SHOT = { png_base64: png(390), width: 390, height: 200, theme: 'light' } as const;
const FLOW = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', label: 'Go', lane: 'user' }, { id: 'b', type: 'end', label: 'End', lane: 'user' }], flows: [{ from: 'a', to: 'b' }] };

let server: TestServer;
let owner: Workspace;
let old: OldProject;
let shown: string[];
let hermes: string;
let ids: Record<'one' | 'two' | 'comment' | 'draft', string>;

const again = (): Workspace => new Workspace(owner.store.requireIdentity(), owner.store);
const run = (no?: RegExp): Promise<void> => new TakeOver(again(), old.id, answering(shown, no)).run();
const taken = async (workspace = owner): Promise<Project> => (await workspace.refresh()).find(({ state }) => state.takeover?.source === old.id) as Project;
const isThere = (): boolean => server.db.getProject(old.id) !== undefined;
const said = (): string => shown.join('\n');
/** `choice`: what happens to everything that differs. `key` runs while the owner looks for the admin key. */
const remove = (choice?: string, key: () => Promise<void> | void = (): void => undefined, no?: RegExp): Promise<void> => {
  const dialog = answering(shown, no);
  return new TakeOver(owner, old.id, { ...dialog, choose: async (question, options): Promise<string> => {
    await dialog.choose(question, options);
    if (choice === undefined) throw new Error(`Not expected: ${question.text}`);
    return choice;
  } }).deleteSource(async () => { await key(); return ADMIN_KEY; });
};
/** Changes what the server shows of the old project. */
const showing = (change: (source: TakeoverSource) => void): void => {
  server.tamper = (req, answer): unknown => {
    if (req.method === 'GET' && new RegExp(`/takeovers/${old.id}(\\?|$)`).test(req.originalUrl)) change(answer as TakeoverSource);
    return answer;
  };
};
const ticketIn = (source: TakeoverSource, id: string): { -readonly [K in keyof SourceTicket]: SourceTicket[K] } | undefined => source.tickets.find((ticket) => ticket.id === id);
/** A restored backup has ended the write protection, and somebody has worked in the old project. */
const work = (change: () => void): void => {
  const protection = vi.spyOn(server.service.e2e, 'takeoverOf').mockReturnValue(undefined);
  change();
  protection.mockRestore();
};
const copyOf = (project: Project, title: string): string => ticketViews(project).find((ticket) => ticket.title === title)?.id ?? '';
const purge = async (project: Project, id: string): Promise<void> => {
  await project.deleteTicket(id);
  await project.purgeTicket(id, project.state.tickets.get(id)?.deleted ?? { seq: 0, hash: '' });
};

beforeEach(async () => {
  shown = [];
  server = await new TestServer().start();
  owner = await server.owner();
  const { service } = server;
  const known = await owner.create('Known agents', '', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  hermes = (await server.agent(owner, 'Hermes', [known.id])).identity.agentId ?? '';
  old = service.createProject('Old project', 'About');
  const one = service.createTicket(old.id, 'One', 'Text', undefined, hermes).id;
  const two = service.createTicket(old.id, 'Two').id;
  const comment = service.createComment(old.id, one, hermes, 'First').id;
  const draft = service.htmlDrafts.save(old.id, one, 'Screen', '<p>one</p>', hermes).id;
  service.htmlDrafts.screenshot(old.id, one, draft, 1, SHOT, hermes);
  ids = { one, two, comment, draft };
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

describe('deleting the old project', () => {
  it('notices what another computer has removed for good in the new one while the owner was asked', async () => {
    await run();
    const other = again();
    const target = await taken(other);
    await expect(remove(undefined, () => purge(target, copyOf(target, 'One')))).rejects.toThrow(/changed since the comparison/);
    expect(isThere()).toBe(true);
    await remove('stop');
    expect(said()).toMatch(/Not comparable any more.*"One"/);
  });

  it('goes on without a new question if the change in the meantime takes nothing away', async () => {
    await run();
    const target = await taken(again());
    await remove(undefined, async () => { await target.createTicket({ title: 'Work goes on' }); });
    expect(isThere()).toBe(false);
  });

  it('is bound to the state that was compared, also when it was decided long ago', async () => {
    await run();
    const target = await taken(again());
    const deletion = vi.spyOn(server.db, 'deleteProject').mockReturnValue(undefined as never);
    await remove();
    deletion.mockRestore();
    expect(isThere()).toBe(true);
    const mine = await taken();
    const seen = mine.state.head;
    await target.sync();
    await purge(target, copyOf(target, 'One'));
    await expect(mine.deleteSource(ADMIN_KEY, seen)).rejects.toThrow(/changed/);
    // Also if the client has not noticed it: the server compares as well
    await expect(owner.api.call('DELETE', `/takeovers/${old.id}`, { project_id: mine.id, head: seen.hash }, { 'X-Admin-Key': ADMIN_KEY })).rejects.toThrow(/changed/);
    await expect(owner.api.call('DELETE', `/takeovers/${old.id}`, { project_id: mine.id }, { 'X-Admin-Key': ADMIN_KEY })).rejects.toThrow(/changed/);
    expect(isThere()).toBe(true);
    await remove('give-up');
    expect(isThere()).toBe(false);
  });

  it('compares the content of files again as well', async () => {
    await run();
    const swap = (): void => {
      server.tamper = (req, answer): unknown => (req.originalUrl.endsWith(`/drafts/${ids.draft}/1`) ? { html: '<p>other</p>' } : answer);
    };
    await expect(remove(undefined, swap)).rejects.toThrow(/changed since the comparison/);
    expect(isThere()).toBe(true);
  });

  it('names a comment with another time, and other values in the history of columns and assignments', async () => {
    work(() => { server.service.assignTicket(old.id, ids.two, hermes); server.service.moveTicket(old.id, ids.two, 'in_progress'); });
    await run();
    showing((source) => { Object.assign(ticketIn(source, ids.one)?.comments[0] ?? {}, { createdAt: '2020-01-01 00:00:00' }); });
    await remove('stop');
    expect(said()).toMatch(/Changed: comment by Hermes of 2020-01-01 00:00:00 UTC at ticket \S+ "One"/);
    for (const [field, newValue] of [['column', 'done'], ['assigneeId', 'somebody-else']]) {
      shown = [];
      showing((source) => { Object.assign(ticketIn(source, ids.two)?.revisions.find((each) => each.field === field) ?? {}, { newValue }); });
      await remove('stop');
      expect(said()).toMatch(/Changed: ticket \S+ "Two": history/);
    }
  });

  it('does not take a new name of an agent or column for a change', async () => {
    work(() => { server.service.assignTicket(old.id, ids.two, hermes); server.service.moveTicket(old.id, ids.two, 'in_progress'); });
    await run();
    showing((source) => {
      Object.assign(source.agents.find(({ id }) => id === hermes) ?? {}, { name: 'Hermes the second' });
      Object.assign(source.project.columns.find(({ id }) => id === 'in_progress') ?? {}, { title: 'Doing' });
    });
    await remove('stop');
    expect(said()).toContain('columns or their instructions');
    expect(said()).not.toMatch(/Changed: ticket|comment by|HTML draft/);
  });

  it('says that a lost file cannot be compared, and lets the owner save the old one', async () => {
    await run();
    const project = await taken();
    const file = project.state.tickets.get(copyOf(project, 'One'))?.drafts[0]?.versions[0]?.file.blocks ?? [];
    const { content } = Project.prototype;
    vi.spyOn(Project.prototype, 'content').mockImplementation(function lost(this: Project, ref) {
      if (ref.blocks.some((block) => file.includes(block))) throw new E2eError(LOST);
      return content.call(this, ref);
    });
    await remove('save');
    expect(said()).toMatch(/Not comparable any more.*HTML draft "Screen" at ticket \S+ "One"/);
    expect(isThere()).toBe(false);
  });

  it('names the tickets a saved one depends on, if they are not saved with it', async () => {
    await run();
    work(() => { server.service.updateTicket(old.id, ids.one, { dependsOn: [ids.two] }); });
    await remove('save');
    const saved = (await owner.refresh()).find(({ state }) => state.texts['name'] === 'Old project (2)') as Project;
    const ticket = saved.requireTicket(copyOf(saved, 'One'));
    const inNew = copyOf(await taken(), 'Two');
    const comments = commentViews(saved, ticket).map(({ body }) => body).join('\n');
    expect(comments).toContain(ids.two);
    expect(comments).toContain(inNew);
    expect(said()).toMatch(new RegExp(`depend on tickets that were not saved with them.*${ids.one} "One" → ${ids.two} "Two"`));
  });

  const copies = async (): Promise<Project[]> => (await again().refresh()).filter(({ state }) => state.texts['name'] === 'Old project (2)');
  const purgeLate = async (): Promise<void> => { const [saved] = await copies() as [Project]; await purge(saved, copyOf(saved, 'Late')); };
  /** Runs once, right before the server is asked to delete. */
  const beforeDeletion = (change: () => Promise<void>): void => {
    const { deleteSource } = Project.prototype;
    vi.spyOn(Project.prototype, 'deleteSource').mockImplementationOnce(async function late(this: Project, ...args) {
      await change();
      return deleteSource.apply(this, args);
    });
  };

  it.each(['while the owner is asked', 'right before the deletion'])('makes sure that what was saved is still there, and saves it again: %s', async (moment) => {
    await run();
    work(() => { server.service.createTicket(old.id, 'Late'); });
    if (moment === 'right before the deletion') beforeDeletion(purgeLate);
    await remove('save', moment === 'right before the deletion' ? undefined : purgeLate);
    expect(isThere()).toBe(false);
    const all = await copies();
    expect(all.map((project) => ticketViews(project).map(({ title }) => title)).sort()).toEqual([[], ['Late']]);
    // The owner knows where it is now
    expect(shown.filter((line) => line.startsWith('Saved in the new encrypted project'))).toHaveLength(2);
    expect(shown.filter((line) => line.startsWith('Saved in the new encrypted project')).at(-1)).toContain(all.find((project) => ticketViews(project).length > 0)?.id);
  });

  it('may go on in the copy meanwhile, also if this was decided before and an answer was lost', async () => {
    await run();
    const deletion = vi.spyOn(server.db, 'deleteProject').mockReturnValue(undefined as never);
    await remove();
    deletion.mockRestore();
    work(() => { server.service.createTicket(old.id, 'Late'); });
    beforeDeletion(async () => { await (await copies())[0]?.createTicket({ title: 'Work goes on' }); });
    await remove('save');
    expect(isThere()).toBe(false);
    expect((await copies()).map((project) => ticketViews(project).map(({ title }) => title).sort())).toEqual([['Late', 'Work goes on']]);
  });

  it('gives up with the reason if the copy changes all the time', async () => {
    await run();
    work(() => { server.service.createTicket(old.id, 'Late'); });
    const { deleteSource } = Project.prototype;
    vi.spyOn(Project.prototype, 'deleteSource').mockImplementation(async function late(this: Project, ...args) {
      await (await copies())[0]?.createTicket({ title: 'Work goes on' });
      return deleteSource.apply(this, args);
    });
    await expect(remove('save')).rejects.toThrow(/saved from the old project was changed/);
    expect(isThere()).toBe(true);
  });

  it('counts the saved name, description and columns as well', async () => {
    await run();
    work(() => { server.service.updateProject(old.id, { description: 'Late' }); });
    const { create } = Workspace.prototype;
    vi.spyOn(Workspace.prototype, 'create').mockImplementationOnce(function other(this: Workspace, name, _description, ...rest) { return create.call(this, name, 'Other', ...rest); });
    await expect(remove('save')).rejects.toThrow(/does not contain everything/);
    expect(isThere()).toBe(true);
    await remove('save');
    expect(isThere()).toBe(false);
    expect((await copies()).map(({ state }) => state.texts['description']).sort()).toEqual(['Late', 'Other']);
  });

  it('names another author or time of creation of a ticket, but not a dependency that was deleted for good', async () => {
    const four = server.service.createTicket(old.id, 'Four', '', undefined, null, undefined, null, [ids.two]).id;
    server.service.deleteTicket(old.id, four);
    await run();
    for (const change of [{ agentId: null }, { createdAt: '2020-01-01 00:00:00' }]) {
      shown = [];
      showing((source) => { Object.assign(ticketIn(source, ids.one) ?? {}, change); });
      await remove('stop');
      expect(said()).toMatch(/Changed: ticket \S+ "One": original author and times/);
    }
    // Neither the order in a column nor a ticket that is gone is work that could be lost
    shown = [];
    showing((source) => {
      Object.assign(ticketIn(source, ids.one) ?? {}, { updatedAt: '2099-01-01 00:00:00' });
      Object.assign(source, { tickets: source.tickets.filter(({ id }) => id !== ids.two) });
    });
    await remove(undefined, undefined, /Delete the old project/);
    expect(said()).not.toContain('Changed');
  });

  it('goes to the project the owner has chosen after a takeover was released twice', async () => {
    await run();
    const first = await taken();
    // As after a restore: the server knew nothing of the first one
    const hidden = vi.spyOn(server.db.e2e, 'takeoversOf').mockReturnValue([]);
    const second = await owner.create('Old project', 'About', [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }], [], { source: old.id, origin: JSON.stringify({ id: old.id, seed: 'ab'.repeat(32), tickets: [], groups: {} }) });
    await second.releaseTakeover(second.state.head);
    hidden.mockRestore();
    for (const [chosen, other] of [[second, first], [first, second]] as const) {
      const decided = vi.spyOn(owner.directory, 'decided', 'get').mockReturnValue({ [old.id]: { as: 'target', of: chosen.id } });
      const onServer = vi.spyOn(server.db.restores, 'decided').mockImplementation((id) => (id === old.id ? { as: 'target', of: chosen.id } : undefined));
      expect(await listSources(owner)).toMatchObject([{ id: old.id, status: 'released', projectId: chosen.id }]);
      shown = [];
      await remove('stop').catch(() => undefined);
      expect(said()).toContain(chosen.id);
      expect(said()).not.toContain(other.id);
      decided.mockRestore();
      onServer.mockRestore();
    }
  });
});

describe('a saved copy', () => {
  /** One ticket with a draft, whose content comes from elsewhere. */
  const copy = (html: string): CopySource => ({
    source: {
      project: { id: 'elsewhere', name: 'Saved', description: '', columns: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] }, agents: [], takenOverBy: null,
      tickets: [{ id: 'ticket-one', title: 'T', description: '', blockedReason: null, column: 'a', priority: 'medium', workType: null, group: null, assigneeId: null, agentId: null, dependsOn: ['ticket-two'], createdAt: 'x', updatedAt: 'x', revisions: [], comments: [], diagrams: [], deletion: null,
        drafts: [{ id: 'draft-one', version: 1, title: 'D', agentId: 'x', createdAt: 'x', review: null, approvedAt: null, screenshots: [] }] }],
    },
    about: () => 'From elsewhere', read: () => Promise.resolve(Buffer.from(html)),
  });
  const htmlOf = (project: Project): string => project.content(ticketOf(project).drafts[0]?.versions[0]?.file as never).toString();
  const ticketOf = (project: Project): ReturnType<Project['requireTicket']> => project.requireTicket(copyOf(project, 'T'));

  it('is another one if a file is another one', async () => {
    const first = await saveCopy(owner, copy('old'));
    const second = await saveCopy(owner, copy('new'));
    expect([htmlOf(first), htmlOf(second)]).toEqual(['old', 'new']);
    expect((await saveCopy(owner, copy('new'))).id).toBe(second.id);
    expect(commentViews(second, ticketOf(second)).map(({ body }) => body).join('\n')).toContain('ticket-two');
  });

  it('has the name, description and columns it should have', async () => {
    const { create } = Workspace.prototype;
    vi.spyOn(Workspace.prototype, 'create').mockImplementationOnce(function other(this: Workspace, name, description, columns, ...rest) { return create.call(this, name, description, columns.map((column) => ({ ...column, title: 'Other' })), ...rest); });
    await expect(saveCopy(owner, copy('old'))).rejects.toThrow(/does not contain everything/);
    const { id } = await saveCopy(owner, copy('old'));
    expect((await saveCopy(owner, copy('old'))).id).toBe(id);
  });

  it('is begun again if something of it was deleted for good', async () => {
    const first = await saveCopy(owner, copy('old'));
    await purge(first, ticketOf(first).id);
    const second = await saveCopy(owner, copy('old'));
    expect(second.id).not.toBe(first.id);
    expect(htmlOf(second)).toBe('old');
    expect((await saveCopy(owner, copy('old'))).id).toBe(second.id);
  });

  it('counts as complete only with exactly this content, also if work has gone on there', async () => {
    const first = await saveCopy(owner, copy('old'));
    await first.updateTicket(ticketOf(first).id, { title: 'T', description: 'More' });
    const { seq } = first.state.head;
    expect((await saveCopy(owner, copy('old'))).state.head.seq).toBe(seq);
    // Nothing of it may be there in another form
    const { addTakenOver } = Project.prototype;
    vi.spyOn(Project.prototype, 'addTakenOver').mockImplementation(function different(this: Project, items) {
      return addTakenOver.call(this, items.map((item) => (item.kind === 'ticket.create' ? { ...item, texts: { ...item.texts, description: 'Different' } } : item)));
    });
    for (let attempt = 1; attempt <= 2; attempt++) await expect(saveCopy(owner, copy('new'))).rejects.toThrow(/does not contain everything/);
  });
});

describe('what was there before the start', () => {
  it('includes the comments', async () => {
    let isStarted = false;
    const dialog = answering(shown);
    showing((source) => { if (isStarted) Object.assign(ticketIn(source, ids.one) ?? {}, { comments: [] }); });
    const takeOver = new TakeOver(owner, old.id, { ...dialog, confirm: (question, action): Promise<boolean> => { isStarted = true; return dialog.confirm(question, action); } });
    await expect(takeOver.run()).rejects.toThrow(new RegExp(`no longer shows the comment ${ids.comment}`));
  });

  it('is not taken over if the encrypted project could not be written down any more, neither at the start nor at the release', async () => {
    const full = vi.spyOn(TakeoverPlan.prototype, 'isTooLarge').mockReturnValue(true);
    await expect(run()).rejects.toThrow(/more than one encrypted project can hold/);
    expect(await taken()).toBeUndefined();
    full.mockReturnValueOnce(false);
    await expect(run()).rejects.toThrow(/more than one encrypted project can hold/);
    expect((await taken()).state.takeover?.status).toBe('running');
    full.mockRestore();
    await run();
  });

  it('is measured as it is going to be written down, which can be more than in the old project', () => {
    // As text inside of a text, each quote needs more characters
    const ticket = (id: string): SourceTicket => ({
      id, title: 'T', description: '', blockedReason: null, column: 'a', priority: 'medium', workType: null, group: null, assigneeId: null, agentId: null, dependsOn: [], createdAt: 'x', updatedAt: 'x', comments: [], drafts: [], diagrams: [], deletion: null,
      revisions: [{ agentId: null, field: 'description', oldValue: '', newValue: '"'.repeat(5_000_000), createdAt: 'x' }],
    });
    const planOf = (tickets: SourceTicket[]): TakeoverPlan => new TakeoverPlan({ project: { id: 'p', name: 'P', description: '', columns: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] }, agents: [], takenOverBy: null, tickets }, { id: 'p', seed: 'ab'.repeat(32), tickets: [], groups: {} }, new Set());
    const many = planOf(['1', '2', '3', '4', '5'].map(ticket));
    expect(blockers(many.source)).toEqual([]);
    expect(many.isTooLarge(many.boardOf(many.items(), owner.identity.owner))).toBe(true);
    const few = planOf([ticket('1')]);
    expect(few.isTooLarge(few.boardOf(few.items(), owner.identity.owner))).toBe(false);
  });

  it('gives the first entry the size of all others', async () => {
    const large = server.service.htmlDrafts.save(old.id, ids.two, 'Large', `<p>${'x'.repeat(520_000)}</p>`, hermes);
    expect(large.id).toBeDefined();
    await run();
    const sizes = (await taken()).entries.filter(({ blocks }) => blocks.length > 0).map(({ blocks }) => blocks.length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(new Set(sizes).size).toBe(1);
  });
});

describe('a rejected takeover', () => {
  const partsOf = async (project: Project): Promise<Record<string, string[]>> => Object.fromEntries((await onlyThere(again(), project.id, old.id)).tickets.map(({ title, parts }) => [title, [...parts].sort()]));
  const rejected = async (): Promise<Project> => {
    await run(/^Release/);
    await new TakeOver(again(), old.id, answering(shown)).reject();
    return taken();
  };

  it('names everything the old project does not have in the same way', async () => {
    const { service } = server;
    service.htmlDrafts.review(old.id, ids.one, ids.draft, 1, 'needs_changes', 'Button', [service.htmlDrafts.get(old.id, ids.one, ids.draft, 1).screenshots[0]?.id ?? ''], true, hermes);
    service.htmlDrafts.approve(old.id, ids.one, ids.draft, 1);
    service.assignTicket(old.id, ids.two, hermes);
    const three = service.createTicket(old.id, 'Three', '', undefined, null, undefined, null, [ids.one]).id;
    service.deleteTicket(old.id, three);
    const project = await rejected();
    expect(await partsOf(project)).toEqual({});
    const later = (field: string, oldValue: string): object => ({ agentId: null, field, oldValue, newValue: 'Later', createdAt: '2099-01-01 00:00:00' });
    /** Whatever it says about the time: only an entry in the history shows that the old ticket went on. */
    const changed = (id: string, change: object, field?: string, before = '') => (source: TakeoverSource): void => {
      const found = ticketIn(source, id);
      Object.assign(found ?? {}, change, { updatedAt: '2099-01-01 00:00:00', revisions: [...found?.revisions ?? [], ...(field === undefined ? [] : [later(field, before)])] });
    };
    const cases: [(source: TakeoverSource) => void, Record<string, string[]>][] = [
      [(source): void => { Object.assign(source.project, { name: 'Another name' }); }, { 'Old project': ['name, description or columns of the project'] }],
      [(source): void => { Object.assign(source.project.columns[0] ?? {}, { instruction: 'Other' }); }, { 'Old project': ['name, description or columns of the project'] }],
      [(source): void => { Object.assign(ticketIn(source, ids.one)?.drafts[0] ?? {}, { approvedAt: null }); }, { One: ['reviews of drafts'] }],
      [(source): void => { Object.assign(ticketIn(source, ids.one)?.drafts[0] ?? {}, { review: null }); }, { One: ['reviews of drafts'] }],
      [(source): void => { Object.assign(ticketIn(source, ids.one)?.comments[0] ?? {}, { body: 'Other' }); }, { One: ['comments'] }],
      [(source): void => { Object.assign(ticketIn(source, ids.one)?.drafts[0]?.screenshots[0] ?? {}, { theme: 'dark' }); }, { One: ['screenshots'] }],
      [(source): void => { Object.assign(ticketIn(source, ids.two) ?? {}, { assigneeId: null }); }, { Two: ['fields'] }],
      [(source): void => { Object.assign(ticketIn(source, ids.two) ?? {}, { revisions: [], updatedAt: '2099-01-01 00:00:00' }); }, { Two: ['history'] }],
      [(source): void => { Object.assign(ticketIn(source, three)?.deletion ?? {}, { time: '2020-01-01 00:00:00' }); }, { Three: ['deletion'] }],
      [(source): void => { Object.assign(ticketIn(source, three) ?? {}, { deletion: null }); }, { Three: ['deletion'] }],
      [(source): void => { Object.assign(ticketIn(source, three)?.deletion ?? {}, { dependsOn: [] }); }, { Three: ['deletion'] }],
      [(source): void => { Object.assign(ticketIn(source, three)?.deletion ?? {}, { neededBy: [ids.two] }); }, { Three: ['deletion'] }],
      [changed(ids.one, { title: 'Other' }), { One: ['fields'] }],
      [changed(ids.one, { title: 'Other' }, 'priority'), { One: ['fields'] }],
      [changed(ids.one, { priority: 'high' }, 'title'), { One: ['fields'] }],
      [changed(ids.one, { assigneeId: hermes }), { One: ['fields'] }],
      [changed(ids.one, { agentId: null }), { One: ['fields'] }],
      [changed(ids.one, { createdAt: '2020-01-01 00:00:00' }, 'title'), { One: ['fields'] }],
      [changed(three, { deletion: null }, 'title'), { Three: ['deletion'] }],
      // A later change shows only that what it replaced was there
      [changed(ids.one, { createdAt: '2020-01-01 00:00:00', agentId: null }, 'agentId', hermes), { One: ['fields'] }],
      [changed(ids.one, { title: 'Later' }, 'title', 'Something else'), { One: ['fields'] }],
      [changed(ids.one, { column: 'done' }, 'column', 'in_progress'), { One: ['fields'] }],
      [changed(ids.one, { agentId: null }, 'agentId', 'somebody-else'), { One: ['fields'] }],
      [changed(three, { deletion: null }, 'deleted'), { Three: ['deletion'] }],
    ];
    for (const change of [
      changed(ids.one, {}), changed(ids.one, { title: 'Later' }, 'title', 'One'), changed(ids.one, { priority: 'high' }, 'priority', 'medium'), changed(ids.one, { blockedReason: 'Later' }, 'blocked_reason'),
      changed(ids.one, { assigneeId: hermes }, 'assigneeId'), changed(ids.one, { agentId: null }, 'agentId', hermes), changed(three, { deletion: null }, 'deleted', 'some-deletion'),
      changed(ids.one, { column: 'done' }, 'column', old.columns[0]?.id), changed(three, { dependsOn: [ids.two] }, 'depends_on'),
    ]) {
      showing(change);
      expect(await partsOf(project)).toEqual({});
    }
    // What the deleted ticket had depended on is gone from the list, but still named
    showing((source) => { Object.assign(source, { tickets: source.tickets.filter(({ id }) => id !== ids.one) }); });
    expect(await partsOf(project)).toEqual({ One: ['the whole ticket'] });
    const digests = new Set<string>();
    for (const [change, expected] of cases) {
      showing(change);
      expect(await partsOf(project)).toEqual(expected);
      digests.add((await onlyThere(again(), project.id, old.id)).digest);
    }
    // The same words can stand for different content
    expect(digests.size).toBeGreaterThanOrEqual(9);
    await expect(purgeProject(owner, await taken(), project.state.deleted as never, undefined)).rejects.toThrow(/deletion/);
  });

  it('has everything only there if the old project is gone, also its name and columns', async () => {
    const project = await rejected();
    const { tickets, isOldThere } = await onlyThere(again(), project.id, 'gone');
    expect(isOldThere).toBe(false);
    expect(tickets.map(({ title, parts }) => [title, parts] as const).sort(([a], [b]) => a.localeCompare(b))).toEqual([['Old project', ['name, description or columns of the project']], ['One', ['the whole ticket']], ['Two', ['the whole ticket']]]);
  });

  it.each([['the draft', /\/drafts\/[^/]+\/1$/, 'drafts'], ['the screenshot', /\/screenshots\//, 'screenshots']])('compares the bytes of %s', async (_what, route, part) => {
    const project = await rejected();
    server.tamper = (req, answer): unknown => (route.test(req.originalUrl) ? ('html' in answer ? { html: '<p>other</p>' } : { png_base64: `${png(390).slice(0, -20)}` }) : answer);
    expect(await partsOf(project)).toEqual({ One: [part] });
    server.tamper = (req, answer): unknown => { if (route.test(req.originalUrl)) server.cut(); return answer; };
    await expect(partsOf(project)).rejects.toThrow();
  });

  /** As if other histories had these changes as well. */
  const withOthers = (others: (changes: readonly Read[]) => readonly Read[]): void => {
    const { changesWithFiles } = Rescue.prototype;
    vi.spyOn(Rescue.prototype, 'changesWithFiles').mockImplementation(async function more(this: Rescue, id) {
      const found = await changesWithFiles.call(this, id);
      return { ...found, changes: [...found.changes, ...others(found.changes)] };
    });
  };
  const kindOf = (changes: readonly Read[], kind: string): Read => changes.find(({ change }) => change.kind === kind) as Read;

  it('compares the beginning of every history, each with its own ids', async () => {
    const project = await rejected();
    const second = (change: Record<string, string>) => (changes: readonly Read[]): Read[] => { const start = kindOf(changes, 'project.create'); return [{ ...start, hash: 'second', texts: { ...start.texts, ...change } }]; };
    withOthers(second({}));
    expect(await partsOf(project)).toEqual({});
    vi.restoreAllMocks();
    withOthers(second({ description: 'Only in the second' }));
    expect(await partsOf(project)).toEqual({ 'Old project': ['name, description or columns of the project'] });
    vi.restoreAllMocks();
    // With another seed everything has other ids, but it is still the same
    const origin = { id: old.id, seed: 'ab'.repeat(32), tickets: [], groups: {} };
    const other = (id: string, change: Record<string, string> = {}) => (changes: readonly Read[]): Read[] => {
      const source = { project: { id: old.id, name: old.name, description: old.description, columns: old.columns }, agents: [{ id: hermes, name: 'Hermes' }], takenOverBy: null, tickets: [server.db.getTicket(old.id, ids.two)].map((ticket) => ({ ...ticket, revisions: [], comments: [], drafts: [], diagrams: [], deletion: null }) as unknown as SourceTicket) };
      const plan = new TakeoverPlan(source, { ...origin, id }, new Set());
      const [item] = plan.items();
      const start = kindOf(changes, 'project.create');
      return [
        { ...start, hash: 'second', texts: plan.startTexts(), values: { columns: plan.columns().map((column) => column.id) } },
        { ...kindOf(changes, 'ticket.create'), hash: 'third', ticketId: item?.objectId ?? '', change: { kind: 'ticket.create', objectId: item?.objectId ?? '' }, texts: { ...item?.texts, ...change }, values: item?.values ?? {} },
      ];
    };
    withOthers(other(old.id));
    expect(await partsOf(project)).toEqual({});
    vi.restoreAllMocks();
    withOthers(other(old.id, { title: 'Second' }));
    expect(await partsOf(project)).toEqual({ Second: ['fields'] });
    vi.restoreAllMocks();
    // Another old project is not the one it is compared with
    withOthers(other('elsewhere'));
    expect(await partsOf(project)).toEqual({ 'Old project': ['name, description or columns of the project'], Two: ['the whole ticket'] });
  });

  it('notices work in the new project that was written down as the state of a ticket', async () => {
    const project = await rejected();
    const { service } = server;
    service.assignTicket(old.id, ids.one, hermes);
    service.updateTicket(old.id, ids.one, { title: 'Went on' });
    expect(await partsOf(project)).toEqual({});
    const state = (texts: Record<string, string>, values: object) => (changes: readonly Read[]): Read[] => {
      const created = changes.find(({ change, texts: { title } }) => change.kind === 'ticket.create' && title === 'One') as Read;
      return [{ ...created, hash: 'state', texts: { ...created.texts, ...texts }, values: { ...created.values, ...values } }];
    };
    for (const [texts, values, isLost] of [[{}, {}, false], [{ title: 'Work' }, {}, true], [{}, { assignee: 'somebody' }, true], [{}, { assignee: hermes }, false]] as const) {
      withOthers(state(texts, values));
      expect(Object.values(await partsOf(project))).toEqual(isLost ? [['fields']] : []);
      vi.restoreAllMocks();
    }
  });

  it('compares an earlier version with the same one in the old project', async () => {
    const { service } = server;
    const flow = (label: string, id?: string): string => service.processDiagrams.save(old.id, ids.one, label, FLOW, hermes, id, id === undefined ? undefined : 1).id;
    const diagram = flow('Flow');
    const project = await rejected();
    service.htmlDrafts.save(old.id, ids.one, 'Screen 2', '<p>two</p>', hermes, ids.draft, 1);
    flow('Flow 2', diagram);
    expect(await partsOf(project)).toEqual({});
    interface Part { drafts: Record<string, unknown>[]; diagrams: Record<string, unknown>[] }
    const cases: [RegExp, (part: Part) => void, string[]][] = [
      [new RegExp(ids.draft), ({ drafts }): void => { Object.assign(drafts[0] ?? {}, { title: 'Other' }); }, ['drafts']],
      [new RegExp(ids.draft), ({ drafts }): void => { Object.assign(drafts[0] ?? {}, { screenshots: [] }); }, ['screenshots']],
      [new RegExp(diagram), ({ diagrams }): void => { Object.assign(diagrams[0] ?? {}, { title: 'Other' }); }, ['process diagrams']],
      [new RegExp(diagram), ({ diagrams }): void => { diagrams.length = 0; }, ['process diagrams']],
    ];
    for (const [route, change, parts] of cases) {
      server.tamper = (req, answer): unknown => { if (req.originalUrl.includes('/versions/') && route.test(req.originalUrl)) change(answer as Part); return answer; };
      expect(await partsOf(project)).toEqual({ One: parts });
    }
    server.tamper = (req, answer): unknown => (req.originalUrl.endsWith(`/drafts/${ids.draft}/1`) ? { html: '<p>other</p>' } : answer);
    expect(await partsOf(project)).toEqual({ One: ['drafts'] });
    server.tamper = undefined;
    vi.spyOn(server.db, 'getProcessDiagram').mockReturnValue(undefined);
    expect(await partsOf(project)).toEqual({ One: ['process diagrams'] });
    vi.restoreAllMocks();
    // A version that was made in the new project is no earlier one of the old
    withOthers((changes) => { const saved = kindOf(changes, 'draft.save'); return [{ ...saved, hash: 'new', texts: Object.fromEntries(Object.entries(saved.texts).filter(([field]) => field !== ORIGIN)) }]; });
    expect(await partsOf(project)).toEqual({ One: ['drafts'] });
    vi.restoreAllMocks();
    server.tamper = (req, answer): unknown => { if (req.originalUrl.includes('/versions/')) server.cut(); return answer; };
    await expect(partsOf(project)).rejects.toThrow();
  });
});

/** Every field of the old project, changed alone. Null: not compared, and why. */
describe('each field a takeover writes', () => {
  type Fields = Record<string, unknown>;
  const PROJECT = 'name, description or columns of the project';
  const T = '2020-01-01 00:00:00';
  const FIELDS: Record<string, Record<string, readonly [value: unknown, part: string] | null>> = {
    project: { id: null /* names the project that is read */, name: ['Other', PROJECT], description: ['Other', PROJECT], columns: [[], PROJECT] },
    column: { id: ['other', PROJECT], title: ['Other', PROJECT], instruction: ['Other', PROJECT] },
    ticket: {
      id: ['other', 'the whole ticket'], title: ['Other', 'fields'], description: ['Other', 'fields'], blockedReason: ['Other', 'fields'], column: ['done', 'fields'], priority: ['low', 'fields'], workType: ['judgment', 'fields'],
      group: ['Other', 'fields'], assigneeId: ['iris', 'fields'], agentId: ['iris', 'fields'], dependsOn: [[], 'fields'], createdAt: [T, 'fields'], updatedAt: null /* whatever changes the content is in the history as well */,
      revisions: [[], 'history'], comments: [[], 'comments'], drafts: [[], 'drafts'], diagrams: [[], 'process diagrams'], deletion: null /* deleted there: still in the trash with everything */,
    },
    deletion: { time: [T, 'deletion'], agentId: ['iris', 'deletion'], dependsOn: [[], 'deletion'], neededBy: [[], 'deletion'] },
    revision: { agentId: ['iris', 'history'], field: ['other', 'history'], oldValue: ['Other', 'history'], newValue: ['Other', 'history'], createdAt: [T, 'history'] },
    comment: { id: ['other', 'comments'], agentId: ['iris', 'comments'], body: ['Other', 'comments'], createdAt: [T, 'comments'] },
    draft: { id: ['other', 'drafts'], version: [1, 'drafts'], title: ['Other', 'drafts'], agentId: ['iris', 'drafts'], createdAt: [T, 'drafts'], review: [null, 'reviews of drafts'], approvedAt: [T, 'reviews of drafts'], screenshots: [[], 'screenshots'] },
    review: { status: ['passed', 'reviews of drafts'], findings: ['Other', 'reviews of drafts'], agentId: ['iris', 'reviews of drafts'], createdAt: [T, 'reviews of drafts'], screenshotIds: [[], 'reviews of drafts'] },
    screenshot: { id: ['other', 'screenshots'], agentId: ['iris', 'screenshots'], createdAt: [T, 'screenshots'], width: [391, 'screenshots'], height: [201, 'screenshots'], theme: ['dark', 'screenshots'] },
    diagram: { id: ['other', 'process diagrams'], version: [1, 'process diagrams'], title: ['Other', 'process diagrams'], agentId: ['iris', 'process diagrams'], createdAt: [T, 'process diagrams'], lanes: [[{ id: 'author', name: 'Other' }], 'process diagrams'], nodes: [[{ id: 'author', type: 'start', label: 'Go', lane: 'author', ref: 'S9' }, { id: 'b', type: 'end', label: 'End', lane: 'author', ref: 'S2' }], 'process diagrams'], flows: [[{ from: 'author', to: 'b', ref: 'F9' }], 'process diagrams'] },
  };
  let iris: string;
  let gone: string;

  beforeEach(() => {
    const { service } = server;
    iris = service.createAgent('Iris').id;
    service.updateProject(old.id, { columns: old.columns.map((column, index) => (index === 0 ? { ...column, instruction: 'First' } : column)) });
    service.updateTicket(old.id, ids.two, { column: 'done' });
    service.updateTicket(old.id, ids.one, { group: 'Group', workType: 'mechanical', blockedReason: 'Waits', dependsOn: [ids.two] }, hermes);
    service.assignTicket(old.id, ids.one, hermes);
    service.htmlDrafts.save(old.id, ids.one, 'Screen', '<p>two</p>', hermes, ids.draft, 1);
    const shot = service.htmlDrafts.screenshot(old.id, ids.one, ids.draft, 2, SHOT, hermes);
    service.htmlDrafts.review(old.id, ids.one, ids.draft, 2, 'needs_changes', 'Button', [shot.id], true, hermes);
    service.htmlDrafts.approve(old.id, ids.one, ids.draft, 2);
    // A step can be called like a field
    const flow = { lanes: [{ id: 'author', name: 'Author' }], nodes: [{ id: 'author', type: 'start', label: 'Go', lane: 'author' }, { id: 'b', type: 'end', label: 'End', lane: 'author' }], flows: [{ from: 'author', to: 'b' }] };
    const { id } = service.processDiagrams.save(old.id, ids.one, 'Flow', flow, hermes);
    service.processDiagrams.save(old.id, ids.one, 'Flow', flow, hermes, id, 1);
    gone = service.createTicket(old.id, 'Gone', '', undefined, hermes, undefined, null, [ids.two]).id;
    service.createTicket(old.id, 'Needs it', '', undefined, hermes, undefined, null, [gone]);
    service.deleteTicket(old.id, gone, hermes);
  });

  const partOf = (source: TakeoverSource, kind: string): Fields | undefined => {
    const one = ticketIn(source, ids.one);
    const [draft] = one?.drafts ?? [];
    const parts: Record<string, unknown> = {
      project: source.project, column: source.project.columns[0], ticket: one, deletion: ticketIn(source, gone)?.deletion, revision: one?.revisions.find(({ field }) => field === 'group'), comment: one?.comments[0],
      draft, review: draft?.review, screenshot: draft?.screenshots[0], diagram: one?.diagrams[0],
    };
    return parts[kind] as Fields | undefined;
  };
  const change = (kind: string, field: string, value: unknown): void => { showing((source) => { const part = partOf(source, kind); if (part !== undefined) part[field] = value === 'iris' ? iris : value; }); };
  const compared = Object.entries(FIELDS).flatMap(([kind, fields]) => Object.entries(fields).flatMap(([field, found]) => (found === null ? [] : [{ kind, field, value: found[0], part: found[1] }])));

  /** A new field has to be put into the table. */
  const isComplete = async (): Promise<void> => {
    const source = await owner.api.call<TakeoverSource>('GET', `/takeovers/${old.id}?from=0`);
    for (const [kind, fields] of Object.entries(FIELDS)) {
      const part = partOf(source, kind) as Fields;
      expect([kind, Object.keys(part).filter((field) => field !== 'visuallyInspected').sort()]).toEqual([kind, Object.keys(fields).sort()]);
      for (const field of Object.keys(fields)) if (field !== 'deletion') expect([kind, field, part[field] === null || (Array.isArray(part[field]) && part[field].length === 0)]).toEqual([kind, field, field === 'description' ? part[field] === null : false]);
    }
  };

  it('is compared before a rejected takeover is deleted for good', async () => {
    await isComplete();
    await run(/^Release/);
    await new TakeOver(again(), old.id, answering(shown)).reject();
    const { id } = await taken();
    const partsNow = async (): Promise<string[]> => (await onlyThere(owner, id, old.id)).tickets.flatMap(({ parts }) => parts);
    expect(await partsNow()).toEqual([]);
    const missed: string[] = [];
    for (const { kind, field, value, part } of compared) {
      change(kind, field, value);
      if (!(await partsNow()).includes(part)) missed.push(`${kind}.${field}`);
    }
    expect(missed).toEqual([]);
    change('ticket', 'updatedAt', T);
    expect(await partsNow()).toEqual([]);
  });

  it('is compared before the archive is deleted', async () => {
    await run();
    const missed: string[] = [];
    for (const { kind, field, value } of compared) {
      // What is gone in the archive is no loss: the new project has it
      if (Array.isArray(value) && value.length === 0 && ['comments', 'drafts', 'diagrams', 'screenshots'].includes(field)) continue;
      change(kind, field, value);
      shown = [];
      const refused = await remove('stop', undefined, /^Delete the old project for good/).then(() => false, () => true);
      if (!refused && !/^(New|Changed|New or changed): /m.test(said())) missed.push(`${kind}.${field}`);
    }
    expect(missed).toEqual([]);
    change('ticket', 'updatedAt', T);
    shown = [];
    await remove(undefined, undefined, /^Delete the old project for good/);
    expect(isThere()).toBe(true);
  });
});
