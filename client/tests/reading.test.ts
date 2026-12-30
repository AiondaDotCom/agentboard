import { randomBytes, randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { entryHash } from '../../src/e2e/entry.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { addScreenshot, approveDraft, deleteDiagram, reviewDraft, saveDiagram, saveDraft } from '../src/attachments.js';
import { Chain } from '../src/chain.js';
import type { Project, Workspace } from '../src/project.js';
import { changesIn, decisionsOf, isPurgedIn, openAny, readEntry, readHistory, titlesOf, withoutRepeated, type Keys, type Read } from '../src/reading.js';
import { Restore, type ReviewedHead } from '../src/restore.js';
import { forged, keyOf } from './forge.js';
import { storedIn } from './losing.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let project: Project;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Shop', 'About', DEFAULT_COLUMNS);
});
afterEach(() => server.stop());

const keys = (): Keys => new Map(Array.from({ length: project.state.epoch }, (_, index) => [index + 1, [keyOf(project, index + 1)]]));
const stored = (): StoredEntry[] => storedIn(owner.store, project.id);
const history = (): ReturnType<typeof readHistory> =>
  readHistory(Chain.start(project.id, owner.identity).with(project.entries), (hash, entry) => owner.store.blocks(project.id, { entry, hash }), project.past.keys(), owner.identity);
