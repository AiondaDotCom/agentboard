import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { sealBlock } from '../../../src/e2e/block.js';
import { filesOf } from '../../../src/e2e/attachments.js';
import { isObjectId, ticketIdOf } from '../../../src/e2e/board.js';
import type { Member } from '../../../src/e2e/entry.js';
import { generateKeyPair, type KeyPair } from '../../../src/e2e/keys.js';
import { openFile, type PackedChange } from '../../../src/e2e/payload.js';
import { change, World } from './world.js';

const owner = generateKeyPair();
const [hermes, iris] = [generateKeyPair(), generateKeyPair()];
const HERMES: Member = { agentId: 'agent-hermes', name: 'Hermes', keys: hermes.publicKeys };
const IRIS: Member = { agentId: 'agent-iris', name: 'Iris', keys: iris.publicKeys };
const [T1, T2, T3] = ['ticket-0001', 'ticket-0002', 'ticket-0003'];

let world: World;
const ticket = (id: string, values: Record<string, unknown> = {}): PackedChange => change('ticket.create', id, { title: id, ...values });
const update = (id: string, values: Record<string, unknown>): PackedChange => change('ticket.update', id, values);
const comment = (id: string, ticketId: string, content: Record<string, unknown> | undefined = { body: 'Hi' }): PackedChange => change('comment.create', id, content, { parentId: ticketId });
const project = (content: Record<string, unknown>): PackedChange => change('project.update', world.projectId, content);
const does = (author: KeyPair, ...changes: PackedChange[]): void => {
  world.write(author, { changes });
  expect(world.refusal).toBeUndefined();
};
/** Such an entry stays in the chain, changes nothing, and does not stop anybody. */
const refused = (author: KeyPair, changes: readonly PackedChange[], reason: RegExp): void => {
  const { tickets, columns, texts, usedIds } = world.board;
  world.write(author, { changes });
  expect(world.refusal).toMatch(reason);
  expect(world.board).toMatchObject({ columns, texts });
  expect([world.board.tickets, world.board.usedIds]).toEqual([tickets, usedIds]);
};

beforeEach(() => { world = new World(owner).start([HERMES, IRIS]); });

