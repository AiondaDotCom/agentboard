import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sealBlock } from '../../../src/e2e/block.js';
import type { BoardState, BoardTicket } from '../../../src/e2e/board.js';
import { signCard, type Member } from '../../../src/e2e/entry.js';
import { applyEntry, buildBoard, openEntry, stateChanges, type Step } from '../../../src/e2e/history.js';
import { generateKeyPair, type KeyPair } from '../../../src/e2e/keys.js';
import type { PackedChange } from '../../../src/e2e/payload.js';
import { isTooMuch } from '../../../src/e2e/size.js';
import type { StoredEntry } from '../../../src/e2e/wire.js';
import { change, World } from './world.js';

const [owner, hermes, iris, newOwner] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()] as [KeyPair, KeyPair, KeyPair, KeyPair];
const HERMES: Member = { agentId: 'agent-hermes', name: 'Hermes', keys: hermes.publicKeys };
const IRIS: Member = { agentId: 'agent-iris', name: 'Iris', keys: iris.publicKeys };
const MEMBERS = [HERMES, IRIS];
const [T1, T2, T3] = ['ticket-0001', 'ticket-0002', 'ticket-0003'];
const ticket = (id: string, values: Record<string, unknown> = {}): PackedChange => change('ticket.create', id, { title: id, ...values });
const update = (id: string, values: Record<string, unknown>): PackedChange => change('ticket.update', id, values);
const comment = (id: string, parentId: string, body = 'Hi'): PackedChange => change('comment.create', id, { body }, { parentId });
const remove = (id: string): PackedChange => change('ticket.delete', id);

/** What everyone has to agree on. */
const shown = ({ columns, texts, tickets, usedIds, refused, deleted, purged }: BoardState): unknown => ({ columns, texts, tickets: [...tickets], usedIds: [...usedIds].sort(), refused: [...refused.keys()], deleted, purged });
const without = (state: BoardState, id: string): BoardState => ({ ...state, tickets: new Map([...state.tickets].filter(([each]) => each !== id)) });

it('a member cannot make the board so large that nobody could write it down any more', () => {
  const world = new World(owner).start(MEMBERS);
  const fill = (index: number, size: number, author = hermes): string | undefined => {
    world.write(author, { changes: [ticket(`ticket-000${String(index)}`, { description: 'x'.repeat(size) })] });
    return world.refusal;
  };
  const large = 14 * 1024 * 1024;
  expect([1, 2, 3, 4].map((index) => fill(index, large))).toEqual([undefined, undefined, undefined, undefined]);
  expect(fill(5, large)).toMatch(/This project is full/);
  expect(world.board.tickets.size).toBe(4);
  // What is there can still be worked on and tidied up
  world.write(iris, { changes: [update(T1, { column: 'doing' }), remove(T2)] });
  expect(world.refusal).toBeUndefined();
  expect(fill(6, large, owner)).toMatch(/This project is full/);
  expect([isTooMuch([...world.board.tickets.values()]), isTooMuch(Array(5).fill({ text: 'x'.repeat(large) }))]).toEqual([false, true]);
});

