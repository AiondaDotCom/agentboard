import { randomFillSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { PNG } from 'pngjs';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { Project as OldProject } from '../../src/types.js';
import { diagramVersions, draftView } from '../src/attachment-view.js';
import { format } from '../src/message.js';
import type { Project, Workspace } from '../src/project.js';
import { blockers } from '../src/take-over-plan.js';
import { withFormerRefs } from '../src/take-over-attachments.js';
import { TakeOver } from '../src/take-over.js';
import { activityViews, ticketViews } from '../src/view.js';
import { submit } from './forge.js';
import { answering, TestServer } from './server.js';

const png = (width: number): string => {
  const image = new PNG({ width, height: 200 });
  // Noise, so that it is as large as a real one
  randomFillSync(image.data);
  return PNG.sync.write(image).toString('base64');
};
const FLOW = {
  lanes: [{ id: 'user', name: 'User' }],
  nodes: [{ id: 'a', type: 'start', label: 'Go', lane: 'user' }, { id: 'b', type: 'end', label: 'End', lane: 'user' }],
  flows: [{ from: 'a', to: 'b' }],
};

let server: TestServer;
let owner: Workspace;
let old: OldProject;
let shown: string[];
let hermes: string;
let ticketId: string;
let draftId: string;
let shotId: string;

const takeOver = (no?: RegExp): TakeOver => new TakeOver(owner, old.id, answering(shown, no));
const taken = async (): Promise<Project> => (await owner.refresh()).find(({ state }) => state.takeover?.source === old.id) as Project;
const isFile = (req: Request): boolean => req.originalUrl.includes('/drafts/');

beforeEach(async () => {
  shown = [];
  server = await new TestServer().start();
  owner = await server.owner();
  const { service } = server;
  hermes = service.createAgent('Hermes').id;
  old = service.createProject('Old project');
  ticketId = service.createTicket(old.id, 'With files').id;
  const { htmlDrafts, processDiagrams } = service;
  const first = htmlDrafts.save(old.id, ticketId, 'Screen', '<p>first</p>', hermes);
  draftId = first.id;
  htmlDrafts.save(old.id, ticketId, 'Screen', '<p>zweite ü</p>', hermes, draftId, 1);
  const shots = ([[390, 'light'], [390, 'dark'], [1280, 'light'], [1280, 'dark']] as const)
    .map(([width, theme]) => htmlDrafts.screenshot(old.id, ticketId, draftId, 2, { png_base64: png(width), width, height: 200, theme }, hermes).id);
  shotId = shots[0] ?? '';
  htmlDrafts.review(old.id, ticketId, draftId, 2, 'passed', 'Looks good', shots, true, hermes);
  htmlDrafts.approve(old.id, ticketId, draftId, 2);
  const flow = processDiagrams.save(old.id, ticketId, 'Flow', FLOW, hermes);
  // The new step gets S3, although it is the second one
  processDiagrams.save(old.id, ticketId, 'Flow', {
    ...FLOW, nodes: [FLOW.nodes[0], { id: 'c', type: 'task', label: 'Work', lane: 'user' }, FLOW.nodes[1]], flows: [{ from: 'a', to: 'c' }, { from: 'c', to: 'b' }],
  }, hermes, flow.id, 1);
  const gone = service.createTicket(old.id, 'Deleted').id;
  htmlDrafts.save(old.id, gone, 'Of a deleted ticket', '<p>gone</p>', hermes);
  service.deleteTicket(old.id, gone);
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

describe('attachments in a takeover', () => {
  it('come along in their latest version, without a review or an approval', async () => {
    await takeOver().run();
    const project = await taken();
    expect(project.state.takeover?.status).toBe('released');
    expect(shown.join('\n')).toContain('drafts: 2 · screenshots: 4 · process diagrams: 1');
    const id = ticketViews(project)[0]?.id ?? '';
    const ticket = project.requireTicket(id);
    const [draft] = ticket.drafts;
    expect(draft?.versions).toHaveLength(1);
    const view = draftView(project, ticket, draft as never, 1, { previews: { pathOf: () => '/draft/x' } as never, origin: 'http://127.0.0.1:1' }, true);
    expect(view).toMatchObject({
      title: 'Screen', version: 1, html: '<p>zweite ü</p>', review: null, approvedAt: null,
      takenOver: { id: draftId, version: 2, author: 'Hermes', approvedAt: expect.any(String) as unknown, review: { status: 'passed', findings: 'Looks good', author: 'Hermes' }, note: expect.stringContaining('does not count') as unknown },
    });
    expect(view.screenshots.map(({ width, theme }) => [width, theme])).toEqual([[390, 'light'], [390, 'dark'], [1280, 'light'], [1280, 'dark']]);
    expect(view.screenshots[0]?.takenOver).toMatchObject({ id: shotId, author: 'Hermes' });
    expect(view.takenOver?.review?.screenshotIds).toEqual(view.screenshots.map((shot) => shot.id));

    const [diagram] = diagramVersions(project, ticket, ticket.diagrams[0] as never);
    expect(diagram).toMatchObject({ version: 1, title: 'Flow', takenOver: { version: 2, author: 'Hermes' }, nodes: [{ id: 'a', ref: 'S1' }, { id: 'c', ref: 'S3' }, { id: 'b', ref: 'S2' }], flows: [{ ref: 'F2' }, { ref: 'F3' }] });
    expect(diagram?.takenOver).not.toHaveProperty('nodes');

    const deleted = [...project.state.tickets.values()].find((each) => each.deleted !== null);
    expect(deleted?.drafts).toHaveLength(1);
    // Nothing readable about it on the server
    const everything = JSON.stringify(project.entries);
    for (const hidden of [draftId, shotId, 'Looks good', 'approvedAt']) expect(everything).not.toContain(hidden);
  });

  it('continue after an interruption at every step without duplicates', async () => {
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
      expect(++failures).toBeLessThan(40);
    }
    // Several entries for the files, and every one of them was interrupted
    const { entries } = await taken();
    expect(entries.length).toBeGreaterThan(4);
    expect(failures).toBe(entries.length - 1);
    const tickets = [...(await taken()).state.tickets.values()];
    expect(tickets.map(({ drafts, diagrams }) => [drafts.map(({ versions }) => versions.map(({ screenshots }) => screenshots.length)), diagrams.length])).toEqual([[[[4]], 1], [[[0]], 0]]);
  });

  it('keep an approval out that somebody adds during the takeover', async () => {
    await takeOver(/Release/).run();
    const project = await taken();
    const draft = project.state.pending.find(({ kind }) => kind === 'draft.save');
    const { seq, hash } = project.state.head;
    const approval = { head: { kind: 'draft.approve', objectId: draft?.objectId ?? '', parentId: draft?.parentId ?? '', refers: { seq, hash } } };
    await expect(project.changeAttachment(() => approval)).rejects.toThrow(/still being taken over/);
    // Another program with the owner key could send it all the same. Then nothing is released
    await submit(owner, project, { changes: [approval] });
    await expect(takeOver().run()).rejects.toThrow(/does not belong to a takeover/);
    expect((await taken()).state).toMatchObject({ takeover: { status: 'running' }, tickets: new Map() });
  });
});

describe('a server that cheats with attachments', () => {
  const during = (change: (answer: any) => void, isMeant: (req: Request) => boolean, count: number): void => { // eslint-disable-line @typescript-eslint/no-explicit-any
    let seen = 0;
    server.tamper = (req, answer): unknown => {
      if (isMeant(req) && ++seen === count) change(answer);
      return answer;
    };
  };
  const isSource = (req: Request): boolean => /\/takeovers\/[^/]+\?/.test(req.originalUrl);
  const notReleased = async (reason: RegExp): Promise<void> => {
    await expect(takeOver().run()).rejects.toThrow(reason);
    server.tamper = undefined;
    expect((await taken()).state.takeover?.status).toBe('running');
    expect(shown.some((text) => text.startsWith('Release the new project?'))).toBe(false);
  };
  const first = ({ tickets }: TakeoverSource): SourceTicket => tickets.find(({ id }) => id === ticketId) as SourceTicket;

  // Each file is read before the first entry, for the transfer and for the comparison
  it('is noticed when it exchanges the HTML of a draft', async () => {
    during((answer) => { answer.html = '<p>other</p>'; }, (req) => isFile(req) && req.originalUrl.includes(draftId) && !req.originalUrl.includes('/screenshots/'), 2);
    await notReleased(new RegExp(`HTML draft ${draftId} differs`));
  });

  it('is noticed when it exchanges the bytes of a screenshot', async () => {
    const other = new PNG({ width: 390, height: 200 });
    other.data.fill(200);
    during((answer) => { answer.png_base64 = PNG.sync.write(other).toString('base64'); }, (req) => req.originalUrl.includes(shotId), 2);
    await notReleased(new RegExp(`screenshot ${shotId} differs`));
  });

  it('is stopped before the owner signs something that is no image', async () => {
    during((answer) => { answer.png_base64 = Buffer.from('<svg onload="alert(1)">').toString('base64'); }, (req) => req.originalUrl.includes(shotId), 2);
    await notReleased(/png/i);
    expect((await taken()).state.pending).toEqual([]);
    // Or even before the old project is locked
    await takeOver().reject();
    during((answer) => { answer.png_base64 = 'AAAA'; }, (req) => req.originalUrl.includes(shotId), 1);
    await expect(takeOver().run()).rejects.toThrow(/png/i);
    server.tamper = undefined;
    expect((await owner.refresh()).some(({ state }) => state.takeover?.status === 'running')).toBe(false);
  });

  it.each<[string, (source: TakeoverSource) => void, RegExp]>([
    ['title', (source): void => { Object.assign(first(source).drafts[0] ?? {}, { title: 'Changed' }); }, /differs in: HTML drafts/],
    ['approval', (source): void => { Object.assign(first(source).drafts[0] ?? {}, { approvedAt: null }); }, /differs in: HTML drafts/],
    ['screenshot', (source): void => { Object.assign(first(source).drafts[0]?.screenshots[0] ?? {}, { theme: 'dark' }); }, /differs in: screenshots/],
    ['diagram', (source): void => { Object.assign(first(source).diagrams[0]?.nodes[0] ?? {}, { label: 'Changed' }); }, /differs in: process diagrams/],
    ['short id', (source): void => { Object.assign(first(source).diagrams[0]?.nodes[0] ?? {}, { ref: 'S9' }); }, /differs in: process diagrams/],
  ])('is noticed when it changes this during the transfer: %s', async (_what, change, reason) => {
    // The first read is for the start, the second for the transfer
    during(change, isSource, 2);
    await notReleased(reason);
  });

  it('is noticed when it hides an attachment after the owner has seen it', async () => {
    let seen = 0;
    server.tamper = (req, answer): unknown => {
      if (isSource(req) && ++seen > 1) Object.assign(first(answer as TakeoverSource), { diagrams: [] });
      return answer;
    };
    await notReleased(/no longer shows the draft, screenshot or process diagram/);
  });
});

describe('planning', () => {
  const source = (values: Partial<SourceTicket>): TakeoverSource => ({
    project: { id: 'old', name: 'Old', description: '', columns: [] }, agents: [], takenOverBy: null,
    tickets: [{
      id: 't', title: 'T', description: '', blockedReason: null, column: 'a', priority: 'medium', workType: null, group: null, assigneeId: null, agentId: null, dependsOn: [], createdAt: '', updatedAt: '', revisions: [], comments: [], drafts: [], diagrams: [], deletion: null, ...values,
    }],
  });

  it('names attachments that are not valid', () => {
    const draft = { id: 'd', version: 1, agentId: 'x', createdAt: '', review: null, approvedAt: null, screenshots: [] };
    const diagram = { id: 'p', version: 1, agentId: 'x', createdAt: '', ...FLOW } as unknown as SourceTicket['diagrams'][number];
    expect(blockers(source({ drafts: [{ ...draft, title: 'Fine' }], diagrams: [{ ...diagram, title: 'Fine' }] }))).toEqual([]);
    expect(blockers(source({ drafts: [{ ...draft, title: 'a\ud800' }, { ...draft, title: '' }], diagrams: [{ ...diagram, title: 'Empty', nodes: [] }, { ...diagram, title: '\ud800' }] })).map(format)).toEqual([
      'Ticket t "T" contains the HTML draft "a\ufffd", whose title is not valid', 'Ticket t "T" contains the HTML draft "", whose title is not valid',
      'Ticket t "T" contains the process diagram "Empty", which is not valid', 'Ticket t "T" contains the process diagram "\ufffd", which is not valid',
    ]);
  });

  it('uses former short ids only if they look like some', () => {
    const origin = { id: 'p', version: 1, author: 'x', createdAt: '', nodes: { a: 'S7', b: '<b>' }, flows: [['a', 'b', 'F4']] as const };
    expect(withFormerRefs(FLOW as never, origin)).toMatchObject({ nodes: [{ id: 'a', ref: 'S7' }], flows: [{ ref: 'F4' }] });
    expect(withFormerRefs(FLOW as never, null)).toBeUndefined();
  });

  it('lists what the takeover did as activity', async () => {
    await takeOver().run();
    const project = await taken();
    expect(project.entries.flatMap((entry) => activityViews(project, entry)).map(({ action, details }) => `${action} ${details}`).sort()).toEqual([
      'ticket_created Created ticket "Deleted"', 'ticket_created Created ticket "With files"', 'ticket_deleted Deleted ticket "Deleted"',
      'ticket_updated HTML draft screenshot v1', 'ticket_updated HTML draft screenshot v1', 'ticket_updated HTML draft screenshot v1', 'ticket_updated HTML draft screenshot v1',
      'ticket_updated HTML draft: Of a deleted ticket v1', 'ticket_updated HTML draft: Screen v1', 'ticket_updated Process diagram: Flow v1',
    ]);
  });
});