describe('building the board', () => {
  it('starts with the creation by the owner', () => {
    expect(world.board).toMatchObject({ columns: ['todo', 'doing', 'done'], texts: { name: 'Board' }, deleted: null, stuck: null });
    refused(owner, [change('project.create', world.projectId, {})], /already exists/);
    const wrong = new World(owner).start([], {}, [ticket(T1)]);
    expect(wrong.refusal).toMatch(/starts with its creation/);
  });

  it('records tickets, changes and comments with their author', () => {
    does(hermes, ticket(T1, { priority: 'high', workType: 'mechanical', group: 'web', dependsOn: [] }));
    does(iris, update(T1, { title: 'New', description: 'Text', column: 'doing' }), comment('comment-01', T1));
    const saved = world.ticket(T1);
    expect(saved).toMatchObject({ column: 'doing', priority: 'high', workType: 'mechanical', group: 'web', assignee: null, texts: { title: 'New', description: 'Text' }, comments: [{ body: 'Hi', origin: null }] });
    expect(saved.revisions.map(({ field, before, after }) => [field, before, after])).toEqual([['title', T1, 'New'], ['description', null, 'Text'], ['column', 'todo', 'doing']]);
    expect(world.board.authors.get(saved.author)?.name).toBe('Hermes');
  });

  it.each<[string, PackedChange, RegExp]>([
    ['no title', change('ticket.create', T1, { column: 'todo' }), /needs a title/],
    ['an empty title', ticket(T1, { title: '' }), /needs a title/],
    ['no content', change('ticket.create', T1), /needs content/],
    ['unknown field', ticket(T1, { position: 1 }), /Unknown ticket field/],
    ['a text that is none', ticket(T1, { description: 1 }), /Unknown ticket field/],
    ['an origin outside of a takeover', ticket(T1, { origin: '{}' }), /Unknown ticket field/],
    ['unknown column', ticket(T1, { column: 'nowhere' }), /Unknown column/],
    ['unknown priority', ticket(T1, { priority: 'huge' }), /"priority"/],
    ['unknown work type', ticket(T1, { workType: 'magic' }), /"work_type"/],
    ['empty group', ticket(T1, { group: ' ' }), /Invalid group/],
    ['endless group', ticket(T1, { group: 'x'.repeat(201) }), /Invalid group/],
    ['foreign assignee', ticket(T1, { assignee: 'agent-nobody' }), /members of the project/],
    ['no list of dependencies', ticket(T1, { dependsOn: 'x' }), /list of different tickets/],
    ['unknown dependency', ticket(T1, { dependsOn: [T2] }), /another ticket/],
    ['itself as dependency', ticket(T1, { dependsOn: [T1] }), /another ticket/],
    ['bad id', ticket('../x'), /Invalid id/],
    ['unknown ticket', update(T3, { column: 'done' }), /not found/],
    ['unknown kind', change('ticket.explode', T1), /Unknown kind/],
    ['another project', change('project.update', 'other-project', {}), /another project/],
    ['a restore by a member', change('ticket.restore', T1), /Only the owner/],
    ['an unknown part of the head', change('ticket.create', T1, { title: 'x' }, { extra: 1 }), /Malformed change/],
    ['a broken reference', change('diagram.delete', T1, undefined, { refers: { seq: 'x' } }), /Malformed change/],
    ['a kind that is none', change(1 as never, T1), /Malformed change/],
    ['content where none belongs', change('ticket.delete', T1, { a: 'x' }), /needs content, or has none/],
    ['a file at a ticket', change('ticket.create', T1, { title: 'x' }, {}, Buffer.from('x')), /Only a comment belongs/],
  ])('ignores %s', (_name, wish, reason) => { refused(hermes, [wish], reason); });

  it('goes on after an entry that cannot be read, and names its author', () => {
    world.accept(hermes, [randomBytes(10), randomBytes(10)].map((bytes) => sealBlock(bytes, { projectId: world.projectId, epoch: 1 }, world.keys.get(1) as Buffer)));
    expect(world.refusal).toBeDefined();
    world.accept(hermes, [randomBytes(10), randomBytes(10)].map((bytes) => sealBlock(bytes, { projectId: world.projectId, epoch: 1 }, randomBytes(32))));
    expect(world.refusal).toMatch(/changed/);
    refused(iris, [], /changes nothing/);
    does(iris, ticket(T1));
    expect(world.board.refused.size).toBe(3);
  });

  it('counts an entry as a whole or not at all', () => {
    refused(hermes, [ticket(T1), ticket(T2, { column: 'nowhere' })], /Unknown column/);
    does(hermes, ticket(T1));
  });

  it('uses every id once', () => {
    does(hermes, ticket(T1));
    refused(iris, [ticket(T1)], /already used/);
    refused(iris, [comment(T1, T1)], /already used/);
    refused(iris, [ticket(world.projectId)], /already used/);
    expect([T3, [T3], undefined, T3.toUpperCase()].map(isObjectId)).toEqual([true, false, false, false]);
  });

  it('does not let a change belong to anything but its own item', () => {
    does(hermes, ticket(T1), ticket(T2));
    refused(iris, [change('ticket.update', T1, { description: 'x' }, { parentId: T2 })], /Only a comment/);
    refused(iris, [change('ticket.delete', T1, undefined, { refers: world.head })], /must name a version or deletion, or must not/);
    expect(ticketIdOf({ kind: 'comment.create', objectId: 'comment-01' })).toBeNull();
    expect([ticketIdOf({ kind: 'ticket.update', objectId: T1 }), ticketIdOf({ kind: 'draft.save', objectId: 'x', parentId: T1 }), ticketIdOf({ kind: 'project.update', objectId: 'x' })]).toEqual([T1, T1, null]);
  });

  it('checks comments', () => {
    does(hermes, ticket(T1));
    for (const content of [{}, { body: ' ' }, { title: 'x' }, { body: 1 }, { body: 'x', origin: 'x' }]) refused(hermes, [comment('comment-01', T1, content)], /needs a text/);
    refused(hermes, [comment('comment-01', T2)], /not found/);
    refused(hermes, [change('comment.create', 'comment-01', { body: 'x' })], /Only a comment/);
  });

  it('keeps the dependency rule and refuses circles', () => {
    does(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }), ticket(T3, { dependsOn: [T1, T2] }));
    refused(hermes, [update(T2, { column: 'doing' })], /unfinished tickets: ticket-0001/);
    refused(hermes, [update(T1, { dependsOn: [T3] })], /circle/);
    does(hermes, update(T1, { column: 'done' }));
    does(hermes, update(T2, { column: 'doing' }));
  });

  it('lets a ticket wait in every column in front of the work', () => {
    does(owner, project({ 'column:idea': 'Idea', 'column:in_progress': 'Work', columns: ['todo', 'idea', 'in_progress', 'done'] }));
    does(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }));
    does(hermes, update(T2, { column: 'idea' }));
    refused(hermes, [update(T2, { column: 'in_progress' })], /one of these columns: todo, idea/);
  });

  it('gives a group to one agent until its tickets are finished', () => {
    does(hermes, ticket(T1, { group: 'web', assignee: 'agent-hermes' }), ticket(T2, { group: 'web' }));
    refused(iris, [update(T2, { assignee: 'agent-iris' })], /already belongs/);
    does(hermes, update(T2, { assignee: 'agent-hermes' }), update(T1, { column: 'done' }), update(T2, { column: 'done' }));
    does(iris, ticket(T3, { group: 'web', assignee: 'agent-iris' }));
  });
});

