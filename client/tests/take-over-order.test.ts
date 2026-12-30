import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Workspace } from '../src/project.js';
import { TakeOver } from '../src/take-over.js';
import { answering, TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
});
afterEach(() => server.stop());

it('a takeover keeps the order of the old board, and its first entry tells nothing about the size of the project', async () => {
  const { service } = server;
  const { id } = service.createProject('Old project', 'About');
  const ids = ['Needs the last one', 'Gone', 'Middle', 'Last'].map((title) => service.createTicket(id, title).id) as [string, string, string, string];
  service.updateTicket(id, ids[0], { dependsOn: [ids[3]] });
  service.deleteTicket(id, ids[1]);
  await new TakeOver(owner, id, answering([])).run();
  const project = (await owner.refresh()).find(({ state }) => state.takeover?.source === id);
  // The server lists deleted tickets at the end
  expect([...project?.state.tickets.values() ?? []].map(({ texts, deleted }) => [texts['title'], deleted !== null])).toEqual([
    ['Needs the last one', false], ['Middle', false], ['Last', false], ['Gone', true],
  ]);
  expect(new Set(project?.entries.filter(({ blocks }) => blocks.length > 0).map(({ blocks }) => blocks.length))).toEqual(new Set([64]));
  // A deletion has neither content nor a place
  const deletions = (project?.entries ?? []).flatMap(({ seq }) => project?.changesAt(seq) ?? []).filter(({ kind }) => kind === 'ticket.delete');
  expect(deletions).toHaveLength(1);
  expect(deletions[0]?.content).toBeUndefined();
});

it('a takeover reads nothing of the old project between the first and the last part', async () => {
  const { service } = server;
  const { id } = service.createProject('Old project', 'About');
  const agent = service.createAgent('Hermes').id;
  for (let number = 0; number < 6; number++) {
    const ticket = service.createTicket(id, `Ticket ${String(number)}`, 'x'.repeat(200_000)).id;
    service.htmlDrafts.save(id, ticket, 'Screen', `<p>${'y'.repeat(200_000)}</p>`, agent);
  }
  const requests: string[] = [];
  server.tamper = (req, answer): unknown => {
    if (req.method === 'POST' && (req.body as { entry?: unknown }).entry !== undefined) requests.push(((req.body as { entry?: { admin?: { takeover?: { step: string } } } }).entry?.admin?.takeover?.step) ?? 'part');
    else if (req.originalUrl.includes(id)) requests.push('read');
    return answer;
  };
  await new TakeOver(owner, id, answering([])).run();
  // The time between two requests would say which of the files is in which entry
  expect(requests.filter((each) => each === 'part').length).toBeGreaterThan(1);
  const parts = requests.slice(requests.indexOf('part'), requests.lastIndexOf('part') + 1);
  expect(new Set(parts)).toEqual(new Set(['part']));
  // Once it is locked, everything is read first
  expect(requests.slice(requests.indexOf('start'), requests.indexOf('part'))).toContain('read');
});
