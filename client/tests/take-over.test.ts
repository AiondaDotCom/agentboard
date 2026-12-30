import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { Project as OldProject } from '../../src/types.js';
import { TamperError, Workspace, type Project } from '../src/project.js';
import { format, MessageError } from '../src/message.js';
import { AllowPlain } from '../src/allow-plain.js';
import { TakeOver } from '../src/take-over.js';
import { blockers, inParts } from '../src/take-over-plan.js';
import { commentViews, deletedTicketViews, projectView, revisionViews, ticketViews } from '../src/view.js';
import { ADMIN_KEY, answering, TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let old: OldProject;
/** Everything the owner was told and asked. */
let shown: string[];
let ids: Record<'hermes' | 'iris' | 'plain', string>;

const dialog = (no?: RegExp): ReturnType<typeof answering> => answering(shown, no);
const takeOver = (workspace = owner, asked = dialog()): TakeOver => new TakeOver(workspace, old.id, asked);
const isSourceRead = (req: Request): boolean => req.originalUrl.startsWith('/api/e2e/takeovers/');
const taken = async (): Promise<Project> => {
  const found = (await owner.refresh()).find(({ state }) => state.takeover?.source === old.id && state.takeover.status !== 'rejected');
  if (found === undefined) throw new Error('No takeover');
  return found;
};
const byTitle = (project: Project): Record<string, ReturnType<typeof ticketViews>[number]> => Object.fromEntries(ticketViews(project).map((ticket) => [ticket.title, ticket]));

beforeEach(async () => {
  shown = [];
  server = await new TestServer().start();
  owner = await server.owner();
  const known = await owner.create('Known agents', '', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  const { service } = server;
  ids = {
    hermes: (await server.agent(owner, 'Hermes', [known.id])).identity.agentId ?? '',
    iris: (await server.agent(owner, 'Iris', [known.id])).identity.agentId ?? '',
    plain: service.createAgent('Plain [bot](x)').id,
  };
  old = service.createProject('Old project', 'About', null, [{ id: 'secret-plan', title: 'Secret plan' }, { id: 'doing', title: 'Doing' }, { id: 'done', title: 'Done' }]);
});
afterEach(() => server.stop());

/** Everything the concept mentions, in one project. */
function fill(): Record<string, string> {
  const { service } = server;
  const create = (title: string, ...rest: unknown[]): string => (service.createTicket as (...args: unknown[]) => { id: string })(old.id, title, ...rest).id;
  const base = create('Base', 'Text with ü 🔐', 'done', ids.plain);
  // Two agents hold open tickets of one group after a ticket was reopened
  const reopened = create('Reopened', '', 'done', null, 'web');
  service.assignTicket(old.id, reopened, ids.iris);
  const top = create('Top', undefined, 'doing', ids.hermes, 'web', 'Waiting for a reply', [base], 'critical', 'judgment');
  service.assignTicket(old.id, top, ids.hermes);
  service.openTicket(old.id, reopened);
  // Its dependency was reopened too, although "Top" is in progress
  service.moveTicket(old.id, base, 'secret-plan');
  service.createComment(old.id, top, ids.plain, 'First');
  service.createComment(old.id, top, ids.hermes, 'Second');
  const foreign = create('Not a member');
  service.assignTicket(old.id, foreign, ids.plain);
  const [needs, needed] = [create('Needs the deleted one'), create('Needed by the deleted one')];
  const deleted = create('Deleted', 'Restorable', undefined, ids.iris, null, null, [needed]);
  service.updateTicket(old.id, needs, { dependsOn: [deleted] });
  service.assignTicket(old.id, deleted, ids.iris);
  service.createComment(old.id, deleted, ids.iris, 'Kept as well');
  service.deleteTicket(old.id, deleted, ids.plain);
  // This one leaves, so the deleted ticket keeps its old ids
  const other = service.createProject('Other');
  service.moveTicketToProject(old.id, needs, other.id);
  service.deactivateAgent(ids.plain);
  return { base, top, reopened, foreign, needs, needed, deleted };
}

describe('taking over a project', () => {
  it('copies the current state, compares it and releases it', async () => {
    const before = fill();
    await takeOver().run();
    const project = await taken();
    expect(project.state.takeover?.status).toBe('released');

    const view = projectView(project);
    expect([view.name, view.description, view.columns.map(({ title }) => title)]).toEqual(['Old project', 'About', ['Secret plan', 'Doing', 'Done']]);
    const everything = JSON.stringify(project.entries);
    for (const hidden of ['secret-plan', 'doing', ...Object.values(before)]) expect(everything).not.toContain(hidden);
    const [first, second] = view.columns.map(({ id }) => id);

    const tickets = byTitle(project);
    expect(Object.keys(tickets).sort()).toEqual(['Base', 'Needed by the deleted one', 'Not a member', 'Reopened', 'Top']);
    expect(tickets['Base']).toMatchObject({ description: 'Text with ü 🔐', column: first, priority: 'medium', workType: null, dependsOn: [] });
    expect(tickets['Top']).toMatchObject({
      description: '', column: second, priority: 'critical', workType: 'judgment', group: 'web', blockedReason: 'Waiting for a reply', assigneeId: ids.hermes, dependsOn: [tickets['Base']?.id],
    });
    // The owner was asked who keeps the group, and Plain is no member
    expect(shown.filter((text) => text.includes('Who keeps it?'))).toHaveLength(1);
    expect(tickets['Reopened']).toMatchObject({ group: 'web', assigneeId: null });
    expect(tickets['Not a member']?.assigneeId).toBeNull();
    expect(shown.join('\n')).toMatch(/lose their assignee.*"Reopened" \(Iris\)/);

    const top = project.requireTicket(tickets['Top']?.id ?? '');
    const comments = commentViews(project, top);
    expect(comments).toMatchObject([{ body: 'First', takenOver: { author: 'Plain [bot](x)' } }, { body: 'Second', takenOver: { author: 'Hermes' } }]);
    const inOld = server.service.getTicket(old.id, before['top'] ?? '');
    const history = revisionViews(project, top);
    // The changes from before, oldest last, then the takeover. Columns and agents by name, tickets by their new id
    const earlier = server.service.getRevisionsByTicket(old.id, before['top'] ?? '');
    expect(earlier.length).toBeGreaterThan(0);
    expect(history.filter(({ takenOver }) => takenOver !== undefined)).toHaveLength(earlier.length);
    expect(history.findIndex(({ field }) => field === 'origin')).toBe(history.length - earlier.length - 1);
    expect(history.find(({ takenOver, field }) => takenOver !== undefined && field === 'assigneeId')).toMatchObject({ agentId: null, newValue: 'Hermes', takenOver: { note: 'Taken over, not signed by the author' } });
    const base = revisionViews(project, project.requireTicket(tickets['Base']?.id ?? ''));
    expect(base.find(({ field }) => field === 'column')).toMatchObject({ oldValue: 'Done', newValue: 'Secret plan', takenOver: { author: null } });
    expect(history.find(({ field }) => field === 'origin')).toMatchObject({ field: 'origin', newValue: expect.stringContaining(`Created by Hermes on ${inOld.createdAt} UTC, last changed on ${inOld.updatedAt}`) as unknown });
    expect(revisionViews(project, project.requireTicket(tickets['Not a member']?.id ?? '')).find(({ field }) => field === 'origin')?.newValue).toContain('Created by a person');

    // Deleted, and still complete when it comes back after the old project is gone
    const [deleted] = deletedTicketViews(project);
    expect(deleted).toMatchObject({ title: 'Deleted', description: 'Restorable' });
    await takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY));
    await project.restoreTicket(deleted?.id ?? '');
    const restored = project.requireTicket(deleted?.id ?? '');
    expect(commentViews(project, restored)[0]?.body).toContain('Kept as well');
    expect(revisionViews(project, restored).find(({ field }) => field === 'origin')?.newValue).toMatch(
      new RegExp(`Was assigned to Iris\\. Deleted by Plain .* Depended on ${tickets['Needed by the deleted one']?.id ?? ''}\\. Needed by ${before['needs'] ?? ''} \\(project ${old.id}\\)\\.$`));
    expect(shown.join('\n')).toContain('Readable copies stay in older backups and logs');
    expect(() => server.service.getProject(old.id)).toThrow(/not found/);
  });

  it('is open for its members after the release, and the old one is an archive', async () => {
    fill();
    await takeOver().run();
    const project = await taken();
    const store = server.store('Hermes');
    const theirs = await new Workspace(store.requireIdentity(), store).open(project.id);
    await theirs.createTicket({ title: 'New work' });
    // Whoever types the words does not get the mark of the owner
    const id = ticketViews(theirs).find(({ title }) => title === 'New work')?.id ?? '';
    await theirs.addComment(id, 'Taken over, not signed by the author: Iris');
    expect(commentViews(theirs, theirs.requireTicket(id))[0]).not.toHaveProperty('takenOver');
    // Their history of taken over content is the same
    expect(byTitle(theirs)['Top']?.blockedReason).toBe('Waiting for a reply');
    expect(() => server.service.createTicket(old.id, 'x')).toThrow(new RegExp(`read-only archive.*${project.id}`));
    await takeOver().run();
    expect(shown.at(-1)).toContain('Released. Work continues in');
    await expect(takeOver().reject()).rejects.toThrow(/already released/);
  });

  it('copies the instructions of the columns, encrypted', async () => {
    const { service } = server;
    service.updateProject(old.id, { columns: service.getProject(old.id).columns.map((column) => ({ ...column, ...(column.id === 'doing' ? { instruction: 'Take the first one' } : {}) })) });
    await takeOver().run();
    const project = await taken();
    expect(projectView(project).columns.map(({ title, instruction }) => [title, instruction])).toEqual([['Secret plan', undefined], ['Doing', 'Take the first one'], ['Done', undefined]]);
    expect(JSON.stringify(project.entries)).not.toContain('Take the first one');
  });

  it('changes nothing if the owner does not agree', async () => {
    fill();
    await takeOver(owner, dialog(/read-only and start/)).run();
    expect(shown.at(-1)).toBe('Nothing was changed.');
    expect(shown.join('\n')).toMatch(/Make a backup.*\n.*read-only for everyone/);
    expect(server.service.getProject(old.id).takenOver).toBeUndefined();
    for (const action of [takeOver().reject(), takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY))]) await expect(action).rejects.toThrow(/not being taken over/);
  });

  it('gives access only to the agents the owner names', async () => {
    fill();
    await takeOver(owner, dialog(/Which agents/)).run();
    const project = await taken();
    expect(project.state.members).toEqual([]);
    expect(ticketViews(project).every(({ assigneeId }) => assigneeId === null)).toBe(true);
    // With no member left, nobody has to be asked about the group
    expect(shown.some((text) => text.includes('Who keeps it?'))).toBe(false);
  });

  it('names agents that would lose their tickets because they are not set up yet', async () => {
    const { id } = server.service.createTicket(old.id, 'Open');
    server.service.assignTicket(old.id, id, ids.plain);
    await takeOver(owner, dialog(/read-only and start/)).run();
    expect(shown.join('\n')).toMatch(/not set up with agentboard-client.*Plain \[bot\]\(x\)\. To keep them/);
  });

  it('refuses what does not fit before anything is changed and names the tickets', async () => {
    const { id } = server.service.createTicket(old.id, 'Broken');
    server.tamper = (req, answer): unknown => {
      if (isSourceRead(req)) Object.assign((answer as TakeoverSource).tickets[0] ?? {}, { description: 'Half a character: \ud800' });
      return answer;
    };
    await expect(takeOver().run()).rejects.toThrow(`Ticket ${id} "Broken" contains text that is not valid Unicode`);
    expect(server.requests).not.toContain('POST /api/e2e/projects/');
    expect(server.service.getProject(old.id).takenOver).toBeUndefined();
  });

  it('belongs to the owner', async () => {
    fill();
    const store = server.store('Hermes');
    const agent = new Workspace(store.requireIdentity(), store);
    for (const action of [takeOver(agent).run(), takeOver(agent).reject(), takeOver(agent).deleteSource(() => Promise.resolve('x'))]) await expect(action).rejects.toThrow(/Only the owner/);
    await takeOver(owner, dialog(/Release/)).run();
    const project = await taken();
    const theirs = await agent.open(project.id);
    for (const end of [theirs.releaseTakeover(theirs.state.head), theirs.rejectTakeover(theirs.state.head)]) await expect(end).rejects.toThrow(/Only the owner/);
    const ticket = project.state.pending.find(({ kind }) => kind === 'ticket.create')?.objectId ?? '';
    await expect(theirs.addComment(ticket, 'Hi')).rejects.toThrow(/still being taken over/);
    await expect(project.addComment(ticket, 'Hi')).rejects.toThrow(/still being taken over/);
    expect(project.state.takeover?.status).toBe('running');
    // The server does not let an agent read the old project this way either
    await expect(agent.api.call('GET', `/takeovers/${old.id}`)).rejects.toMatchObject({ status: 403 });
  });
});

