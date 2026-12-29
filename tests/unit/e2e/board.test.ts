import { beforeEach, describe, expect, it } from 'vitest';
import { applyEntry, isObjectId, missingContent, ticketIdOf } from '../../../src/e2e/board.js';
import { parseEntry } from '../../../src/e2e/chain.js';
import { generateKeyPair, type KeyPair } from '../../../src/e2e/keys.js';
import type { Member } from '../../../src/e2e/membership.js';
import { Forge, type Wish } from './forge.js';

const owner = generateKeyPair();
const [hermes, iris, stranger] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
const HERMES: Member = { agentId: 'agent-hermes', name: 'Hermes', keys: hermes.publicKeys };
const IRIS: Member = { agentId: 'agent-iris', name: 'Iris', keys: iris.publicKeys };
const [T1, T2, T3] = ['ticket-0001', 'ticket-0002', 'ticket-0003'];

let forge: Forge;
const ticket = (id: string, values: Wish['values'] = {}): Wish => ({ kind: 'ticket.create', id, texts: { title: id }, values });
const change = (id: string, values: NonNullable<Wish['values']>): Wish => ({ kind: 'ticket.update', id, values });
const refused = (author: KeyPair, wishes: Wish[], reason: RegExp, overrides = {}): void => {
  const before = forge.state;
  expect(() => forge.accept(forge.sign(author, wishes, overrides))).toThrow(reason);
  expect(forge.state).toBe(before);
};

beforeEach(() => {
  forge = new Forge(owner);
  forge.accept(forge.creation([HERMES, IRIS]));
});