describe('after removing a ticket for good', () => {
  it('the others stay exactly as they were, even if they depended on it', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1, { group: 'web', assignee: 'agent-hermes' }), ticket(T2, { dependsOn: [T1], group: 'web' })] });
    // Without T1 nobody could tell later why this does not count
    world.write(iris, { changes: [update(T2, { assignee: 'agent-iris' })] });
    world.write(iris, { changes: [update(T2, { column: 'doing' })] });
    expect([...world.board.refused.keys()]).toEqual([3, 4]);
    world.write(hermes, { changes: [remove(T1)] });
    const before = world.board;
    world.purge(T1);
    expect(shown(world.board)).toEqual(shown(without(before, T1)));
    expect(world.board.refused.size).toBe(2);
    // Nor can the group be claimed as if it had always been free
    world.write(iris, { changes: [update(T2, { assignee: 'agent-iris' }), comment('comment-01', T2)] });
    expect(world.refusal).toBeUndefined();
  });

  it('nothing of it can be read any more, and its id never comes back', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1, { description: 'secret' }), ticket(T2)] });
    world.write(iris, { changes: [comment('comment-01', T1), change('draft.save', 'draft-0001', { title: 'x' }, { parentId: T1 }, randomBytes(20_000))] });
    world.write(iris, { changes: [remove(T1)] });
    const blocks = world.blocksOf(T1);
    world.purge(T1);
    // Ticket, comment, title of the draft, and three blocks of its file
    expect(blocks).toHaveLength(6);
    expect(JSON.stringify(world.steps.map(({ content }) => content))).not.toContain('secret');
    world.write(iris, { changes: [ticket(T1)] });
    expect(world.refusal).toMatch(/already used/);
  });

  it('entries that do not count can be emptied completely, and that stays settled', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1)] });
    world.accept(iris, [sealBlock(randomBytes(9), { projectId: world.projectId, epoch: 1 }, randomBytes(32)), sealBlock(randomBytes(9), { projectId: world.projectId, epoch: 1 }, randomBytes(32))]);
    world.write(hermes, { changes: [remove(T1)] });
    world.purge(T1);
    expect(world.stored[2]?.blocks).toEqual([null, null]);
    expect(world.board.refused.get(3)).toMatch(/owner noted/);
    expect(world.board.gaps.size).toBe(0);
  });

  it('holds for any history', () => {
    let seed = 7;
    const random = (below: number): number => { seed = (seed * 48271) % 2147483647; return seed % below; };
    const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
    const seen = { refused: 0, purged: 0 };
    for (let round = 0; round < 14; round++) {
      const world = new World(owner).start(MEMBERS);
      let number = 0;
      for (let step = 0; step < 30; step++) {
        const ids = [...world.board.tickets.keys()];
        const target = ids.length === 0 ? T1 : pick(ids);
        const values = (): Record<string, unknown> => ({
          ...(random(2) === 0 ? { column: pick(['todo', 'doing', 'doing', 'done', 'nowhere']) } : {}), ...(random(3) === 0 ? { group: pick(['web', 'api', null]) } : {}),
          ...(random(2) === 0 ? { assignee: pick(['agent-hermes', 'agent-iris', null]) } : {}), ...(random(3) === 0 ? { dependsOn: [...new Set([pick([...ids, T1]), pick([...ids, T1])])] } : {}),
          ...(random(3) === 0 ? { description: 'x'.repeat(random(9000)) } : {}),
        });
        const wish = (): PackedChange => pick<() => PackedChange>([
          (): PackedChange => ticket(`ticket-${String(1000 + number++)}`, random(2) === 0 ? {} : values()), (): PackedChange => update(target, values()), (): PackedChange => update(target, values()),
          (): PackedChange => comment(`comment-${String(1000 + number++)}`, target), (): PackedChange => change('draft.save', `draft-${String(1000 + random(4))}`, { title: 'x' }, { parentId: target }, Buffer.from('html')),
          (): PackedChange => remove(target), (): PackedChange => change('project.update', world.projectId, { name: `Name ${String(step)}` }),
        ])();
        world.write(pick([hermes, iris, owner]), { changes: Array.from({ length: 1 + random(2) }, wish) });
        const deleted = [...world.board.tickets.values()].filter((each) => each.deleted !== null);
        if (deleted.length === 0 || random(2) !== 0) continue;
        const { id } = pick(deleted);
        const before = world.board;
        world.purge(id);
        expect(shown(world.board)).toEqual(shown(without(before, id)));
        seen.purged++;
      }
      seen.refused += world.board.refused.size;
    }
    expect(seen.purged).toBeGreaterThan(20);
    expect(seen.refused).toBeGreaterThan(100);
  });
});