describe('project settings', () => {
  it('changes names, columns and instructions', () => {
    does(hermes, project({ name: 'New', 'column:review': 'Review', columns: ['todo', 'review', 'done'] }));
    expect(world.board.columns).toEqual(['todo', 'review', 'done']);
    expect(world.board.texts['column:doing']).toBeUndefined();
    does(hermes, project({ 'instruction:review': 'Read it' }));
    expect(world.board.texts).toMatchObject({ name: 'New', 'instruction:review': 'Read it' });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['one column', { columns: ['todo'] }, /2 to 20/],
    ['no list', { columns: 'todo' }, /2 to 20/],
    ['a column twice', { columns: ['todo', 'todo'] }, /2 to 20/],
    ['a bad column id', { columns: ['todo', 'Not ok'] }, /2 to 20/],
    ['an untitled column', { columns: ['todo', 'new'] }, /name for the project and every column/],
    ['no name', { name: '' }, /name for the project and every column/],
    ['a title without its column', { 'column:new': 'New' }, /Unknown project field/],
    ['another field', { secret: 'x' }, /Unknown project field/],
  ])('ignores %s', (_name, content, reason) => { refused(hermes, [project(content)], reason); });

  it('keeps columns that contain tickets', () => {
    does(hermes, ticket(T1, { column: 'doing', assignee: 'agent-iris' }));
    refused(hermes, [project({ columns: ['todo', 'done'] })], /still contain tickets/);
    does(hermes, change('ticket.delete', T1));
    does(hermes, project({ columns: ['todo', 'done'] }));
    does(owner, change('ticket.restore', T1));
    expect(world.ticket(T1)).toMatchObject({ column: 'todo', assignee: null, deleted: null, revisions: [{ field: 'assignee' }, { field: 'column' }] });
    refused(owner, [change('ticket.restore', T1)], /not deleted/);
  });
});

describe('members', () => {
  it('lose their tickets when the owner removes them', () => {
    does(hermes, ticket(T1, { assignee: 'agent-iris' }), ticket(T2, { assignee: 'agent-hermes' }));
    world.write(owner, { admin: { access: world.members([HERMES], 2, ['agent-iris']) }, epoch: 2 });
    expect([T1, T2].map((id) => world.ticket(id).assignee)).toEqual([null, 'agent-hermes']);
    expect(world.ticket(T1).revisions).toMatchObject([{ field: 'assignee', before: 'agent-iris', after: null, author: world.board.tickets.get(T1)?.revisions[0]?.author }]);
    refused(hermes, [update(T1, { assignee: 'agent-iris' })], /members of the project/);
  });

  it('that are computers of the owner cannot be given a ticket', () => {
    const laptop: Member = { agentId: 'laptop', name: 'Laptop', keys: generateKeyPair().publicKeys, computer: true };
    world.write(owner, { admin: { access: world.members([HERMES, IRIS, laptop]) } });
    refused(hermes, [ticket(T1, { assignee: 'laptop' })], /members of the project/);
  });
});

