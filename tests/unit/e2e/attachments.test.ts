import { beforeEach, describe, expect, it } from 'vitest';
import { applyEntry, missingContent, ticketIdOf } from '../../../src/e2e/board.js';
import { checkFiles, filesOf } from '../../../src/e2e/attachments.js';
import { envelopeHash } from '../../../src/e2e/envelope.js';
import { generateKeyPair, type KeyPair } from '../../../src/e2e/keys.js';
import type { Member } from '../../../src/e2e/membership.js';
import { Forge, type Submission, type Wish } from './forge.js';

const owner = generateKeyPair();
const [hermes, iris] = [generateKeyPair(), generateKeyPair()];
const MEMBERS: Member[] = [{ agentId: 'agent-hermes', name: 'Hermes', keys: hermes.publicKeys }, { agentId: 'agent-iris', name: 'Iris', keys: iris.publicKeys }];
const [T1, T2, DRAFT, SHOT, DIAGRAM] = ['ticket-0001', 'ticket-0002', 'draft-0001', 'shot-0001', 'diagram-0001'];

let forge: Forge;
const bytes = (text: string): Buffer => Buffer.from(text);
const draft = (version = 1, wish: Partial<Wish> = {}): Wish =>
  ({ kind: 'draft.save', id: DRAFT, parentId: T1, texts: { title: 'Screen' }, versions: { title: version, html: version }, file: { field: 'html', content: bytes('<p>x</p>') }, ...wish });
const shot = (refers: Wish['refers'], wish: Partial<Wish> = {}): Wish =>
  ({ kind: 'draft.screenshot', id: SHOT, parentId: T1, texts: { info: '{}' }, values: { draft: DRAFT }, file: { field: 'png', content: bytes('png') }, refers, ...wish });
const review = (refers: Wish['refers'], version = 1): Wish => ({ kind: 'draft.review', id: DRAFT, parentId: T1, texts: { review: '{}' }, versions: { review: version }, refers });
const approve = (refers: Wish['refers']): Wish => ({ kind: 'draft.approve', id: DRAFT, parentId: T1, refers });
const diagram = (version = 1, wish: Partial<Wish> = {}): Wish => ({ kind: 'diagram.save', id: DIAGRAM, parentId: T1, texts: { title: 'Flow', diagram: '{}' }, versions: { title: version, diagram: version }, ...wish });
const removal = (refers: Wish['refers']): Wish => ({ kind: 'diagram.delete', id: DIAGRAM, parentId: T1, refers });
const refused = (author: KeyPair, wishes: Wish[], reason: RegExp, code?: string): void => {
  const before = forge.state;
  let error: unknown;
  try { forge.accept(forge.sign(author, wishes)); } catch (caught) { error = caught; }
  expect(String(error)).toMatch(reason);
  if (code !== undefined) expect(error).toMatchObject({ code });
  expect(forge.state).toBe(before);
};
const ticket = (): NonNullable<ReturnType<Forge['state']['tickets']['get']>> => forge.state.tickets.get(T1) as never;

beforeEach(() => {
  forge = new Forge(owner);
  forge.accept(forge.creation(MEMBERS));
  forge.do(hermes, { kind: 'ticket.create', id: T1, texts: { title: 'One' } }, { kind: 'ticket.create', id: T2, texts: { title: 'Two' } });
});