describe('building the board from signed entries', () => {
  it('starts with the creation by the owner', () => {
    expect(forge.state).toMatchObject({ epoch: 1, columns: ['todo', 'doing', 'done'], deleted: null });
    refused(owner, [{ kind: 'project.create', texts: { name: 'x' } }], /starts with its creation/);
    const fresh = new Forge(owner);
    expect(() => fresh.accept(fresh.sign(owner, [ticket(T1)]))).toThrow(/starts with its creation/);
    expect(() => fresh.accept(fresh.sign(owner, [{ kind: 'project.create', texts: { name: 'x', 'column:a': 'a', 'column:b': 'b' }, values: { columns: ['a', 'b'] } }]))).toThrow(/needs a member list/);
    expect(() => fresh.accept(fresh.sign(owner, [{ kind: 'project.create', texts: { name: 'x', 'column:a': 'a', 'column:b': 'b' }, values: { columns: ['a', 'b'] } }, { kind: 'members.update', members: [] }, { kind: 'project.create' }]))).toThrow(/already exists/);
  });

  it('records tickets, changes and comments with their author', () => {
    forge.do(hermes, ticket(T1, { priority: 'high', workType: 'mechanical', group: 'web', dependsOn: [] }));
    forge.do(iris, { kind: 'ticket.update', id: T1, texts: { title: 'New', description: 'Text' }, values: { column: 'doing' } });
    forge.do(iris, { kind: 'comment.create', id: 'comment-01', parentId: T1, texts: { body: 'Hi' } });
    const saved = forge.state.tickets.get(T1);
    expect(saved).toMatchObject({ column: 'doing', priority: 'high', workType: 'mechanical', group: 'web', assignee: null });
    expect(saved?.revisions.map(({ field, before, after }) => [field, field === 'column' ? [before, after] : typeof before])).toEqual([['title', 'object'], ['description', 'object'], ['column', ['todo', 'doing']]]);
    expect(saved?.comments).toHaveLength(1);
    expect(forge.state.authors.get(saved?.author ?? '')?.name).toBe('Hermes');
  });

  it.each<[string, Wish, RegExp]>([
    ['no title', { kind: 'ticket.create', id: T1, values: { column: 'todo' } }, /needs a title/],
    ['unknown text field', { kind: 'ticket.create', id: T1, texts: { title: 'x', note: 'x' } }, /Unknown ticket field/],
    ['unknown value field', ticket(T1, { position: 1 }), /Unknown ticket field/],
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
    ['unknown ticket', change(T3, { column: 'done' }), /not found/],
    ['unknown kind', { kind: 'ticket.explode', id: T1 }, /Unknown kind/],
    ['another project', { kind: 'project.delete', id: 'other-project' }, /another project/],
    ['no change at all', { kind: 'ticket.restore', id: T1 }, /Only the owner/],
  ])('refuses %s', (_name, wish, reason) => { refused(hermes, [wish], reason); });

  it('takes entries without texts and values', () => {
    refused(hermes, [{ kind: 'ticket.create', id: T1, bare: true }], /needs a title/);
    forge.do(hermes, ticket(T1), { kind: 'project.update', bare: true });
    forge.do(hermes, { kind: 'ticket.update', id: T1, bare: true });
    expect(forge.state.tickets.get(T1)?.revisions).toEqual([]);
  });

  it('uses every id once', () => {
    forge.do(hermes, ticket(T1));
    refused(iris, [ticket(T1)], /already used/);
    refused(iris, [{ kind: 'comment.create', id: T1, parentId: T1, texts: { body: 'x' } }], /already used/);
  });

  it('does not let a change belong to anything but its own item', () => {
    forge.do(hermes, ticket(T1), ticket(T2));
    // Removing T2 for good would take the change of T1 with it
    refused(iris, [{ kind: 'ticket.update', id: T1, parentId: T2, texts: { description: 'x' } }], /Only a comment/);
    refused(iris, [{ kind: 'ticket.delete', id: T1, refers: forge.state.head }], /refers to a deletion/);
    refused(iris, [{ kind: 'ticket.delete', id: T1, texts: { note: 'x' } }], /has no content/);
    refused(iris, [{ kind: 'ticket.create', id: forge.projectId, texts: { title: 'x' } }], /already used/);
    refused(iris, [ticket(T3.toUpperCase())], /Invalid id/);
    expect([T3, [T3], undefined].map(isObjectId)).toEqual([true, false, false]);
    const { entry } = forge.sign(iris, [{ kind: 'ticket.delete', id: T1 }]);
    const { contents } = forge.sign(iris, [ticket(T3)]);
    expect(() => forge.accept({ entry, contents })).toThrow(/does not match/);
  });

  it('checks comments', () => {
    forge.do(hermes, ticket(T1));
    refused(hermes, [{ kind: 'comment.create', id: 'comment-01', parentId: T1, bare: true }], /needs a text/);
    const comment = (wish: Partial<Wish>): Wish => ({ kind: 'comment.create', id: 'comment-01', parentId: T1, texts: { body: 'x' }, ...wish });
    refused(hermes, [comment({ parentId: T2 })], /not found/);
    refused(hermes, [comment({ parentId: undefined })], /not found/);
    expect(ticketIdOf({ kind: 'comment.create', objectId: 'comment-01' })).toBeNull();
    refused(hermes, [comment({ texts: { title: 'x' } })], /needs a text/);
    refused(hermes, [comment({ values: { column: 'x' } })], /needs a text/);
    refused(hermes, [comment({ texts: undefined })], /needs a text/);
  });

  it('keeps the dependency rule and refuses circles', () => {
    forge.do(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }), ticket(T3, { dependsOn: [T1, T2] }));
    refused(hermes, [change(T2, { column: 'doing' })], /unfinished tickets: ticket-0001/);
    refused(hermes, [change(T1, { dependsOn: [T3] })], /circle/);
    forge.do(hermes, change(T1, { column: 'done' }));
    forge.do(hermes, change(T2, { column: 'doing' }));
    expect(forge.state.tickets.get(T2)?.column).toBe('doing');
  });

  it('lets a ticket wait in every column in front of the work', () => {
    const columns = ['todo', 'idea', 'in_progress', 'done'];
    forge.do(owner, { kind: 'project.update', id: forge.state.projectId, texts: { 'column:idea': 'Idea', 'column:in_progress': 'Work' }, values: { columns } });
    forge.do(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }));
    forge.do(hermes, change(T2, { column: 'idea' }));
    refused(hermes, [change(T2, { column: 'in_progress' })], /one of these columns: todo, idea/);
  });

  it('gives a group to one agent until its tickets are finished', () => {
    forge.do(hermes, ticket(T1, { group: 'web', assignee: 'agent-hermes' }), ticket(T2, { group: 'web' }));
    refused(iris, [change(T2, { assignee: 'agent-iris' })], /already belongs/);
    forge.do(hermes, change(T2, { assignee: 'agent-hermes' }), change(T1, { column: 'done' }), change(T2, { column: 'done' }));
    forge.do(iris, ticket(T3, { group: 'web', assignee: 'agent-iris' }));
    expect(forge.state.tickets.get(T3)?.assignee).toBe('agent-iris');
  });
});