describe('a takeover', () => {
  const origin = { origin: '{}' };
  const start = (more: readonly PackedChange[] = []): World => new World(owner).start(MEMBERS, { takeover: { step: 'start', source: 'readable' } }, more, origin);
  const items: readonly PackedChange[] = [
    change('ticket.create', T1, { title: 'One', order: 1, column: 'done', dependsOn: [T2], assignee: 'agent-iris', history: '[]', ...origin }),
    change('ticket.create', T2, { title: 'Two', order: 0, ...origin }),
    change('ticket.create', T3, { title: 'Three', order: 2, ...origin }),
    change('comment.create', 'comment-02', { body: 'second', order: 2, ...origin }, { parentId: T1 }),
    change('comment.create', 'comment-01', { body: 'first', order: 1, ...origin }, { parentId: T1 }),
    change('draft.save', 'draft-0001', { title: 'x', order: 0, ...origin }, { parentId: T1 }, Buffer.from('html')),
    change('draft.screenshot', 'shot-00001', { info: '{}', draft: 'draft-0001', order: 0, ...origin }, { parentId: T1 }, Buffer.from('png')),
    change('diagram.save', 'diagram-0001', { title: 'x', diagram: '{}', order: 0, ...origin }, { parentId: T3 }),
    change('ticket.delete', T3),
  ];
  const release = (world: World): World => { world.write(owner, { admin: { takeover: { step: 'release' } } }); return world; };
  const tidy = ({ tickets }: BoardState): unknown => [...tickets.values()].map(({ createdAt: _a, updatedAt: _b, drafts, diagrams, deleted, ...rest }) => ({ ...rest, comments: rest.comments.map(({ body }) => body), drafts: drafts.length, shots: drafts[0]?.versions[0]?.screenshots.length, diagrams: diagrams.length, isDeleted: deleted !== null }));

  it('counts all at once, no matter how it was spread over the entries', () => {
    const world = start();
    for (const item of items) world.write(owner, { changes: [item], count: 64 });
    expect(world.board.tickets.size).toBe(0);
    expect(world.board.pending).toHaveLength(items.length);
    release(world);
    expect(world.refusal).toBeUndefined();
    const other = start();
    other.write(owner, { changes: [...items].reverse() });
    release(other);
    expect(tidy(other.board)).toEqual(tidy(world.board));
    expect(tidy(world.board)).toMatchObject([
      { id: T2 }, { id: T1, column: 'done', dependsOn: [T2], assignee: 'agent-iris', comments: ['first', 'second'], drafts: 1, shots: 1, revisions: [], texts: { title: 'One', history: '[]' } }, { id: T3, isDeleted: true, diagrams: 1 },
    ]);
    // The rest of the work goes on as in any project
    world.write(iris, { changes: [update(T1, { title: 'New' })] });
    expect(world.refusal).toBeUndefined();
    const before = world.board;
    world.purge(T3);
    expect(shown(world.board)).toEqual(shown(without(before, T3)));
  });

  it('ends assignments of whoever was removed in the meantime', () => {
    const world = start();
    world.write(owner, { changes: items });
    world.write(owner, { admin: { access: world.members([HERMES], 2, ['agent-iris']) }, epoch: 2 });
    release(world);
    expect(world.ticket(T1)).toMatchObject({ assignee: null, revisions: [{ field: 'assignee', before: 'agent-iris' }] });
  });

  it.each<[string, readonly PackedChange[], RegExp]>([
    ['another kind of change', [update(T1, { order: 1 })], /does not belong to a takeover/],
    ['no place', [change('ticket.create', T1, { title: 'x', order: 'x', ...origin })], /has no place/],
    ['no place at all', [change('ticket.create', T1, { title: 'x', ...origin })], /has no place/],
    ['no origin', [change('ticket.create', T1, { title: 'x', order: 1 })], /needs its origin/],
    ['an unknown dependency', [change('ticket.create', T1, { title: 'x', order: 1, dependsOn: [T2], ...origin })], /another ticket/],
    ['a circle', [change('ticket.create', T1, { title: 'x', order: 1, dependsOn: [T2], ...origin }), change('ticket.create', T2, { title: 'x', order: 1, dependsOn: [T1], ...origin })], /circle/],
    ['a strange assignee', [change('ticket.create', T1, { title: 'x', order: 1, assignee: 1, ...origin })], /only be assigned/],
    ['a group with two agents', [change('ticket.create', T1, { title: 'x', order: 1, group: 'g', assignee: 'agent-iris', ...origin }), change('ticket.create', T2, { title: 'x', order: 1, group: 'g', assignee: 'agent-hermes', ...origin })], /already belongs/],
  ])('does not count at all with %s', (_name, given, reason) => {
    const world = start(given);
    release(world);
    expect(world.refusal).toMatch(reason);
    expect(world.board.tickets.size).toBe(0);
  });

  it('names what was lost of it, and forgets everything once it is rejected', () => {
    const world = start();
    world.write(owner, { changes: items.slice(1, 2) });
    world.write(owner, { changes: items.slice(2, 3) });
    const part = world.stored[1]?.entry.blocks.map(({ id }) => id) ?? [];
    release(world);
    world.lose((id) => part.includes(id));
    expect([...world.board.gaps]).toEqual([2]);
    expect([...world.board.tickets.keys()]).toEqual([T3]);
    const other = start();
    other.write(owner, { changes: items });
    other.write(owner, { admin: { takeover: { step: 'reject' } } });
    expect(other.board.pending).toEqual([]);
  });

  it('needs its origin', () => {
    expect(new World(owner).start([], { takeover: { step: 'start', source: 'readable' } }).refusal).toMatch(/needs its origin/);
  });
});

