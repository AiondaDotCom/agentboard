import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { createMcpServer } from '../src/mcp.js';
import type { Project, Workspace } from '../src/project.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let agent: Workspace;
let project: Project;
const clients: Client[] = [];

type Call = (tool: string, args?: Record<string, unknown>) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function connect(workspace: Workspace): Promise<Call> {
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([createMcpServer(workspace).connect(far), client.connect(near)]);
  clients.push(client);
  return async (name, args = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    if (isError === true) throw new Error(content[0]?.text);
    return JSON.parse(content[0]?.text ?? '');
  };
}

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', 'About', DEFAULT_COLUMNS);
  agent = await server.agent(owner, 'Hermes', [project.id]);
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await server.stop();
});

it('offers the whole life of a ticket', async () => {
  const call = await connect(agent);
  const projectId = project.id;
  const { agentId } = await call('whoami');
  expect(await call('list_agents')).toEqual([{ id: agentId, name: 'Hermes' }]);
  expect(await call('list_projects')).toMatchObject([{ id: projectId, name: 'Secret', description: 'About' }]);
  const first = await call('create_ticket', { project_id: projectId, title: 'First', description: 'Text', work_type: 'mechanical', priority: 'low' });
  const second = await call('create_ticket', { project_id: projectId, title: 'Second', depends_on: [first.id], blocked_reason: 'Waiting' });
  const ticketId = first.id as string;
  await call('update_ticket', { project_id: projectId, ticket_id: ticketId, title: 'Renamed', priority: 'critical', expected_version: first.version_id });
  await call('assign_ticket', { project_id: projectId, ticket_id: ticketId, assignee_id: agentId });
  await call('move_ticket', { project_id: projectId, ticket_id: ticketId, column: 'done' });
  expect(await call('assign_ticket', { project_id: projectId, ticket_id: ticketId })).toMatchObject({ assigneeId: null, column: 'done', title: 'Renamed' });
  const comment = await call('add_comment', { project_id: projectId, ticket_id: ticketId, body: 'Done' });
  expect(await call('get_comments', { project_id: projectId, ticket_id: ticketId })).toEqual([expect.objectContaining({ id: comment.id, body: 'Done' })]);
  expect(await call('get_ticket_history', { project_id: projectId, ticket_id: ticketId })).toContainEqual(expect.objectContaining({ field: 'priority', oldValue: 'low', newValue: 'critical' }));
  expect((await call('get_ticket_history', { project_id: projectId, ticket_id: ticketId })).map((revision: { newValue: string }) => revision.newValue)).toContain('Renamed');
  expect(await call('list_tickets', { project_id: projectId, work_type: 'none' })).toMatchObject({ total: 1, data: [{ id: second.id }] });
  expect(await call('list_tickets', { project_id: projectId, column: 'done', per_page: 1 })).toMatchObject({ total: 1, data: [{ id: first.id }] });
  expect((await call('list_tickets', { project_id: projectId })).data[0]).not.toHaveProperty('description');
  const { version_id: version } = await call('get_ticket', { project_id: projectId, ticket_id: ticketId });
  await call('delete_ticket', { project_id: projectId, ticket_id: ticketId, expected_version: version });
  await expect(call('get_ticket', { project_id: projectId, ticket_id: ticketId })).rejects.toThrow(/not found/);
});

it('manages projects as far as the role allows', async () => {
  const [call, asOwner] = [await connect(agent), await connect(owner)];
  await expect(call('create_project', { name: 'x' })).rejects.toThrow(/Only the owner/);
  expect(await asOwner('create_project', { name: 'New', columns: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] })).toMatchObject({ name: 'New', columns: [{ id: 'a' }, { id: 'b' }] });
  // Refused instead of lost, because encrypted projects cannot keep them yet
  const told = [{ id: 'a', title: 'A', instruction: 'Test it' }, { id: 'b', title: 'B' }];
  await expect(asOwner('create_project', { name: 'Told', columns: told })).rejects.toThrow(/do not have column instructions/);
  await expect(asOwner('update_project', { project_id: project.id, columns: told })).rejects.toThrow(/do not have column instructions/);
  await call('update_project', { project_id: project.id, name: 'Renamed' });
  expect(await call('get_project', { project_id: project.id })).toMatchObject({ name: 'Renamed' });
  await call('delete_project', { project_id: project.id });
  expect(await call('list_projects')).toEqual([]);
  await expect(call('get_project', { project_id: project.id })).rejects.toThrow(/not found/);
});