describe('deleting', () => {
  it('ends the dependencies in both directions', () => {
    does(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }), ticket(T3, { dependsOn: [T2] }));
    does(hermes, change('ticket.delete', T2));
    expect(world.ticket(T2)).toMatchObject({ dependsOn: [], revisions: [{ field: 'dependsOn', before: [T1], after: [] }] });
    expect(world.ticket(T3)).toMatchObject({ dependsOn: [], revisions: [{ before: [T2] }] });
    refused(hermes, [change('ticket.delete', T2)], /already deleted/);
    refused(hermes, [update(T2, { column: 'done' })], /is deleted/);
    refused(hermes, [comment('comment-01', T2)], /is deleted/);
    refused(hermes, [ticket('ticket-0004', { dependsOn: [T2] })], /another ticket/);
  });

  it('for good is only possible with the list, and for the deletion the owner saw', () => {
    does(hermes, ticket(T1), ticket(T2));
    does(hermes, change('ticket.delete', T1));
    const seen = world.head;
    const order = [change('ticket.purge', T1, undefined, { refers: seen })];
    for (const author of [hermes, owner]) refused(author, order, /needs the list/);
    world.write(owner, { changes: [change('ticket.purge', T2, undefined, { refers: seen })], admin: { remove: { blocks: [], rejected: [4] } } });
    expect(world.refusal).toMatch(/Only deleted items/);
    // The list left out entry 5. Without an order, that still removes nothing
    expect(world.ticket(T1).deleted).not.toBeNull();
    does(owner, change('ticket.restore', T1), change('ticket.delete', T1));
    world.write(owner, { changes: order, admin: { remove: { blocks: [], rejected: [world.head.seq - 1] } } });
    expect(world.refusal).toMatch(/in the meantime/);
    world.write(owner, { changes: [ticket(T3)], admin: { remove: { blocks: [], rejected: [] } } });
    expect(world.refusal).toMatch(/entry of its own/);
  });

  it('freezes a deleted project and empties one that is gone for good', () => {
    does(hermes, ticket(T1));
    world.write(hermes, { admin: { project: { step: 'delete' } } });
    expect(world.board.deleted).toMatchObject({ seq: world.head.seq });
    expect(world.board.tickets.size).toBe(1);
    world.write(owner, { admin: { project: { step: 'purge', refers: world.head } } });
    expect(world.board).toMatchObject({ purged: true, texts: {} });
    expect(world.board.tickets.size).toBe(0);
  });
});