const kindsOf = (all: readonly { change: { kind: string } }[]): string[] => all.map(({ change }) => change.kind);
const close = async (): Promise<void> => {
  server.db.restores.open(project.id);
  const restore = new Restore(owner);
  const [found] = (await restore.view()).projects;
  project = await restore.close(project.id, { head: found?.head as ReviewedHead });
};
/** A ticket with everything a ticket can have. */
const full = async (): Promise<string> => {
  const ticket = await project.createTicket({ title: 'Full', priority: 'high', description: 'Text' });
  await project.addComment(ticket, 'Comment');
  const draft = { ...await saveDraft(project, ticket, { title: 'Draft', html: '<p>x</p>' }), ticketId: ticket } as never;
  const shot = await addScreenshot(project, draft, { png_base64: PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64'), width: 390, height: 200, theme: 'light' });
  await reviewDraft(project, draft, { status: 'needs_changes', findings: 'Fine', screenshotIds: [shot], visuallyInspected: true });
  await approveDraft(project, draft);
  const diagram = { lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', label: 'Open', lane: 'user' }, { id: 'b', type: 'end', label: 'Done', lane: 'user' }], flows: [{ from: 'a', to: 'b' }] };
  await saveDiagram(project, ticket, { title: 'Flow', diagram });
  return ticket;
};

describe('a checked history', () => {
  it('says what was changed and decided, and leaves out what does not count and what a restore only repeats', async () => {
    await project.createTicket({ title: 'Before' });
    await close();
    const ticket = await project.createTicket({ title: 'T' });
    await owner.api.call('POST', `/projects/${project.id}/entries`, { ...forged(owner, project, { changes: [{ head: { kind: 'ticket.update', objectId: ticket }, content: { column: 'nowhere' } }] }), keys: [] });
    await project.sync();
    await project.updateTicket(ticket, { title: 'Later', priority: 'low' });
    await project.delete();
    const { changes, board } = history();
    expect(changes.map(({ kind }) => kind)).toEqual(['members.update', 'project.create', 'ticket.create', 'members.update', 'restore.close', 'ticket.create', 'ticket.update', 'project.delete']);
    expect(changes[6]).toMatchObject({ seq: 6, objectId: ticket, ticketId: ticket, texts: { title: 'Later' }, values: { priority: 'low' } });
    expect(board).toEqual(project.state);
    expect([...titlesOf(changes).values()]).toEqual(['Before', 'Later']);
    expect(titlesOf([], board)).toEqual(titlesOf(changes));
  });

  it('names every decision in the readable part', async () => {
    await project.createTicket({ title: 'T' });
    const [, entry] = project.entries as [Project['entries'][number], Project['entries'][number]];
    expect(decisionsOf(entry)).toEqual([]);
    const admin = { access: {}, owner: true, close: {}, project: { step: 'purge' }, takeover: { step: 'delete-source' } } as never;
    expect(decisionsOf({ ...entry, admin })).toEqual(['members.update', 'owner.change', 'restore.close', 'project.purge', 'takeover.delete-source']);
  });

  it('knows a ticket that was deleted for good from one that never was', async () => {
    const ticket = await project.createTicket({ title: 'T' });
    expect([isPurgedIn(project.state, ticket), isPurgedIn(project.state, randomUUID())]).toEqual([false, false]);
    await project.deleteTicket(ticket);
    await project.purgeTicket(ticket, project.state.head);
    expect(isPurgedIn(project.state, ticket)).toBe(true);
  });
});

describe('an entry nobody has checked', () => {
  it('is opened with whichever key of its epoch fits', async () => {
    await project.createTicket({ title: 'T' });
    const [, entry] = stored() as [StoredEntry, StoredEntry];
    const wrong = randomBytes(32);
    expect(kindsOf(readEntry(entry, new Map([[1, [wrong, keyOf(project)]]])))).toEqual(['ticket.create']);
    expect(changesIn(openAny(entry, new Map([[1, [wrong]]])))).toEqual([]);
    expect(changesIn(openAny(entry, new Map()))).toEqual([]);
  });

  it('gives what can be read of it, and says what cannot', async () => {
    const ticket = await project.createTicket({ title: 'T' });
    const { blocks, entry } = forged(owner, project, { changes: [
      { head: { kind: 'comment.create', objectId: 'c1', parentId: ticket }, content: { body: 'Hello' } }, { head: { kind: 7 } }, { head: { kind: 'ticket.delete', objectId: ticket } },
    ] });
    expect(readEntry({ entry, blocks }, keys())).toMatchObject([
      { seq: 3, hash: entryHash(entry), ticketId: ticket, texts: { body: 'Hello' }, unreadable: false }, { ticketId: ticket, texts: {}, change: { kind: 'ticket.delete' }, unreadable: false },
    ]);
    const [, created] = stored() as [StoredEntry, StoredEntry];
    expect(readEntry({ ...created, blocks: created.blocks.map((data, index) => (index === 0 ? data : null)) }, keys())).toMatchObject([{ ticketId: ticket, texts: {}, unreadable: true }]);
  });

  it('that ends a restore gives every ticket as the changes that lead to it, and nothing of it counts twice', async () => {
    const ticket = await full();
    const gone = await project.createTicket({ title: 'Deleted' });
    await project.deleteTicket(gone);
    const before = stored().flatMap((each) => readEntry(each, keys()));
    await close();
    const state = readEntry(stored().at(-1) as StoredEntry, keys());
    expect(kindsOf(state)).toEqual([
      'project.state', 'ticket.create', 'comment.create', 'draft.save', 'draft.screenshot', 'draft.review', 'draft.approve', 'diagram.save', 'ticket.create', 'ticket.delete',
    ]);
    expect(state[0]).toMatchObject({ ticketId: null, texts: { name: 'Shop', description: 'About' }, values: { columns: DEFAULT_COLUMNS.map(({ id }) => id) } });
    expect(state[1]).toMatchObject({ ticketId: ticket, texts: { title: 'Full', description: 'Text' }, values: { priority: 'high' } });
    // Whoever wrote each of them, and where
    for (const kind of ['comment.create', 'draft.save', 'draft.screenshot', 'diagram.save']) {
      const [first, again] = [before, state].map((all) => all.find(({ change }) => change.kind === kind));
      expect(again).toMatchObject({ author: first?.author, time: first?.time, texts: first?.texts, change: { objectId: first?.change.objectId } });
    }
    const all = withoutRepeated([...before, ...state]);
    expect(kindsOf(all).filter((kind) => !/^(ticket|project)\./.test(kind)).sort()).toEqual(['comment.create', 'diagram.save', 'draft.approve', 'draft.review', 'draft.save', 'draft.screenshot']);
  });

  it('with a damaged state gives everything else', async () => {
    const ticket = await full();
    const [diagram] = project.state.tickets.get(ticket)?.diagrams ?? [];
    await deleteDiagram(project, ticket, diagram?.id as string, 1);
    await close();
    expect(kindsOf(readEntry(stored().at(-1) as StoredEntry, keys()))).toContain('diagram.delete');
    const { entry, blocks } = forged(owner, project, { changes: [{ head: { kind: 'state.project', objectId: project.id }, content: {} }, { head: { kind: 'state.ticket', objectId: ticket }, content: { nothing: 1 } }] });
    expect(kindsOf(readEntry({ entry, blocks }, keys()))).toEqual(['project.state']);
  });
});

it('a comment whose content is gone is read from the board that was written down later', async () => {
  const ticket = await project.createTicket({ title: 'T' });
  await project.addComment(ticket, 'Hello');
  const comment = stored().at(-1) as StoredEntry;
  await close();
  const [gone, state] = [readEntry({ ...comment, blocks: comment.blocks.map((data, index) => (index === 0 ? data : null)) }, keys()), readEntry(stored().at(-1) as StoredEntry, keys())];
  const comments = (all: readonly Read[]): Read[] => withoutRepeated(all).filter(({ change }) => change.kind === 'comment.create');
  expect(comments(gone)).toMatchObject([{ unreadable: true }]);
  expect(comments([...gone, ...state])).toMatchObject([{ unreadable: false, texts: { body: 'Hello' }, seq: comment.entry.seq, hash: entryHash(comment.entry) }]);
  expect(comments([...state, ...gone])).toMatchObject([{ unreadable: false, texts: { body: 'Hello' } }]);
});