describe('drafts', () => {
  it('collect versions, screenshots, reviews and one approval of the owner', () => {
    const [html] = forge.do(hermes, draft()).files;
    const first = forge.state.head;
    const [png] = forge.do(iris, shot(first)).files;
    forge.do(hermes, review(first));
    forge.do(iris, review(first, 2));
    forge.do(owner, approve(first));
    const version = ticket().drafts[0]?.versions[0];
    expect(version).toMatchObject({ ...first, file: envelopeHash(html as never), screenshots: [{ id: SHOT, file: envelopeHash(png as never) }] });
    expect(version?.approvedAt).toBeGreaterThan(0);
    refused(owner, [approve(first)], /already approved/);
    expect([...filesOf(forge.state)]).toEqual([[envelopeHash(html as never), T1], [envelopeHash(png as never), T1]]);

    forge.do(iris, draft(2));
    expect(ticket().drafts).toHaveLength(1);
    // The new version starts without a review and without an approval
    expect(ticket().drafts[0]?.versions[1]).toMatchObject({ review: null, approvedAt: null, screenshots: [] });
    refused(owner, [approve(first)], /newer version/, 'outdated');
    refused(hermes, [review(first, 3)], /newer version/, 'outdated');
    forge.do(hermes, shot(first, { id: 'shot-0002' }));
    expect(ticket().drafts[0]?.versions[0]?.screenshots).toHaveLength(2);
  });

  it('are approved by nobody but the owner', () => {
    forge.do(hermes, draft());
    refused(hermes, [approve(forge.state.head)], /Only the owner/, 'forbidden');
    refused(iris, [approve(forge.state.head)], /Only the owner/, 'forbidden');
    // Nor hidden in another kind of change
    refused(hermes, [{ ...review(forge.state.head), values: { approvedAt: 1 } }], /Unexpected fields/);
    expect(ticket().drafts[0]?.versions[0]?.approvedAt).toBeNull();
  });

  it('are only saved on top of the version the author knows', () => {
    refused(hermes, [draft(2)], /changed in the meantime/, 'outdated');
    forge.do(hermes, draft());
    refused(iris, [draft(1)], /changed in the meantime/, 'outdated');
    refused(iris, [draft(3)], /changed in the meantime/, 'outdated');
    refused(iris, [draft(2), draft(3)], /one version only/);
    refused(iris, [review(forge.state.head, 2)], /changed in the meantime/, 'outdated');
  });

  it('of one ticket do not affect each other', () => {
    forge.do(hermes, draft(), draft(1, { id: 'draft-0002' }));
    const { head } = forge.state;
    // Both were saved by the same entry. The screenshot itself names its draft
    forge.do(iris, shot(head, { values: { draft: 'draft-0002' } }));
    forge.do(owner, approve(head));
    expect(ticket().drafts.map(({ id, versions: [version] }) => [id, version?.screenshots.length, version?.approvedAt !== null])).toEqual([[DRAFT, 0, true], ['draft-0002', 1, false]]);
  });

  it('need the right place, name and fields', () => {
    forge.do(hermes, draft());
    const { head } = forge.state;
    refused(hermes, [draft(2, { parentId: undefined })], /Ticket not found/);
    // A draft cannot move to another ticket: its id is used
    refused(hermes, [draft(1, { parentId: T2 })], /already used/);
    refused(hermes, [draft(2, { file: undefined })], /Unexpected fields/);
    refused(hermes, [draft(2, { bare: true })], /Unexpected fields/);
    refused(hermes, [draft(2, { refers: head })], /must name a version/);
    refused(hermes, [review(undefined)], /must name a version/);
    refused(hermes, [review({ ...head, hash: 'a'.repeat(64) })], /does not exist/, 'outdated');
    refused(hermes, [{ ...review(head), id: 'draft-0009' }], /Draft not found/, 'not_found');
    refused(hermes, [shot(head, { values: { draft: 'draft-0009' } })], /Draft not found/, 'not_found');
    refused(hermes, [shot(head, { id: DRAFT })], /already used/);
    refused(hermes, [draft(2, { texts: { title: 'x'.repeat(1025) } })], /"title" is too large/, 'invalid');
  });

  it('have at most 16 screenshots for each version', () => {
    forge.do(hermes, draft());
    const { head } = forge.state;
    const shots = Array.from({ length: 17 }, (_, index) => shot(head, { id: `shot-1${String(index).padStart(3, '0')}` }));
    refused(hermes, shots, /At most 16/);
    forge.do(hermes, ...shots.slice(1));
    refused(hermes, shots.slice(0, 1), /At most 16/);
  });
});

describe('process diagrams', () => {
  it('are saved in versions and deleted only as the version that was read', () => {
    forge.do(hermes, diagram());
    const first = forge.state.head;
    forge.do(iris, diagram(2));
    refused(hermes, [diagram(2)], /changed in the meantime/, 'outdated');
    refused(hermes, [removal(first)], /newer version/, 'outdated');
    refused(hermes, [removal(undefined)], /must name a version/);
    refused(hermes, [{ ...removal(forge.state.head), texts: { title: 'x' } }], /Unexpected fields/);
    forge.do(hermes, removal(forge.state.head));
    expect(ticket().diagrams).toMatchObject([{ id: DIAGRAM, versions: [{}, {}], deleted: { ...forge.state.head } }]);
    refused(hermes, [diagram(3)], /Diagram not found/, 'not_found');
    refused(hermes, [{ ...removal(first), id: 'diagram-0002' }], /Diagram not found/, 'not_found');
  });
});

