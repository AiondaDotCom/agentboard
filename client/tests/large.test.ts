import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { Connection, IncompleteAnswerError } from '../src/connection.js';
import { createMcpServer } from '../src/mcp.js';
import { Workspace } from '../src/project.js';
import { TakeOver } from '../src/take-over.js';
import { LocalUi } from '../src/ui.js';
import { commentViews, ticketViews } from '../src/view.js';
import { answering, openDoor, TestServer } from './server.js';

/** Nearly 12 MiB, the largest request without encryption, with characters that JSON has to escape. */
const LARGE = 'Line ü and more of the same text\n'.repeat(359_000).trimEnd();
const noise = new PNG({ width: 1280, height: 1220 });
randomBytes(noise.data.length).copy(noise.data);
/** Nearly 6 MiB. */
const IMAGE = PNG.sync.write(noise, { deflateLevel: 0, filterType: 0 }).toString('base64');
const SHOT = { png_base64: IMAGE, width: 1280, height: 1220, theme: 'light' } as const;

let server: TestServer;
let owner: Workspace;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
});
afterEach(() => server.stop());

type Call = (tool: string, args: object) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function connect(workspace: Workspace): Promise<Call> {
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([createMcpServer(workspace).connect(far), client.connect(near)]);
  return async (name, args) => {
    const { content, isError } = await client.callTool({ name, arguments: { ...args } }, undefined, { timeout: 120_000 }) as { content: { text: string }[]; isError?: boolean };
    if (isError === true) throw new Error(content[0]?.text.slice(0, 300));
    return JSON.parse(content[0]?.text ?? '');
  };
}
/** A computer that has nothing yet and reads everything from the server. */
const fresh = (workspace: Workspace, name: string): Workspace => new Workspace(workspace.identity, server.store(name));

it('tests with nearly the largest sizes', () => {
  expect(Buffer.byteLength(JSON.stringify({ description: LARGE }))).toBeGreaterThan(11.9 * 1024 * 1024);
  expect(Buffer.byteLength(JSON.stringify({ description: LARGE }))).toBeLessThan(12 * 1024 * 1024);
  expect(IMAGE.length).toBeGreaterThan(7.9 * 1024 * 1024);
  expect(IMAGE.length).toBeLessThan(8 * 1024 * 1024);
});