describe('drafts and process diagrams', () => {
  const [DRAFT, SHOT, DIAGRAM] = ['draft-0001', 'shot-00001', 'diagram-0001'];
  const at = (refers?: { seq: number; hash: string }, parentId = T1): Record<string, unknown> => ({ parentId, ...(refers === undefined ? {} : { refers: { seq: refers.seq, hash: refers.hash } }) });
  const draft = (id = DRAFT, content: Record<string, unknown> = { title: 'Screen' }, more = at()): PackedChange => change('draft.save', id, content, more, Buffer.from('<p>x</p>'));
  const shot = (refers: { seq: number; hash: string } | undefined, id = SHOT, draftId = DRAFT): PackedChange => change('draft.screenshot', id, { info: '{}', draft: draftId }, at(refers), Buffer.from('png'));
  const review = (refers?: { seq: number; hash: string }, id = DRAFT): PackedChange => change('draft.review', id, { review: '{}' }, at(refers));
  const approve = (refers?: { seq: number; hash: string }): PackedChange => change('draft.approve', DRAFT, undefined, at(refers));
  const diagram = (id = DIAGRAM): PackedChange => change('diagram.save', id, { title: 'Flow', diagram: '{}' }, at());
  const removal = (refers?: { seq: number; hash: string }, id = DIAGRAM): PackedChange => change('diagram.delete', id, undefined, at(refers));
  beforeEach(() => { does(hermes, ticket(T1), ticket(T2)); });

  it('collect versions, screenshots, reviews and one approval of the owner', () => {
    does(hermes, draft());
    const first = world.head;
    does(iris, shot(first));
    does(hermes, review(first));
    does(owner, approve(first));
    const version = world.ticket(T1).drafts[0]?.versions[0];
    expect(version).toMatchObject({ ...first, texts: { title: 'Screen' }, screenshots: [{ id: SHOT, info: '{}' }], review: { text: '{}' }, approvedAt: expect.any(Number) as number });
    refused(owner, [approve(first)], /already approved/);
    const [html] = filesOf(world.ticket(T1));
    const blockOf = (id: string): Buffer | null => world.stored.flatMap(({ entry, blocks }) => entry.blocks.map((block, index) => [block.id, blocks[index]] as const)).find(([each]) => each === id)?.[1] ?? null;
    expect(openFile(html as never, blockOf, { projectId: world.projectId, epoch: 1 }, world.keys.get(1) as Buffer)?.toString()).toBe('<p>x</p>');

    does(iris, draft());
    expect(world.ticket(T1).drafts[0]?.versions[1]).toMatchObject({ review: null, approvedAt: null, screenshots: [] });
    refused(owner, [approve(first)], /newer version/);
    refused(hermes, [review(first)], /newer version/);
    does(hermes, shot(first, 'shot-00002'));
    expect(world.ticket(T1).drafts[0]?.versions[0]?.screenshots).toHaveLength(2);
  });

  it('need the right author, place, name, fields and size', () => {
    does(hermes, draft());
    const { head } = world;
    refused(hermes, [approve(head)], /Only the owner/);
    refused(hermes, [draft(), draft()], /one version only/);
    refused(hermes, [draft(DRAFT, { title: 'x' }, {} as never)], /Ticket not found/);
    refused(hermes, [draft(DRAFT, { title: 'x' }, at(undefined, T2))], /already used/);
    refused(hermes, [change('draft.save', DRAFT, { title: 'x' }, at())], /file is missing/);
    refused(hermes, [change('draft.save', DRAFT, undefined, at(), Buffer.from('x'))], /Unexpected fields/);
    refused(hermes, [change('draft.save', DRAFT, { title: 'x' }, at(), Buffer.alloc(512 * 1024 + 1))], /too large/);
    refused(hermes, [draft(DRAFT, {})], /Unexpected fields/);
    refused(hermes, [draft(DRAFT, { title: 'x'.repeat(1025) })], /"title" is too large/);
    refused(hermes, [draft(DRAFT, { title: 'x', approvedAt: 'x' })], /Unexpected fields/);
    refused(hermes, [review()], /must name a version/);
    refused(hermes, [review({ ...head, hash: 'a'.repeat(64) })], /does not exist/);
    refused(hermes, [review(head, 'draft-0009')], /Draft not found/);
    refused(hermes, [shot(head, SHOT, 'draft-0009')], /Draft not found/);
    refused(hermes, [shot(head, DRAFT)], /already used/);
  });

  it('have at most 16 screenshots for each version', () => {
    does(hermes, draft());
    const shots = Array.from({ length: 17 }, (_, index) => shot(world.head, `shot-1${String(index).padStart(4, '0')}`));
    refused(hermes, shots, /At most 16/);
  });

  it('are deleted only as the version that was read', () => {
    does(hermes, diagram());
    const first = world.head;
    does(iris, diagram());
    refused(hermes, [removal(first)], /newer version/);
    does(hermes, diagram('diagram-0002'));
    const { head } = world;
    refused(hermes, [removal(head)], /does not exist/);
    does(hermes, removal(head, 'diagram-0002'));
    expect(world.ticket(T1).diagrams).toMatchObject([{ deleted: null, versions: [{}, {}] }, { deleted: { seq: world.head.seq } }]);
    refused(hermes, [diagram('diagram-0002')], /Diagram not found/);
    refused(hermes, [removal(first, 'diagram-0003')], /Diagram not found/);
  });

  it('stay with a deleted ticket, and cannot be changed there', () => {
    does(hermes, draft());
    const { head } = world;
    does(hermes, change('ticket.delete', T1));
    for (const wish of [draft(), shot(head), review(head), diagram()]) refused(hermes, [wish], /ticket is deleted/);
    expect(filesOf(world.ticket(T1))).toHaveLength(1);
  });
});