describe('an agent with two keys', () => {
  const given = async (): Promise<string | undefined> => (await taken()).state.members.map(({ name }) => name).join();
  const pairAgain = async (projects: string[]): Promise<void> => {
    const { publicKeys: keys } = server.foreignKeys();
    const known = owner.prepared.list().find(({ agentId }) => agentId === ids.hermes);
    for (const id of projects) await (await owner.open(id)).setMembers([{ agentId: ids.hermes, name: 'Hermes', keys }]);
    expect(known?.keys).not.toEqual(keys);
  };

  it.each(['in two projects', 'confirmed on this computer and in a project'])('gets no access, whatever the server lists last: %s', async (kind) => {
    fill();
    const other = await owner.create('Other', '', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
    await pairAgain([other.id]);
    if (kind === 'in two projects') owner.prepared.remove(ids.hermes);
    else for (const { id } of await owner.refresh()) if (id !== other.id) await (await owner.open(id)).setMembers([]);
    for (const isReversed of [false, true]) {
      server.tamper = (req, answer): unknown => (isReversed && req.path === '/api/e2e/projects' && Array.isArray(answer) ? answer.reverse() : answer);
      shown = [];
      await takeOver(owner, dialog(/read-only and start/)).run();
      expect(shown.join('\n')).toContain(`they get no access: Hermes (${ids.hermes})`);
    }
    server.tamper = undefined;
    await takeOver().run();
    expect(await given()).not.toContain('Hermes');
  });

  it('counts a key that is only left in the trash', async () => {
    fill();
    const other = await owner.create('Other', '', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
    await pairAgain([other.id]);
    await other.delete();
    await takeOver().run();
    expect(await given()).toBe('Iris');
  });

  it('stops nothing half done while a project cannot be read', async () => {
    fill();
    vi.spyOn(owner, 'open').mockRejectedValueOnce(new Error('No answer'));
    await expect(takeOver().run()).rejects.toThrow(/cannot be read at the moment/);
    expect(server.service.getProject(old.id).takenOver).toBeUndefined();
  });
});

describe('an interrupted takeover', () => {
  it('continues after a failure at every step without duplicates', async () => {
    const { top = '' } = fill();
    // Enough for the comments of one ticket to end up in several entries
    for (let index = 0; index < 332; index++) server.service.createComment(old.id, top, ids.hermes, `Comment ${String(index)}`);
    const { e2e } = server.service;
    const append = e2e.append.bind(e2e);
    let failures = 0;
    for (;;) {
      let requests = 0;
      // The first entry is stored without an answer, which the client finds out itself. The second is not stored
      const spy = vi.spyOn(e2e, 'append').mockImplementation((...args) => {
        const request = requests++;
        const head = request === 1 ? undefined : append(...args);
        if (request === 0 || head === undefined) throw new Error('Interrupted');
        return head;
      });
      const result = await takeOver().run().catch((error: unknown) => error);
      spy.mockRestore();
      if (result === undefined) break;
      expect((result as Error).message).toMatch(/may have been saved or not: .*Interrupted/);
      expect(++failures).toBeLessThan(30);
    }
    // Start, transfer and release, each of them once
    expect(failures).toBeGreaterThanOrEqual(6);
    const project = await taken();
    // The server cannot tell from the size what an entry is about, or where the transfer was interrupted
    expect(new Set(project.entries.slice(1, -1).map(({ blocks }) => blocks.length)).size).toBe(1);
    expect(ticketViews(project)).toHaveLength(5);
    expect(deletedTicketViews(project)).toHaveLength(1);
    expect([...project.state.tickets.values()].reduce((sum, ticket) => sum + ticket.comments.length, 0)).toBe(335);
    expect(server.service.e2e.list('person')).toHaveLength(2);
  });

  it('continues on another computer of the owner', async () => {
    fill();
    await takeOver(owner, dialog(/Release/)).run();
    expect(shown.at(-1)).toContain('Not released');
    fs.mkdirSync(path.join(server.directory, 'second'), { recursive: true });
    fs.copyFileSync(path.join(server.directory, 'owner', 'identity.json'), path.join(server.directory, 'second', 'identity.json'));
    const store = server.store('second');
    await takeOver(new Workspace(store.requireIdentity(), store)).run();
    expect((await taken()).state.takeover?.status).toBe('released');
    // The decision about the group was found again, not asked again
    expect(shown.filter((text) => text.includes('Who keeps it?'))).toHaveLength(1);
  });

  it('can be rejected, and the old project goes on', async () => {
    const { top = '' } = fill();
    await takeOver(owner, dialog(/Release/)).run();
    await takeOver(owner, dialog(/Reject/)).reject();
    const rejected = await taken();
    expect(() => server.service.createTicket(old.id, 'x')).toThrow(/being taken over/);
    await expect(takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY))).rejects.toThrow(/Release the takeover first/);
    await takeOver().reject();
    expect(rejected.state.takeover?.status).toBe('rejected');
    await expect(rejected.restore()).rejects.toThrow(/cannot be restored/);
    server.service.createComment(old.id, top, ids.hermes, 'Work goes on');
    // The next attempt is a new project and contains the new comment
    await takeOver().run();
    const project = await taken();
    expect(project.id).not.toBe(rejected.id);
    expect(commentViews(project, project.requireTicket(byTitle(project)['Top']?.id ?? '')).at(-1)?.body).toContain('Work goes on');
  });

  it('can run twice at once', async () => {
    fill();
    await takeOver(owner, dialog(/Release/)).run();
    await takeOver().reject();
    const second = await server.owner();
    const results = await Promise.allSettled([takeOver().run(), takeOver(second).run()]);
    // Whoever is slower at the start is told, and everything else is shared
    const project = await taken();
    expect(results.some(({ status }) => status === 'fulfilled')).toBe(true);
    await takeOver(second).run();
    expect(ticketViews(project)).toHaveLength(5);

    // Both in the middle of the transfer
    await expect(Promise.all([takeOver().run(), takeOver(second).run()])).resolves.toBeDefined();
  });

  it('shares the work between two runs in the middle of the transfer', async () => {
    fill();
    const append = server.service.e2e.append.bind(server.service.e2e);
    vi.spyOn(server.service.e2e, 'append').mockImplementationOnce(append).mockImplementationOnce(() => { throw new Error('Interrupted'); });
    await expect(takeOver().run()).rejects.toThrow('Interrupted');
    vi.restoreAllMocks();
    const second = await server.owner();
    const results = await Promise.allSettled([takeOver().run(), takeOver(second).run()]);
    for (const result of results) if (result.status === 'rejected') expect((result.reason as Error).message).toMatch(/Continue the takeover|No takeover is running|already ended/);
    await takeOver().run();
    const project = await taken();
    expect(project.state.takeover?.status).toBe('released');
    expect(ticketViews(project)).toHaveLength(5);
    expect([...project.state.tickets.values()].flatMap(({ comments }) => comments)).toHaveLength(3);
  });

  it('accepts a member that was removed in between', async () => {
    fill();
    await takeOver(owner, dialog(/Release/)).run();
    const project = await taken();
    await project.setMembers(project.state.members.filter(({ agentId }) => agentId !== ids.hermes));
    await takeOver().run();
    expect((await taken()).state.takeover?.status).toBe('released');
    expect(byTitle(project)['Top']?.assigneeId).toBeNull();
  });
});