describe('project settings', () => {
  it('changes names and columns', () => {
    forge.do(hermes, { kind: 'project.update', texts: { name: 'New', 'column:review': 'Review' }, values: { columns: ['todo', 'review', 'done'] } });
    expect(forge.state.columns).toEqual(['todo', 'review', 'done']);
    // Back again: the version of the old title goes on
    forge.do(hermes, { kind: 'project.update', texts: { 'column:doing': 'Doing' }, values: { columns: ['todo', 'doing', 'done'] } });
    expect(forge.state.sealed['column:doing']?.version).toBe(2);
  });

  it('keeps an instruction for each column', () => {
    forge.do(hermes, { kind: 'project.update', texts: { 'instruction:doing': 'Build it' } });
    expect(forge.state.sealed['instruction:doing']).toMatchObject({ version: 1 });
  });

  it.each<[string, Wish, RegExp]>([
    ['one column', { kind: 'project.update', values: { columns: ['todo'] } }, /2 to 20/],
    ['no list', { kind: 'project.update', values: { columns: 'todo' } }, /2 to 20/],
    ['a column twice', { kind: 'project.update', values: { columns: ['todo', 'todo'] } }, /2 to 20/],
    ['a bad column id', { kind: 'project.update', values: { columns: ['todo', 'Not ok'] } }, /2 to 20/],
    ['an untitled column', { kind: 'project.update', values: { columns: ['todo', 'new'] } }, /name for the project and every column/],
    ['a title without its column', { kind: 'project.update', texts: { 'column:new': 'New' } }, /Unknown project field/],
    ['an instruction without its column', { kind: 'project.update', texts: { 'instruction:new': 'x' } }, /Unknown project field/],
    ['another text', { kind: 'project.update', texts: { secret: 'x' } }, /Unknown project field/],
    ['another value', { kind: 'project.update', values: { owner: 'x' } }, /Unknown project field/],
  ])('refuses %s', (_name, wish, reason) => { refused(hermes, [wish], reason); });

  it('keeps columns that contain tickets', () => {
    forge.do(hermes, ticket(T1, { column: 'doing' }));
    refused(hermes, [{ kind: 'project.update', values: { columns: ['todo', 'done'] } }], /still contain tickets/);
    forge.do(hermes, { kind: 'ticket.delete', id: T1 });
    forge.do(hermes, { kind: 'project.update', values: { columns: ['todo', 'done'] } });
    forge.do(owner, { kind: 'ticket.restore', id: T1 });
    expect(forge.state.tickets.get(T1)?.column).toBe('todo');
  });
});

