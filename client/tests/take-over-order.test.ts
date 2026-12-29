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