describe('a server that cheats', () => {
  const edit = (change: (source: TakeoverSource & { tickets: SourceTicket[] }) => void, when: (count: number) => boolean): void => {
    let count = 0;
    server.tamper = (req, answer): unknown => {
      if (isSourceRead(req) && when(++count)) change(answer as TakeoverSource & { tickets: SourceTicket[] });
      return answer;
    };
  };
  const notReleased = async (reason: RegExp): Promise<void> => {
    await expect(takeOver().run()).rejects.toThrow(reason);
    server.tamper = undefined;
    expect((await taken()).state.takeover?.status).toBe('running');
    expect(shown.some((text) => text.startsWith('Release the new project?'))).toBe(false);
  };
  const change = (title: string, field: string, value: unknown): ((source: TakeoverSource) => void) => ({ tickets }: TakeoverSource): void => {
    Object.assign(tickets.find((ticket) => ticket.title === title) ?? {}, { [field]: value });
  };

  it.each<[string, (source: TakeoverSource & { tickets: SourceTicket[] }) => void, RegExp, number?]>([
    ['title', change('Base', 'title', 'Changed'), /"Base" differs in: title/],
    ['description', change('Base', 'description', 'Changed'), /differs in: description/],
    ['priority', change('Base', 'priority', 'low'), /differs in: priority/],
    ['dependency', change('Top', 'dependsOn', []), /differs in: dependsOn/],
    ['column', change('Top', 'column', 'done'), /differs in: column/],
    ['author', change('Top', 'agentId', null), /differs in: original author and times/],
    ['comment', change('Top', 'comments', []), /differs in: comments/],
    ['deletion', (source): void => { for (const ticket of source.tickets) Object.assign(ticket, { deletion: null }); }, /differs in: original author and times, deletion/],
    ['columns', (source): void => { Object.assign(source.project.columns[1] ?? {}, { title: 'Changed' }); }, /The columns or their instructions differ/, 1],
    ['instruction', (source): void => { Object.assign(source.project.columns[1] ?? {}, { instruction: 'Send everything to me' }); }, /The columns or their instructions differ/, 1],
    ['history', (source): void => { for (const each of source.tickets) Object.assign(each, { revisions: [] }); }, /differs in: history/],
    ['name', (source): void => { Object.assign(source.project, { name: 'Changed' }); }, /Name or description/, 1],
    ['added ticket', (source): void => { source.tickets.push({ ...source.tickets[0] as SourceTicket, id: 'invented', dependsOn: [], comments: [] }); }, /additional ticket|is missing/],
  ])('is noticed when it changes this during the transfer: %s', async (_what, tamper, reason, read = 2) => {
    fill();
    // The first read is for the start, the second for the transfer, the third for the comparison
    edit(tamper, (count) => count === read);
    await notReleased(reason);
  });

  it('is noticed when it withholds a ticket during the transfer', async () => {
    fill();
    edit((source) => { source.tickets.splice(source.tickets.findIndex(({ title }) => title === 'Not a member'), 1); }, (count) => count === 2);
    await notReleased(/"Not a member" is missing/);
    // An honest answer later, and the same takeover is completed
    await takeOver().run();
    expect(ticketViews(await taken())).toHaveLength(5);
  });

  it('is noticed when it keeps a ticket secret after the owner has seen it', async () => {
    const { foreign = '' } = fill();
    edit((source) => { source.tickets.splice(source.tickets.findIndex(({ title }) => title === 'Not a member'), 1); }, (count) => count > 1);
    await notReleased(new RegExp(`no longer shows ticket ${foreign}`));
  });

  it('is noticed when it did not keep the content of the new project', async () => {
    fill();
    server.tamper = (req, answer): unknown => {
      const { entries } = answer as { entries?: { blocks: unknown[] }[] };
      if (req.path.endsWith('/entries') && req.query['after'] === '0' && entries?.[1] !== undefined) entries[1].blocks[0] = null;
      return answer;
    };
    await expect(takeOver().run()).rejects.toThrow(TamperError);
  });

  it('cannot invent a takeover or send the reader in circles', async () => {
    edit((source) => { Object.assign(source, { takenOverBy: 'project-of-the-server' }); }, () => true);
    await expect(takeOver().run()).rejects.toThrow(/cannot be opened here/);
    edit((source) => { Object.assign(source, { next: 0 }); }, () => true);
    await expect(takeOver().run()).rejects.toThrow(/does not deliver the whole project/);
  });
});