describe('deleting', () => {
  it('hides a ticket, ends its dependencies and restores it unassigned', () => {
    forge.do(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }));
    forge.do(hermes, ticket(T3, { assignee: 'agent-hermes' }), { kind: 'ticket.delete', id: T1 }, { kind: 'ticket.delete', id: T2 });
    expect(forge.state.tickets.get(T2)?.dependsOn).toEqual([]);
    forge.do(hermes, change(T3, { column: 'doing' }), { kind: 'ticket.delete', id: T3 });
    refused(hermes, [change(T3, { column: 'todo' })], /is deleted/);
    refused(hermes, [{ kind: 'ticket.delete', id: T3 }], /already deleted/);
    refused(hermes, [{ kind: 'comment.create', id: 'comment-01', parentId: T3, texts: { body: 'x' } }], /is deleted/);
    refused(hermes, [ticket('ticket-0004', { dependsOn: [T3] })], /another ticket/);
    refused(hermes, [{ kind: 'ticket.restore', id: T3 }], /Only the owner/);
    forge.do(owner, { kind: 'ticket.restore', id: T3 });
    expect(forge.state.tickets.get(T3)).toMatchObject({ deleted: null, assignee: null, column: 'todo' });
    refused(owner, [{ kind: 'ticket.restore', id: T3 }], /not deleted/);
  });

  it('ends the dependencies of a deleted ticket itself', () => {
    forge.do(hermes, ticket(T1), ticket(T2, { dependsOn: [T1] }));
    forge.do(hermes, { kind: 'ticket.delete', id: T2 });
    expect(forge.state.tickets.get(T2)).toMatchObject({ dependsOn: [], revisions: [{ field: 'dependsOn', before: [T1], after: [] }] });
  });

  it('removes for good only the deletion the owner saw', () => {
    forge.do(hermes, ticket(T1));
    refused(owner, [{ kind: 'ticket.purge', id: T1, refers: forge.state.head }], /Only deleted/);
    forge.do(hermes, { kind: 'ticket.delete', id: T1 });
    const seen = forge.state.head;
    refused(hermes, [{ kind: 'ticket.purge', id: T1, refers: seen }], /Only the owner/);
    refused(owner, [{ kind: 'ticket.purge', id: T1 }], /in the meantime/);
    forge.do(owner, { kind: 'ticket.restore', id: T1 }, { kind: 'ticket.delete', id: T1 });
    refused(owner, [{ kind: 'ticket.purge', id: T1, refers: seen }], /in the meantime/);
    refused(owner, [{ kind: 'ticket.purge', id: T1, refers: { ...forge.state.head, hash: seen.hash } }], /in the meantime/);
    forge.do(owner, { kind: 'ticket.purge', id: T1, refers: forge.state.head });
    expect(forge.state.tickets.size).toBe(0);
    refused(hermes, [ticket(T1)], /already used/);
  });

  it('freezes a deleted project except for what the owner needs', () => {
    forge.do(hermes, ticket(T1, { assignee: 'agent-iris' }));
    refused(owner, [{ kind: 'project.restore' }], /not deleted/);
    forge.do(hermes, { kind: 'project.delete' });
    refused(hermes, [ticket(T2)], /project is deleted/);
    refused(hermes, [change(T1, { assignee: null })], /project is deleted/);
    refused(owner, [{ kind: 'project.delete' }], /project is deleted/);
    forge.accept(forge.sign(owner, [{ kind: 'members.update', members: [HERMES] }, change(T1, { assignee: null })], { epoch: 2 }));
    refused(hermes, [{ kind: 'project.restore' }], /Only the owner/);
    forge.do(owner, { kind: 'project.restore' });
    forge.do(hermes, { kind: 'project.delete' });
    forge.do(owner, { kind: 'project.purge', refers: forge.state.head });
    expect(forge.state).toMatchObject({ purged: true, sealed: {} });
    refused(owner, [{ kind: 'project.restore' }], /removed for good/);
  });
});

describe('members', () => {
  it('needs a new key and free tickets when somebody leaves', () => {
    forge.do(hermes, ticket(T1, { assignee: 'agent-iris' }));
    refused(owner, [{ kind: 'members.update', members: [HERMES] }], /new epoch/);
    refused(owner, [{ kind: 'members.update', members: [HERMES] }], /former member/, { epoch: 2 });
    forge.accept(forge.sign(owner, [{ kind: 'members.update', members: [HERMES] }, change(T1, { assignee: null })], { epoch: 2 }));
    refused(iris, [ticket(T2)], /unknown member/);
    refused(hermes, [ticket(T2)], /another epoch/, { epoch: 1 });
    refused(hermes, [change(T1, { column: 'doing' })], /another epoch/, { epoch: 1 });
    expect([...forge.state.authors.values()].map((author) => author.name)).toContain('Iris');
  });

  it('is only for the owner', () => {
    refused(hermes, [{ kind: 'members.update', members: [HERMES] }], /Only the owner/);
    refused(stranger, [ticket(T1)], /unknown member/);
    const { entry } = forge.sign(owner, [{ kind: 'members.update', members: [HERMES, IRIS] }]);
    expect(() => forge.accept({ entry, contents: [{}] })).toThrow(/list is missing/);
    const other = forge.sign(owner, [{ kind: 'members.update', members: [IRIS, HERMES] }]);
    expect(() => forge.accept({ entry, contents: other.contents })).toThrow(/list was changed/);
  });
});