describe('the board as the owner writes it down', () => {
  const full = (): World => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1, { assignee: 'agent-iris', group: 'web', description: 'Text' }), ticket(T2, { dependsOn: [T1] }), ticket(T3)] });
    world.write(iris, { changes: [comment('comment-01', T1), change('draft.save', 'draft-0001', { title: 'x' }, { parentId: T1 }, Buffer.from('html')), change('diagram.save', 'diagram-0001', { title: 'x', diagram: '{}' }, { parentId: T1 })] });
    world.write(iris, { changes: [change('draft.screenshot', 'shot-00001', { info: '{}', draft: 'draft-0001' }, { parentId: T1, refers: world.head }, Buffer.from('png'))] });
    world.write(iris, { changes: [update(T1, { title: 'New' }), remove(T3)] });
    return world;
  };

  it('replaces everything before it, whatever is lost there', () => {
    const world = full();
    const before = world.board;
    const { hash } = world.head;
    world.close(before, [HERMES]);
    // The first entries are gone, and with them how it came about
    world.lose((_id, seq) => seq < 6 && seq !== 3 && seq !== 4);
    const after = world.board;
    expect(after.since).toBe(6);
    expect(shown(after)).toEqual(shown(before));
    // Iris is not back yet and keeps the ticket
    expect(world.ticket(T1).assignee).toBe('agent-iris');
    expect(hash).not.toBe(world.head.hash);
    world.write(hermes, { changes: [comment('comment-02', T2)] });
    expect(world.refusal).toBeUndefined();
    world.write(hermes, { changes: [ticket(T3)] });
    expect(world.refusal).toMatch(/already used/);
    // A single ticket can still be removed for good, although its deletion was written down with it
    const last = world.board;
    world.purge(T3);
    expect(shown(world.board)).toEqual(shown(without(last, T3)));
    world.write(hermes, { changes: [remove(T1)] });
    const beforeSecond = world.board;
    world.purge(T1);
    expect(shown(world.board)).toEqual(shown(without(beforeSecond, T1)));
  });

  it('gives new and old copies the same, also about what did not count before', () => {
    const world = full();
    world.write(hermes, { changes: [update(T1, { column: 'x' })] });
    let state = world.board;
    world.close(state, MEMBERS, { remove: { blocks: [], rejected: [world.head.seq] } });
    const step = world.steps.at(-1) as Step;
    state = applyEntry(state, step.access, step);
    expect(state).toEqual(world.board);
    expect([...state.refused.keys()]).toEqual([6]);
  });

  it('keeps ids inside of tickets, even if the owner forgot to list them', () => {
    const world = full();
    const [project, ...tickets] = stateChanges(world.board) as [PackedChange, ...PackedChange[]];
    world.close(world.board, MEMBERS, { changes: [{ ...project, content: { ...project.content, usedIds: [] } }, ...tickets] });
    expect(world.board.stuck).toBeNull();
    for (const id of ['comment-01', 'draft-0001', 'shot-00001', 'diagram-0001', T1]) {
      world.write(hermes, { changes: [ticket(id)] });
      expect(world.refusal).toMatch(/already used/);
    }
  });

  it('works for a project whose id does not look like that of a ticket', () => {
    const world = new World(owner);
    Object.assign(world, { projectId: 'Board_001', access: { ...world.access, projectId: 'Board_001' } });
    world.start(MEMBERS).write(hermes, { changes: [ticket(T1)] });
    world.close(world.board, MEMBERS);
    expect(world.board).toMatchObject({ stuck: null });
    expect(world.board.tickets.size).toBe(1);
  });

  it('names its own project', () => {
    const world = full();
    const [project, ...tickets] = stateChanges(world.board) as [PackedChange, ...PackedChange[]];
    world.close(world.board, MEMBERS, { changes: [{ ...project, head: { ...project.head, objectId: 'project-0002' } }, ...tickets] });
    expect(world.board.stuck).toMatch(/incomplete/);
  });

  it('does not make this version understand newer rules', () => {
    const world = full();
    const before = world.board;
    world.write(owner, { admin: { rules: 2 } });
    world.close(before, MEMBERS);
    expect(world.board.stuck).toMatch(/Update agentboard-client/);
  });

  it('is needed as well if new owner keys give up an epoch', () => {
    const world = full();
    const before = world.board;
    world.line = [newOwner.publicKeys, owner.publicKeys];
    world.write(newOwner, { epoch: 2, changes: stateChanges(before), admin: { owner: true, card: signCard(world.projectId, newOwner), access: world.members(MEMBERS, 2, [], newOwner), lostEpochs: [1] } });
    world.keys.delete(1);
    expect(shown(world.board)).toEqual(shown(before));
  });

  it('is refused if it breaks a rule, and then only what came before can be read', () => {
    const good = stateChanges(full().board);
    const [project, first, ...others] = good as [PackedChange, PackedChange, ...PackedChange[]];
    const content = first.content as unknown as BoardTicket;
    const [draft] = content.drafts;
    const [version] = draft?.versions ?? [];
    const withTicket = (more: Record<string, unknown>): PackedChange[] => [project, { ...first, content: { ...content, ...more } }, ...others];
    const wrong: PackedChange[][] = [
      [first], [{ ...project, content: { ...project.content, usedIds: [1] } }], [{ ...project, content: { ...project.content, columns: ['one'] } }], [project, first, first], [project, { ...first, head: { ...first.head, objectId: 'X' } }],
      withTicket({ column: 'nowhere' }), withTicket({ assignee: 'agent-nobody' }), withTicket({ dependsOn: ['ticket-0009'] }), withTicket({ dependsOn: [T2] }), withTicket({ texts: { title: 1 } }), withTicket({ comments: [{}] }), withTicket({ comments: null }),
      withTicket({ drafts: [{ id: 'x', versions: [] }] }), withTicket({ drafts: [{ id: 'x', versions: [null] }] }), withTicket({ drafts: [{ ...draft, versions: [{ ...version, file: { ...version?.file, seq: 99 } }] }] }), withTicket({ drafts: [{ ...draft, versions: [{ ...version, screenshots: [{}] }] }] }),
      withTicket({ diagrams: [{ id: 'x', versions: [{}] }] }), withTicket({ revisions: [1] }), withTicket({ deleted: { seq: 1, hash: 'x', time: 1, author: 'x' } }),
      withTicket({ priority: 'urgent' }), withTicket({ workType: 'x' }), withTicket({ group: ' ' }), withTicket({ texts: { title: '' } }), withTicket({ texts: { title: 'x', note: 'x' } }), withTicket({ dependsOn: [1] }),
      withTicket({ drafts: [{ ...draft, versions: [{ ...version, approvedAt: 'x' }] }] }), withTicket({ drafts: [{ ...draft, versions: [{ ...version, review: 1 }] }] }), withTicket({ drafts: [{ ...draft, versions: [{ ...version, file: { ...version?.file, blocks: ['x'] } }] }] }),
      // Whatever nobody knows could mean something to another version
      [{ ...project, content: { ...project.content, more: 1 } }, first], withTicket({ more: 1 }), withTicket({ comments: [{ ...content.comments[0], more: 1 }] }), withTicket({ drafts: [{ ...draft, versions: [{ ...version, file: { ...version?.file, more: 1 } }] }] }), withTicket({ drafts: [{ ...draft, versions: [{ ...version, texts: { ...version?.texts, more: 'x' } }] }] }), withTicket({ diagrams: [{ ...content.diagrams[0], versions: [{ ...content.diagrams[0]?.versions[0], texts: { ...content.diagrams[0]?.versions[0]?.texts, more: 'x' } }] }] }),
      // An id that is somewhere inside belongs to that, for good
      withTicket({ comments: [...content.comments, ...content.comments] }), withTicket({ comments: [{ ...content.comments[0], id: 'X' }] }),
    ];
    for (const changes of wrong) {
      const world = full();
      const before = world.board;
      const id = world.projectId;
      world.close(before, MEMBERS, { changes: changes.map((each) => (each.head['kind'] === 'state.project' ? { ...each, head: { ...each.head, objectId: id } } : each)) });
      expect(world.board.stuck, JSON.stringify(changes).slice(0, 300)).toMatch(/has to write it down again/);
      expect([...world.board.tickets.keys()]).toEqual([...before.tickets.keys()]);
      world.write(hermes, { changes: [ticket('ticket-0004')] });
      expect(world.board.tickets.size).toBe(3);
      world.close(before, MEMBERS);
      expect(world.board.stuck).toBeNull();
    }
  });
});