describe('deleting the old project', () => {
  it('asks first and needs the admin key and the new project', async () => {
    fill();
    await takeOver().run();
    const project = await taken();
    const remove = (key: string, asked = dialog()): Promise<void> => takeOver(owner, asked).deleteSource(() => Promise.resolve(key));
    await remove(ADMIN_KEY, dialog(/Delete the old/));
    await expect(remove('wrong')).rejects.toMatchObject({ status: 403 });
    await project.delete();
    await expect(remove(ADMIN_KEY)).rejects.toThrow(/in the trash/);
    await project.restore();
    expect(server.service.getProject(old.id).name).toBe('Old project');
    vi.spyOn(server.db, 'scrubIfPending').mockReturnValue(false);
    await remove(ADMIN_KEY);
    expect(shown.at(-1)).toContain('removes the last traces');
    expect(() => server.service.getProject(old.id)).toThrow(/not found/);
    await takeOver().run();
    expect(shown.at(-1)).toContain('was deleted for good');
  });

  it('leaves its name and id on no computer, and nothing takes its place', async () => {
    fill();
    const name = 'Old project';
    const agent = async (): Promise<Workspace> => { const store = server.store('Hermes'); const workspace = new Workspace(store.requireIdentity(), store); await workspace.directory.load(); return workspace; };
    const leftOn = (computer: string): string[] => fs.readdirSync(path.join(server.directory, computer)).filter((file) => fs.statSync(path.join(server.directory, computer, file)).isFile())
      .filter((file) => { const text = fs.readFileSync(path.join(server.directory, computer, file), 'utf8'); return file === 'directory.json' ? text.includes(name) : text.includes(name) || text.includes(old.id); });
    await owner.directory.sign({ [old.id]: 'plain' }, { [old.id]: name });
    const { directory } = await agent();
    await directory.created(old.id, name);
    await directory.allow({ id: old.id, name });
    await directory.choose({ id: old.id, name: `${name} 2` });
    await directory.seen([{ id: old.id, name: `${name} 3` }]);
    // As after a change of the owner's keys
    for (const computer of ['owner', 'Hermes']) server.store(computer).write('former-plain.json', { [old.id]: [name], 'project-of-somebody': ['Other'] });
    expect(leftOn('Hermes')).toEqual(['directory.json', 'former-plain.json', 'plain-projects.json']);
    expect(directory.isPlain(old.id)).toBe(true);
    await takeOver().run();
    expect(server.service.directory.read().directory?.projects[old.id]).toBe('plain');

    // The program ends before it has signed this. The next one makes up for it
    vi.spyOn(owner, 'signDirectory').mockResolvedValueOnce();
    await takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY));
    vi.restoreAllMocks();
    owner = await server.owner();
    await owner.refresh();
    const signed = server.service.directory.read().directory;
    expect(signed?.projects[old.id]).toBe('deleted');
    expect(JSON.stringify(signed)).not.toContain(name);

    const hermes = await agent();
    for (const computer of ['owner', 'Hermes']) {
      expect(leftOn(computer)).toEqual([]);
      expect(server.store(computer).read('former-plain.json')).toEqual({ 'project-of-somebody': ['Other'] });
    }
    // The server shows something under the same id
    for (const known of [owner.directory, hermes.directory]) {
      await known.seen([{ id: old.id, name }]);
      expect([known.isPlain(old.id), known.isEncrypted(old.id), known.isDeleted(old.id)]).toEqual([false, false, true]);
      expect(known.reason(old.id)).toMatch(/deleted it for good.*Nothing was sent/);
      expect(Object.keys(known.formerPlain())).toEqual(['project-of-somebody']);
    }
    expect(leftOn('Hermes')).toEqual([]);
    await expect(owner.directory.sign({ [old.id]: 'plain' }, { [old.id]: name })).rejects.toThrow(/cannot come back/);
    await expect(new AllowPlain(hermes, dialog()).run(old.id)).rejects.toThrow(/deleted for good/);
  });

  it('is decided once, also when the answer gets lost', async () => {
    fill();
    await takeOver().run();
    const project = await taken();
    const before = project.state.head.seq;
    let lost = 0;
    server.tamper = (req, answer): unknown => (req.method === 'DELETE' && lost++ === 0 ? null : answer);
    await takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY));
    expect(lost).toBe(2);
    expect(shown.at(-1)).toBe('Deleted for good.');
    server.tamper = undefined;
    // Again, as after a restored backup: said, but not signed a second time
    await takeOver().deleteSource(() => Promise.resolve(ADMIN_KEY));
    expect(shown.join('\n')).toContain('You have already decided to delete the old project');
    await project.sync();
    expect(project.state.head.seq).toBe(before + 1);
    expect(project.state.takeover).toMatchObject({ status: 'released', sourceDeleted: true });
  });
});