it('saves a batch for one project together or not at all', async () => {
  const call = await connect(agent);
  const results = await call('batch', { operations: [
    { op: 'create_ticket', args: { project_id: project.id, title: 'One' } }, { op: 'create_ticket', args: { project_id: project.id } },
    { op: 'get_ticket', args: { project_id: project.id, ticket_id: 'missing' } }, { op: 'get_ticket' }, { op: 'list_tickets', args: { project_id: project.id } },
  ] });
  expect(results.map((result: { ok: boolean }) => result.ok)).toEqual([false, false, false, false, true]);
  expect(results[0].error).toMatch(/#1 \(create_ticket\) failed.*together or not at all/);
  expect(results[4].result.total).toBe(0);
  for (const op of ['toString', 'batch', 'approve_html_draft']) {
    await expect(call('batch', { operations: [{ op: 'create_ticket', args: { project_id: project.id, title: 'One' } }, { op }] })).rejects.toThrow(/#1 is unknown.*Nothing was executed/);
  }
  expect((await call('list_tickets', { project_id: project.id })).total).toBe(0);

  const before = project.state.head.seq;
  const [ticket, , , list] = await call('batch', { operations: [
    { op: 'create_ticket', args: { project_id: project.id, title: 'One' } }, { op: 'create_ticket', args: { project_id: project.id, title: 'Two' } },
    { op: 'get_ticket', args: { project_id: project.id, ticket_id: 'missing' } }, { op: 'list_tickets', args: { project_id: project.id } },
  ] });
  await project.sync();
  expect(project.state.head.seq).toBe(before + 1);
  expect(list.result.total).toBe(2);
  const { id, version_id: version } = ticket.result as { id: string; version_id: string };
  expect(await call('get_ticket', { project_id: project.id, ticket_id: id })).toEqual(ticket.result);

  const target = { project_id: project.id, ticket_id: id };
  const steps = await call('batch', { operations: [
    { op: 'update_ticket', args: { ...target, title: 'A', expected_version: version } }, { op: 'update_ticket', args: { ...target, title: 'B', expected_version: version } }, { op: 'move_ticket', args: { ...target, column: 'done' } },
    { op: 'update_ticket', args: { ...target, title: 'B' } }, { op: 'add_comment', args: { ...target, body: 'Hi' } }, { op: 'save_html_draft', args: { ...target, title: 'Draft', html: '<p>Hello</p>' } },
  ] });
  expect(steps.map(({ ok }: { ok: boolean }) => ok)).toEqual(Array(6).fill(true));
  expect(await call('get_ticket', target)).toMatchObject({ title: 'B', column: 'done', commentCount: 1 });
  const draft = steps[5].result as { previewUrl: string; html: string };
  expect(draft.html).toBe('<p>Hello</p>');
  expect((await fetch(draft.previewUrl)).status).toBe(200);
  await call('delete_ticket', { ...target, expected_version: (await call('get_ticket', target)).version_id });
  expect((await fetch(draft.previewUrl)).status).toBe(404);
});

it('adds the warning about a possibly forged history to every answer of that project, also in a batch', async () => {
  const { id } = await (await connect(agent))('create_ticket', { project_id: project.id, title: 'One' });
  vi.spyOn(await agent.open(project.id), 'warning', 'get').mockReturnValue('It may be forged');
  const client = clients.at(-1) as Client;
  const target = { project_id: project.id, ticket_id: id };
  const calls: [string, Record<string, unknown>][] = [['get_ticket', target], ['get_comments', target], ['list_tickets', { project_id: project.id }], ['batch', { operations: [{ op: 'get_ticket', args: target }, { op: 'get_comments', args: target }] }]];
  for (const [name, args] of calls) {
    const { content } = await client.callTool({ name, arguments: args }) as { content: { text: string }[] };
    expect(content.slice(1).map(({ text }) => text), name).toEqual([`Warning about project ${project.id}: It may be forged`]);
  }
  vi.restoreAllMocks();
});