describe('what nobody can read', () => {
  it('is missing if any part of a long head is gone, and wrong if its author built it wrongly', () => {
    const world = new World(owner).start(MEMBERS);
    // So many changes that their list does not fit into one block
    const written = world.write(hermes, { changes: Array.from({ length: 200 }, (_, index) => ticket(`ticket-${String(index).padStart(4, '0')}`)) });
    const context = { projectId: world.projectId, epoch: 1 };
    const key = world.keys.get(1) as Buffer;
    world.accept(iris, [sealBlock(Buffer.from('?'), context, key), sealBlock(Buffer.from('?'), context, key)]);
    world.lose((id) => id === written.blocks[1]?.id);
    expect(world.steps.map(({ content }) => (content === 'gone' ? 'gone' : Object.keys(content).join()))).toEqual(['changes', 'gone', 'broken']);
    expect([...world.board.gaps]).toEqual([2]);
    expect([...world.board.refused.keys()]).toEqual([3]);
  });

  it('is named and changes nothing', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1), ticket(T2)] });
    world.write(hermes, { changes: [update(T1, { column: 'doing' })] });
    const [head, content] = world.stored[2]?.entry.blocks.map(({ id }) => id) ?? [];
    world.lose((id) => id === content);
    expect(world.ticket(T1)).toMatchObject({ column: 'todo', incomplete: true });
    world.lose((id) => id === head);
    expect([...world.board.gaps]).toEqual([3]);
    expect(openEntry(world.stored[1] as StoredEntry, undefined).content).toBe('gone');
    const [, second] = world.stored[1]?.entry.blocks.map(({ id }) => id) ?? [];
    world.lose((id) => id === second);
    expect(world.ticket(T1)).toMatchObject({ texts: { title: null }, incomplete: true });
    // It cannot stand in the way of others
    world.write(iris, { changes: [update(T2, { dependsOn: [T1], column: 'doing' })] });
    expect(world.refusal).toBeUndefined();
  });

  it('includes texts of comments, drafts, diagrams and the project', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1)] });
    world.write(hermes, { changes: [change('draft.save', 'draft-0001', { title: 'x' }, { parentId: T1 }, Buffer.from('html'))] });
    const { head } = world;
    world.write(hermes, { changes: [comment('comment-01', T1), change('draft.screenshot', 'shot-00001', { info: '{}', draft: 'draft-0001' }, { parentId: T1, refers: head }, Buffer.from('png')), change('project.update', world.projectId, { name: 'New' })] });
    const contents = world.steps.flatMap(({ entry, content }) => (entry.seq < 3 || content === 'gone' || !('changes' in content) ? [] : content.changes.map(({ blocks }) => blocks[0])));
    world.lose((id) => contents.includes(id));
    expect(world.ticket(T1)).toMatchObject({ incomplete: true, comments: [{ body: null }], drafts: [{ versions: [{ texts: { title: null }, screenshots: [] }] }] });
    expect(world.board.texts['name']).toBe('Board');
    expect(world.board.usedIds.has('shot-00001')).toBe(true);
  });
});