it('writes and reads the largest texts and images through MCP and the local board', async () => {
  const project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  const hermes = await server.agent(owner, 'Hermes', [project.id]);
  const call = await connect(hermes);
  const { id, version_id: version } = await call('create_ticket', { project_id: project.id, title: 'One' });
  const target = { project_id: project.id, ticket_id: id };
  expect((await call('update_ticket', { ...target, description: LARGE, expected_version: version })).description === LARGE).toBe(true);
  // The history keeps every text, so all of it together would fill the project
  const more = await owner.create('More', '', DEFAULT_COLUMNS);
  const about = await more.createTicket({ title: 'One', blockedReason: LARGE });
  await more.addComment(about, LARGE);
  const draft = await call('save_html_draft', { ...target, title: 'Screen', html: '<p>x</p>' });
  const shot = await call('add_draft_screenshot', { ...target, draft_id: draft.id, version: 1, expected_version: draft.version_id, ...SHOT });

  const other = await fresh(owner, 'second-computer').open(project.id);
  const [ticket] = ticketViews(other);
  expect(ticket?.description === LARGE).toBe(true);
  const copy = await fresh(owner, 'second-computer').open(more.id);
  expect(ticketViews(copy)[0]?.blockedReason === LARGE).toBe(true);
  expect(commentViews(copy, copy.requireTicket(about))[0]?.body === LARGE).toBe(true);
  const known = await fresh(owner, 'second-computer').open(project.id);
  expect(known.entries).toHaveLength(other.entries.length);

  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const root = path.resolve(import.meta.dirname, '../..');
  const ui = new LocalUi(openDoor(owner), { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' });
  try {
    const address = new URL(await ui.start());
    const request = async (route: string, body?: object, method = 'POST'): Promise<Response> => fetch(address.origin + route, {
      headers: { 'Content-Type': 'application/json', 'X-Agentboard-Token': address.hash.replace('#token=', '') }, ...(body === undefined ? {} : { method, body: JSON.stringify(body) }),
    });
    await request('/api/local/door/unlock', {});
    const one = `/api/projects/${project.id}/tickets/${id as string}`;
    const shown = await (await request(one)).json() as { version_id: string; description: string };
    expect(shown.description === LARGE).toBe(true);
    expect((await request(one, { changes: { description: `${LARGE}!`, blockedReason: '' }, expected_version: shown.version_id }, 'PATCH')).status).toBe(200);
    expect((await (await request(`${one}/drafts`)).json() as { screenshots: { id: string }[] }[])[0]?.screenshots[0]?.id).toBe(shot.id);
  } finally {
    await ui.stop();
    vi.restoreAllMocks();
  }
}, 120_000);

it('takes over, compares, releases and reads again what is as large as possible', async () => {
  const { service } = server;
  const old = service.createProject('Old');
  const hermes = service.createAgent('Hermes').id;
  const ticket = service.createTicket(old.id, 'Large', LARGE);
  for (let count = 0; count < 2; count++) service.createComment(old.id, ticket.id, hermes, LARGE);
  const draft = service.htmlDrafts.save(old.id, ticket.id, 'Screen', '<p>x</p>', hermes);
  service.htmlDrafts.screenshot(old.id, ticket.id, draft.id, 1, SHOT, hermes);
  const shown: string[] = [];
  await new TakeOver(owner, old.id, answering(shown)).run();
  const project = (await fresh(owner, 'second-computer').refresh()).find(({ state }) => state.takeover?.source === old.id);
  if (project === undefined) throw new Error(shown.join('\n'));
  expect(project.state.takeover?.status).toBe('released');
  const [copy] = ticketViews(project);
  expect(copy?.description === LARGE).toBe(true);
  expect(commentViews(project, project.requireTicket(copy?.id ?? '')).map(({ body }) => body === LARGE)).toEqual([true, true]);
}, 120_000);

it('changes a project without encryption as well', async () => {
  const { service } = server;
  const plain = service.createProject('Readable');
  const ticket = service.createTicket(plain.id, 'One');
  const project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  const hermes = await server.agent(owner, 'Hermes', [project.id]);
  await hermes.directory.allow({ id: plain.id, name: 'Readable' });
  const call = await connect(hermes);
  const text = LARGE.slice(0, -4000);
  const target = { project_id: plain.id, ticket_id: ticket.id };
  expect((await call('update_ticket', { ...target, description: text })).description === text).toBe(true);
  expect((await call('get_ticket', target)).description === text).toBe(true);
}, 120_000);

it('never takes half an answer for a whole one', async () => {
  const { service } = server;
  const plain = service.createProject('Readable');
  service.createTicket(plain.id, 'One', LARGE);
  service.createComment(plain.id, service.getTicketsByProject(plain.id).data[0]?.id ?? '', service.createAgent('X').id, LARGE);
  const { identity } = owner;
  const connection = new Connection(server.address, identity.serverKey);
  const request = { method: 'GET', path: `/api/e2e/takeovers/${plain.id}`, headers: { Cookie: `agentboard_session=${identity.credential}` } };
  const whole = await connection.send(request);
  expect(JSON.parse(whole.body)).toMatchObject({ project: { id: plain.id } });
  type Message = (session: unknown, content: Buffer) => Promise<{ part?: object }>;
  const inner = connection as unknown as { message: Message };
  const message = inner.message.bind(connection);
  let rests = 0;
  const spoil = (change: (answer: { part?: object }) => object): void => {
    inner.message = async (session, content): Promise<{ part?: object }> => {
      const answer = await message(session, content);
      if (!content.includes('"rest"')) return answer;
      rests++;
      return change(answer);
    };
  };
  spoil((answer) => ({ ...answer, part: { ...answer.part, index: 0 } }));
  await expect(connection.send(request)).rejects.toThrow(IncompleteAnswerError);
  // Reading was tried twice
  expect(rests).toBe(2);
  spoil((answer) => ({ ...answer, part: undefined }));
  await expect(connection.send(request)).rejects.toThrow(/did not arrive completely/);
  spoil(() => { throw new Error('Broken'); });
  await expect(connection.send(request)).rejects.toThrow('Broken');
}, 120_000);