describe('content that does not match', () => {
  it('refuses exchanged, missing and additional content', () => {
    const { entry, contents } = forge.sign(hermes, [ticket(T1, { column: 'doing' })]);
    const [content] = contents;
    const other = forge.sign(hermes, [ticket(T1, { column: 'done' })]).contents[0];
    for (const [given, reason] of [
      [{ ...content, sealed: {} }, /does not match/], [{ ...content, plain: undefined }, /does not match/],
      [{ ...content, plain: other?.plain }, /Value of "column" was changed/], [{ ...content, sealed: other?.sealed }, /Content of "title" was changed/],
    ] as const) expect(() => applyEntry(forge.state, entry, [given as never], owner.publicKeys)).toThrow(reason);
    expect(() => applyEntry(forge.state, entry, [], owner.publicKeys)).toThrow(/does not match the signed changes/);
  });

  it('refuses content of another author, epoch, place or version', () => {
    forge.do(hermes, ticket(T1));
    refused(iris, [{ kind: 'ticket.update', id: T1, texts: { title: 'x' }, textAuthor: hermes }], /Signature of "title"/);
    refused(iris, [{ kind: 'ticket.update', id: T1, texts: { title: 'x' }, textEpoch: 2 }], /"title" uses the key of another epoch/);
    // Iris signs an entry around an envelope that Hermes wrote
    const foreign = forge.sign(hermes, [{ kind: 'ticket.update', id: T1, texts: { title: 'x' } }]);
    const own = forge.sign(iris, [{ kind: 'ticket.update', id: T1, texts: { title: 'x' } }]);
    const wrapped = { ...own, entry: { ...own.entry, changes: foreign.entry.changes } };
    expect(() => forge.accept({ ...wrapped, contents: foreign.contents })).toThrow(/Signature of the entry/);
    refused(hermes, [{ kind: 'ticket.update', id: T1, texts: { title: 'x' }, versions: { title: 1 } }], /Unexpected version/);
    refused(hermes, [{ kind: 'ticket.update', id: T1, texts: { title: 'x' }, versions: { title: 3 } }], /Unexpected version/);
  });

  it('accepts missing content but names it until it is removed for good', () => {
    const steps = [
      forge.do(hermes, ticket(T1, { assignee: 'agent-hermes', group: 'web', column: 'doing' }), ticket(T2, { dependsOn: [] })),
      forge.do(iris, { kind: 'comment.create', id: 'comment-01', parentId: T1, texts: { body: 'x' } }),
      forge.do(iris, { kind: 'project.update', texts: { name: 'x' } }),
      forge.do(hermes, change(T2, { dependsOn: [T1] })),
      forge.do(hermes, { kind: 'ticket.delete', id: T1 }),
    ];
    const reader = new Forge(owner);
    Object.assign(reader, { projectId: forge.projectId, state: { ...reader.state, projectId: forge.projectId } });
    reader.accept(firstEntry);
    reader.accept({ entry: steps[0]?.entry as never, contents: [null, steps[0]?.contents[1] ?? null] });
    reader.accept({ entry: steps[1]?.entry as never, contents: [null] });
    reader.accept({ entry: steps[2]?.entry as never, contents: [null] });
    expect(missingContent(reader.state)).toEqual([forge.projectId, T1]);
    reader.accept(steps[3] as never);
    reader.accept(steps[4] as never);
    reader.accept(forge.do(owner, { kind: 'ticket.purge', id: T1, refers: forge.state.head }));
    expect(missingContent({ ...reader.state, incomplete: false })).toEqual([]);
  });

  let firstEntry: ReturnType<Forge['creation']>;
  beforeEach(() => {
    forge = new Forge(owner);
    firstEntry = forge.creation([HERMES, IRIS]);
    forge.accept(firstEntry);
  });
});

describe('entries from outside', () => {
  it('keeps what belongs to an entry and refuses everything malformed', () => {
    const { entry } = forge.sign(owner, [{ ...ticket(T1), parentId: 'parent-01', refers: { seq: 1, hash: 'a'.repeat(64) } }, { kind: 'ticket.delete', id: T1 }]);
    const plainChange = { kind: 'x', objectId: 'y' };
    expect(parseEntry({ ...entry, extra: 1, changes: [{ ...entry.changes[0], extra: 1 }, entry.changes[1]] })).toEqual(entry);
    expect(parseEntry({ ...entry, prev: '', changes: [plainChange] }).changes).toEqual([plainChange]);
    for (const wrong of [
      null, [], 'x', { ...entry, v: 2 }, { ...entry, projectId: '' }, { ...entry, prev: 'x' }, { ...entry, seq: -1 }, { ...entry, time: 0.5 }, { ...entry, changes: {} }, { ...entry, sig: null },
      { ...entry, author: 'x' }, { ...entry, sig: { ...entry.sig, ed25519: 'AA==' } }, { ...entry, changes: [null] }, { ...entry, changes: [{ kind: 1 }] }, { ...entry, changes: [{ ...plainChange, parentId: 1 }] },
      { ...entry, changes: [{ ...plainChange, refers: { seq: 1 } }] }, { ...entry, changes: [{ ...plainChange, sealed: [] }] }, { ...entry, changes: [{ ...plainChange, plain: { a: 'x' } }] },
    ]) expect(() => parseEntry(wrong)).toThrow();
  });
});