describe('deleting', () => {
  it('hides everything with the ticket, brings it back and removes it for good', () => {
    forge.do(hermes, draft());
    const { head } = forge.state;
    forge.do(hermes, diagram());
    forge.do(hermes, { kind: 'ticket.delete', id: T1 });
    for (const wish of [draft(2), shot(head), review(head), diagram(2)]) refused(hermes, [wish], /ticket is deleted/);
    refused(owner, [approve(head)], /ticket is deleted/);
    expect(filesOf(forge.state).size).toBe(1);
    forge.do(owner, { kind: 'ticket.restore', id: T1 });
    forge.do(owner, approve(head));
    forge.do(hermes, { kind: 'ticket.delete', id: T1 });
    forge.do(owner, { kind: 'ticket.purge', id: T1, refers: forge.state.head });
    expect(filesOf(forge.state).size).toBe(0);
    refused(hermes, [draft(1, { parentId: T2 })], /already used/);
  });

  it('accepts missing content, but names its ticket until it is removed for good', () => {
    const reader = new Forge(owner);
    Object.assign(forge, { state: { ...forge.state } });
    reader.state = forge.state;
    const steps = [forge.do(hermes, draft())];
    const { head } = forge.state;
    steps.push(forge.do(hermes, shot(head)), forge.do(hermes, review(head)), forge.do(owner, approve(head)), forge.do(hermes, diagram()), forge.do(hermes, removal(forge.state.head)));
    const flags = steps.map(({ entry }) => reader.accept({ entry, contents: [null] }).tickets.get(T1)?.incomplete);
    expect(flags).toEqual([true, true, true, true, true, true]);
    expect(missingContent(reader.state)).toEqual([T1]);
    expect(reader.state.tickets.get(T1)?.drafts[0]?.versions[0]).toMatchObject({ sealed: { title: { version: 1, ct: '' } }, screenshots: [], review: { text: { ct: '' } } });
    expect(reader.state.usedIds.has(SHOT)).toBe(true);
    for (const { entry } of steps) for (const change of entry.changes) expect(ticketIdOf(change)).toBe(T1);
  });
});

describe('content', () => {
  it('cannot be left out silently', () => {
    const { entry } = forge.sign(hermes, [draft()]);
    expect(() => forge.accept({ entry, contents: [{}] })).toThrow();
  });
});

describe('files', () => {
  const check = ({ entry, contents, files }: Submission, given: readonly unknown[] = files): unknown => {
    applyEntry(forge.state, entry, contents, owner.publicKeys);
    return checkFiles(entry, contents, given, hermes.publicKeys);
  };

  it('must be exactly those that were signed', () => {
    const submission = forge.sign(hermes, [draft(), { kind: 'ticket.update', id: T2, texts: { title: 'New' } }]);
    const [file] = submission.files;
    expect(check(submission)).toEqual([{ hash: envelopeHash(file as never), ticketId: T1, envelope: file }]);
    expect(() => check(submission, [])).toThrow(/do not match/);
    expect(() => check(submission, [file, file])).toThrow(/do not match/);
    expect(() => check(submission, ['plain text'])).toThrow(/encrypted envelope/);
    expect(() => check(submission, forge.sign(hermes, [draft()]).files)).toThrow(/"html" was changed/);
    expect(() => check(submission, [submission.contents[0]?.sealed?.['title']])).toThrow(/"html" was changed/);
  });

  it('must have the right author, place, version and size', () => {
    // The hash is right, because the author signed an entry around a foreign file
    const [foreign] = forge.sign(iris, [draft()]).files;
    const own = forge.sign(hermes, [draft()]);
    const change = own.entry.changes[0];
    const entry = { ...own.entry, changes: [{ ...change, sealed: { ...change?.sealed, html: envelopeHash(foreign as never) } }] };
    expect(() => checkFiles(entry as never, own.contents, [foreign], hermes.publicKeys)).toThrow(/Signature of "html"/);
    expect(() => check(forge.sign(hermes, [draft(1, { versions: { title: 1, html: 2 } })]))).toThrow(/another version/);
    expect(() => check(forge.sign(hermes, [draft(1, { file: { field: 'html', content: Buffer.alloc(512 * 1024 + 1) } })]))).toThrow(/"html" is too large/);
    expect(() => check(forge.sign(hermes, [draft(1, { file: { field: 'html', content: Buffer.alloc(512 * 1024) } })]))).not.toThrow();
  });

  it('must belong to the key of the entry', () => {
    const own = forge.sign(hermes, [draft()]);
    const contents = [{ sealed: { title: { ...own.contents[0]?.sealed?.['title'], epoch: 2 } } }];
    for (const given of [contents, [null]]) expect(() => checkFiles(own.entry, given as never, own.files, hermes.publicKeys)).toThrow(/another version/);
  });
});