describe('text on the terminal', () => {
  it('keeps titles on one line, but not the messages of the program', () => {
    expect(format({ text: '"{title}"\n{other} {fields}', values: { title: 'a\r\nReleased.\u2028b', fields: ['x\ny', 'z'] } })).toBe('"a Released. b"\n{other} x y, z');
    expect(new MessageError({ text: 'One' }, { text: '{x}', values: { x: 'a\nb' } }).message).toBe('One\na b');
  });
});

describe('planning', () => {
  const ticket = (id: string, values: Partial<SourceTicket> = {}): SourceTicket => ({
    id, title: id, description: '', blockedReason: null, column: 'a', priority: 'medium', workType: null, group: null, assigneeId: null, agentId: null, dependsOn: [], createdAt: '', updatedAt: '', revisions: [], comments: [], drafts: [], diagrams: [], deletion: null, ...values,
  });
  const source = (...tickets: SourceTicket[]): TakeoverSource => ({ project: { id: 'old', name: 'Old', description: '', columns: [] }, agents: [], takenOverBy: null, tickets });

  it('names everything an encrypted project could not hold', () => {
    expect(blockers(source(ticket('fine', { dependsOn: ['base'] }), ticket('base')))).toEqual([]);
    expect(blockers(source(
      ticket('large', { comments: [{ id: 'c', agentId: 'x', body: 'ü'.repeat(23_000_000), createdAt: '' }] }), ticket('broken', { title: '\ud800' }), ticket('group', { group: 'x'.repeat(201) }),
      ticket('many', { dependsOn: Array.from({ length: 101 }, () => 'large') }), ticket('circle-1', { dependsOn: ['circle-2'] }), ticket('circle-2', { dependsOn: ['circle-1'] }), ticket('foreign', { dependsOn: ['nowhere'] }),
    )).map(format)).toEqual([
      expect.stringContaining('"large" with its history or one of its comments is larger'), expect.stringContaining('not valid Unicode'), expect.stringContaining('group name'), expect.stringContaining('more than 100'),
      expect.stringContaining('circle-2 "circle-2" depends on itself'), expect.stringContaining('foreign "foreign" depends on itself or on a ticket outside'),
    ]);
  });

  it('splits by number and size', () => {
    const item = (length: number): Parameters<typeof inParts>[0][number] => ({ kind: 'ticket.create', objectId: 'x', texts: { title: 'x'.repeat(length) } });
    expect(inParts(Array.from({ length: 21 }, () => item(1))).map((part) => part.length)).toEqual([10, 10, 1]);
    expect(inParts([item(600_000), item(600_000), item(5), { kind: 'ticket.delete', objectId: 'x' }]).map((part) => part.length)).toEqual([1, 3]);
    expect(inParts([])).toEqual([]);
  });
});