describe('newer rules', () => {
  it('stop the board, but not deletions and members', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1)] });
    const before = world.board;
    world.write(owner, { admin: { rules: 2 } });
    // At once, or something would be written that does not count
    expect(world.board.stuck).toMatch(/Update agentboard-client/);
    const own = world.write(hermes, { changes: [ticket(T2)] });
    const opened = openEntry(world.stored.at(-1) as StoredEntry, world.keys.get(own.epoch));
    for (const known of [{ ...before, rules: 2 }, world.board]) expect(() => applyEntry(known, world.access, opened, true)).toThrow(/Update agentboard-client/);
    world.write(owner, { admin: { project: { step: 'delete' } } });
    expect(world.board).toMatchObject({ stuck: expect.stringMatching(/Update agentboard-client/) as string, deleted: { seq: 5 } });
    expect(world.board.tickets.size).toBe(1);
  });
});

describe('an agent that becomes a computer of the owner', () => {
  it('loses its tickets', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1, { assignee: 'agent-iris' })] });
    world.write(owner, { admin: { access: world.members([HERMES, { ...IRIS, computer: true }]) } });
    expect(world.ticket(T1)).toMatchObject({ assignee: null, revisions: [{ field: 'assignee', before: 'agent-iris' }] });
  });
});

describe('a project that was removed for good', () => {
  it('is as empty for old copies as for new ones', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1), ticket(T2, { column: 'x' })] });
    world.write(hermes, { changes: [ticket(T3)] });
    let state = world.board;
    for (const project of [{ step: 'delete' }, { step: 'purge' }] as const) {
      world.write(owner, { admin: { project: project.step === 'purge' ? { ...project, refers: { seq: world.head.seq, hash: world.head.hash } } : project } });
      const step = world.steps.at(-1) as Step;
      state = applyEntry(state, step.access, step);
    }
    expect(state).toEqual(world.board);
    expect(state).toMatchObject({ columns: [], tickets: new Map(), texts: {} });
  });
});

