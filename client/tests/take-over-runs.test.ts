import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import path from 'node:path';
import type { Project as OldProject } from '../../src/types.js';
import type { RunView } from '../src/take-over-runs.js';
import type { Workspace } from '../src/project.js';
import { LocalUi } from '../src/ui.js';
import { ADMIN_KEY, openDoor, TestServer } from './server.js';

const root = path.resolve(import.meta.dirname, '../..');
const FILES = { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' };

let server: TestServer;
let owner: Workspace;
let ui: LocalUi;
let address: URL;
let old: OldProject;
let route: string;

async function call<T = RunView>(method: string, to: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(address.origin + to, { method, headers: { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as T };
}
const settled = async (): Promise<RunView> => {
  let view: RunView | undefined;
  await expect.poll(async () => { view = (await call('GET', route)).body; return view.status; }, { timeout: 8000 }).not.toBe('working');
  return view as RunView;
};
const start = async (action: string): Promise<RunView> => { await call('POST', route, { action }); return settled(); };
const answer = async (value: unknown): Promise<RunView> => {
  const { id, question } = await settled();
  expect((await call('POST', `${route}/answer`, { run: id, question: question?.number, value })).status).toBe(200);
  return settled();
};
const sources = async (): Promise<unknown> => (await call<unknown[]>('GET', '/api/local/takeovers')).body;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  server = await new TestServer().start();
  owner = await server.owner();
  const known = await owner.create('Known', '', [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  const agents = [await server.agent(owner, 'Hermes', [known.id]), await server.agent(owner, 'Iris', [])].map(({ identity }) => identity.agentId as string);
  old = server.service.createProject('Old project');
  // A group belongs to one agent, but a ticket that is opened again can break that
  const { service } = server;
  const [reopened, open] = ['done', 'backlog'].map((column, index) => {
    const { id } = service.createTicket(old.id, 'Ticket', undefined, column, agents[index], 'web');
    service.assignTicket(old.id, id, agents[index] as string);
    return id;
  });
  expect(open).toBeDefined();
  service.openTicket(old.id, reopened ?? '');
  route = `/api/local/takeovers/${old.id}`;
  ui = new LocalUi(openDoor(owner), FILES);
  address = new URL(await ui.start());
  await call('POST', '/api/local/door/unlock', {});
});
afterEach(async () => { await ui.stop(); await server.stop(); vi.restoreAllMocks(); });

it('leads from the list to the deletion of the old project', async () => {
  expect(await sources()).toEqual([{ id: old.id, name: 'Old project', status: 'readable', projectId: null }]);
  expect((await call('GET', route)).body).toBeNull();
  const first = await start('continue');
  expect(first).toMatchObject({ status: 'asking', question: { kind: 'members', options: [{ isInvolved: true }, { isInvolved: true }] } });
  // Another tab sees the same question, and an old answer does not count for the next one
  expect((await call('POST', route, { action: 'continue' })).body.question).toEqual(first.question);
  expect((await call('POST', route, { action: 'reject' })).status).toBe(409);
  for (const value of ['x', ['unknown'], true]) expect((await call('POST', `${route}/answer`, { run: first.id, question: first.question?.number, value })).status).toBe(400);
  const group = await answer(first.question?.options?.map(({ id }) => id));
  expect((await call('POST', `${route}/answer`, { run: first.id, question: first.question?.number, value: [] })).status).toBe(409);
  expect(group.question).toMatchObject({ kind: 'choose', text: { values: { group: 'web' } } });
  const begin = await answer(group.question?.options?.[0]?.id);
  expect(begin.question).toMatchObject({ kind: 'confirm', action: 'Start' });
  const release = await answer(true);
  expect(release.question).toMatchObject({ kind: 'confirm', action: 'Release' });
  expect(await sources()).toMatchObject([{ status: 'running', projectId: expect.any(String) as unknown }]);
  // Closing the question is a no
  expect(await answer(null)).toMatchObject({ status: 'done', messages: [{ text: expect.stringContaining('Not released') as unknown }] });
  await start('continue');
  expect((await answer(true)).status).toBe('done');
  expect(await sources()).toMatchObject([{ status: 'released' }]);

  await start('delete');
  const secret = await answer(true);
  expect(secret.question).toMatchObject({ kind: 'secret' });
  expect((await call('POST', `${route}/answer`, { run: secret.id, question: secret.question?.number, value: '' })).status).toBe(400);
  expect(await answer(null)).toMatchObject({ status: 'failed', messages: [{ text: 'Stopped. You can continue later.' }] });
  await start('delete');
  await answer(true);
  const done = await answer(ADMIN_KEY);
  expect(done.messages.at(-1)?.text).toMatch(/^Deleted/);
  expect(JSON.stringify(done)).not.toContain(ADMIN_KEY);
  expect(await sources()).toEqual([]);
});

it('takes no answer to a question of an earlier run', async () => {
  const first = await start('continue');
  await answer(null);
  const second = await start('continue');
  expect(second.question).toEqual(first.question);
  for (const run of [first.id, undefined]) expect((await call('POST', `${route}/answer`, { run, question: second.question?.number, value: [] })).status).toBe(409);
  expect((await settled()).question).toEqual(second.question);
});

it('rejects, and knows what only the server claims', async () => {
  await start('continue');
  await answer([]);
  await answer(true);
  await answer(false);
  await start('reject');
  expect((await answer(true)).status).toBe('done');
  expect(await sources()).toMatchObject([{ status: 'readable' }]);
  server.tamper = (req, given): unknown => (req.path.endsWith('/takeovers') ? [{ ...(given as object[])[0], takenOver: { projectId: 'x', status: 'released' } }] : given);
  expect(await sources()).toMatchObject([{ status: 'unknown', projectId: null }]);
});

it('tells what went wrong and refuses what makes no sense', async () => {
  expect((await call('POST', route, { action: 'steal' })).status).toBe(400);
  expect((await call('POST', `${route}/answer`, { question: 1, value: true })).status).toBe(404);
  expect(await start('delete')).toMatchObject({ status: 'failed', messages: [{ text: 'This project is not being taken over' }] });
  server.tamper = (req, given): unknown => (req.originalUrl.includes('/takeovers/') ? { ...given as object, next: 0 } : given);
  expect(await start('continue')).toMatchObject({ status: 'failed', messages: [{ text: 'The server does not deliver the whole project' }] });
});

it('ends when the board is locked, in a question and in the middle of the work', async () => {
  await start('continue');
  await call('POST', '/api/local/door/lock');
  expect((await call('GET', route)).status).toBe(423);
  await call('POST', '/api/local/door/unlock', {});
  expect((await call('GET', route)).body).toBeNull();

  await start('continue');
  await answer([]);
  const { id, question } = (await call('GET', route)).body;
  const append = server.service.e2e.append.bind(server.service.e2e);
  let entries = 0;
  vi.spyOn(server.service.e2e, 'append').mockImplementation((...args) => { entries++; return append(...args); });
  // Locked while the new project is being created
  await call('POST', `${route}/answer`, { run: id, question: question?.number, value: true });
  await call('POST', '/api/local/door/lock');
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(entries).toBeLessThanOrEqual(1);
});