describe('after a border', () => {
  it('a failed change leaves nothing behind, and the others stay', () => {
    const world = new World(owner).start(MEMBERS);
    world.write(hermes, { changes: [ticket(T1), ticket(T2, { dependsOn: [T1] }), ticket(T3)] });
    // The owner has forgotten to list this one
    world.write(hermes, { changes: [update(T1, { dependsOn: [T2] }), ticket('ticket-0004', { column: 'done', dependsOn: [T1] }), update(T2, { title: 'Second' })] });
    world.write(hermes, { changes: [remove(T3)] });
    const { seq, hash } = world.head;
    world.write(owner, { changes: [change('ticket.purge', T3, undefined, { refers: { seq, hash } })], admin: { remove: { blocks: world.blocksOf(T3), rejected: [] } } });
    const { tickets, usedIds } = world.board;
    expect([...tickets.keys()]).toEqual([T1, T2]);
    expect([tickets.get(T1)?.dependsOn, tickets.get(T2)?.texts['title'], usedIds.has('ticket-0004')]).toEqual([[], 'Second', false]);
  });

  it('many changes do not take long', () => {
    const world = new World(owner).start(MEMBERS);
    const id = (index: number): string => `ticket-${String(index).padStart(6, '0')}`;
    world.write(hermes, { changes: Array.from({ length: 4000 }, (_, index) => ticket(id(index))) });
    world.write(hermes, { changes: Array.from({ length: 4000 }, (_, index) => update(id(index), { priority: 'high' })) });
    world.write(hermes, { changes: [remove(id(0))] });
    world.purge(id(0));
    const { steps } = world;
    const start = performance.now();
    expect(buildBoard(world.projectId, owner.publicKeys, steps).tickets.size).toBe(3999);
    // Copying the board for each change took seconds
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('one entry more', () => {
  it('gives the same as reading everything again, as long as nothing is removed', () => {
    const world = new World(owner).start(MEMBERS);
    expect(buildBoard(world.projectId, owner.publicKeys, []).columns).toEqual([]);
    let state = world.board;
    for (const wish of [[ticket(T1)], [update(T1, { column: 'doing' })], [update(T1, { column: 'x' })]]) {
      world.write(hermes, { changes: wish });
      const step = world.steps.at(-1);
      if (step === undefined) throw new Error('No entry');
      state = applyEntry(state, step.access, step);
      expect(state).toEqual(world.board);
    }
  });
});

describe('an entry before it is sent', () => {
  it('tells its author why it would not count, instead of only being noted', () => {
    const world = new World(owner).start(MEMBERS);
    const before = world.board;
    world.write(hermes, { changes: [ticket(T1, { column: 'x' })] });
    const step = world.steps.at(-1);
    if (step === undefined) throw new Error('No entry');
    expect(() => applyEntry(before, step.access, step, true)).toThrow('Unknown column');
    expect(applyEntry(before, step.access, step).refused.get(2)).toBe('Unknown column');
  });
});
