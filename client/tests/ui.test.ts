import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import WebSocket from 'ws';
import { LocalUi } from '../src/ui.js';
import { VERSION } from '../src/package.js';
import { pairAgent } from '../src/pairing.js';
import type { Workspace } from '../src/project.js';
import { submit } from './forge.js';
import { openDoor, TestServer } from './server.js';

const root = path.resolve(import.meta.dirname, '../..');
const FILES = { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: path.join(root, 'node_modules/marked/lib/marked.umd.js'), dompurify: path.join(root, 'node_modules/dompurify/dist/purify.min.js') };

let server: TestServer;
let owner: Workspace;
let ui: LocalUi;
let address: URL;
let token: string;

interface Answer { status: number; body: any; headers: Headers } // eslint-disable-line @typescript-eslint/no-explicit-any
async function call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(address.origin + route, { method, headers: { 'X-Agentboard-Token': token, 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text.startsWith('<') || text.startsWith('/') ? text : JSON.parse(text) };
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  server = await new TestServer().start();
  owner = await server.owner();
  // Unlocking itself has its own tests
  ui = new LocalUi(openDoor(owner), FILES);
  address = new URL(await ui.start());
  token = address.hash.replace('#token=', '');
  expect((await call('POST', '/api/local/door/unlock', {})).body).toEqual({ open: true });
});
afterEach(async () => { await ui.stop(); await server.stop(); vi.restoreAllMocks(); });

it('is closed to other websites and other users', async () => {
  expect((await call('GET', '/api/projects', undefined, { 'X-Agentboard-Token': '' })).status).toBe(401);
  expect((await call('POST', '/graphql', { query: '{ projects { id } }' }, { 'X-Agentboard-Token': '' })).status).toBe(401);
  expect((await call('GET', '/api/projects', undefined, { 'X-Agentboard-Token': 'wrong' })).status).toBe(401);
  expect((await call('POST', '/api/projects', { name: 'x' }, { Origin: 'http://other.example' })).status).toBe(401);
  const page = await call('GET', '/');
  expect(page.body).toContain('/local.js');
  // Other programs on this computer would receive a cookie
  expect(page.headers.get('set-cookie')).toBeNull();
  expect(await (await fetch(`${address.origin}/login.html`)).text()).toMatch(/^Open the address/);
  expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
  for (const file of ['/access.js', '/local.js', '/app.js', '/vendor/marked.js', '/vendor/dompurify.js', '/projects/x']) expect((await fetch(address.origin + file, {})).status).toBe(200);
  const connect = (protocols: string[], origin = address.origin): Promise<string> => new Promise((resolve) => {
    const socket = new WebSocket(`${address.origin.replace('http', 'ws')}/graphql`, protocols, { headers: { Origin: origin } });
    socket.on('error', (error) => { resolve(error.message); });
    socket.on('open', () => { resolve(socket.protocol); socket.close(); });
  });
  expect(await connect(['graphql-transport-ws', `token.${token}`])).toBe('graphql-transport-ws');
  expect(await connect(['graphql-transport-ws', `token.${token}`], 'http://other.example')).toContain('401');
  expect(await connect(['graphql-transport-ws'])).toContain('401');
});

it('offers what the board needs', async () => {
  const { body: project } = await call('POST', '/api/projects', { name: 'Secret' });
  const base = `/api/projects/${String(project.id)}`;
  const { body: ticket } = await call('POST', `${base}/tickets`, { title: 'One', description: 'Text' });
  const one = `${base}/tickets/${String(ticket.id)}`;
  await call('POST', `${one}/comments`, { body: 'Hi' });
  expect((await call('GET', `${one}/comments`)).body).toMatchObject([{ body: 'Hi', agentId: null }]);
  expect((await call('POST', `${one}/close`)).body.column).toBe('done');
  expect((await call('POST', `${one}/open`)).body.column).toBe('rework');
  expect((await call('GET', `${one}/revisions`)).body).toHaveLength(2);
  // With an unfinished dependency it waits in front of the work
  const other = (await call('POST', `${base}/tickets`, { title: 'Needed', column: 'done' })).body;
  const opened = await owner.open(String(project.id));
  await opened.updateTicket(String(ticket.id), { column: 'done', dependsOn: [String(other.id)] });
  await opened.updateTicket(String(other.id), { column: 'in_progress' });
  expect((await call('POST', `${one}/open`)).body.column).toBe('backlog');
  await opened.updateTicket(String(ticket.id), { dependsOn: [] });
  expect((await call('GET', `${one}/drafts`)).body).toEqual([]);
  expect((await call('GET', one)).body.title).toBe('One');
  expect((await call('PUT', `${base}/columns`, { shown: project.columns, columns: [...project.columns, { id: 'later', title: 'Later' }] })).body.columns).toHaveLength(project.columns.length + 1);
  const { columns } = (await call('GET', base)).body;
  expect((await call('PUT', `${base}/columns`, { shown: columns, columns: [] })).status).toBe(400);
  // Somebody else has added a column since
  for (const shown of [undefined, project.columns]) {
    expect(await call('PUT', `${base}/columns`, { shown, columns: project.columns })).toMatchObject({ status: 409, body: { code: 'version_conflict', present: { columns } } });
  }
  expect((await call('GET', base)).body).toMatchObject({ name: 'Secret', encrypted: true });
  expect((await call('PUT', `${base}/name`, { name: ' New name ', shown: 'Secret' })).body.name).toBe('New name');
  for (const shown of [undefined, 'Secret']) {
    expect(await call('PUT', `${base}/name`, { name: 'Lost', shown })).toMatchObject({ status: 409, body: { code: 'version_conflict', present: { name: 'New name' } } });
  }
  expect((await call('PUT', `${base}/name`, { shown: 'New name' })).status).toBe(400);
  await call('PUT', `${base}/name`, { name: 'Secret', shown: 'New name' });
  expect((await call('GET', '/api/search?q=one')).body).toMatchObject([{ id: ticket.id, projectName: 'Secret', columnTitle: 'Technical Backlog' }]);
  expect((await call('GET', '/api/search')).body).toEqual([]);
  expect((await call('GET', `${base}/activity`)).body.map((activity: { action: string }) => activity.action)).toContain('comment_added');
  expect((await call('GET', '/api/notifications')).body.length).toBeGreaterThan(3);
  expect((await call('GET', '/api/runtime')).body.hosts).toEqual([]);
  expect((await call('GET', '/api/audit')).body).toEqual([]);
  expect((await call('GET', '/api/somewhere')).status).toBe(404);
  expect((await call('GET', '/api/projects/unknown')).status).toBe(404);
  const { body } = await call('POST', '/graphql', { query: `{ projects { id name } project(id: "${String(project.id)}") { name } }` });
  expect(body.data).toMatchObject({ projects: [{ name: 'Secret' }], project: { name: 'Secret' } });
});

it('shows which entries do not count, and why', async () => {
  const project = await owner.open(String((await call('POST', '/api/projects', { name: 'Secret' })).body.id));
  const agent = await server.agent(owner, 'Hermes', [project.id]);
  const theirs = await agent.open(project.id);
  const route = `/api/projects/${project.id}/uncounted`;
  expect((await call('GET', route)).body).toEqual([]);
  await submit(agent, theirs, { changes: [{ head: { kind: 'comment.create', objectId: randomUUID(), parentId: randomUUID() }, content: { body: 'Hi' } }] });
  await theirs.sync();
  await submit(agent, theirs, { changes: [{ head: { kind: 'ticket.create', objectId: randomUUID() }, content: { title: '', column: 'backlog' } }] });
  await project.sync();
  expect((await call('GET', route)).body).toEqual([
    { seq: project.state.head.seq, timestamp: expect.any(String) as unknown, agentId: agent.identity.agentId, author: 'Hermes', reason: 'A ticket needs a title' },
    { seq: project.state.head.seq - 1, timestamp: expect.any(String) as unknown, agentId: agent.identity.agentId, author: 'Hermes', reason: 'Ticket not found' },
  ]);
  expect((await call('GET', '/api/projects/unknown/uncounted')).status).toBe(404);
  expect((await call('GET', '/projects/x')).body).toContain('/uncounted.js');
  expect((await call('GET', '/uncounted.js')).status).toBe(200);
});

it('changes and deletes only what was shown, and says what is different', async () => {
  const { body: project } = await call('POST', '/api/projects', { name: 'Secret' });
  const base = `/api/projects/${String(project.id)}`;
  const { body: { id } } = await call('POST', `${base}/tickets`, { title: 'One', description: 'Text' });
  const one = `${base}/tickets/${String(id)}`;
  const { version_id: version } = (await call('GET', one)).body;
  const agent = await server.agent(owner, 'Hermes', [project.id]);
  await (await agent.open(project.id)).updateTicket(id, { title: 'Theirs' });
  await expect.poll(async () => (await call('GET', one)).body.title).toBe('Theirs');

  const refused = await call('PATCH', one, { changes: { title: 'Mine' }, expected_version: version });
  expect(refused).toMatchObject({ status: 409, body: { code: 'version_conflict', error: expect.stringMatching(/^Someone else/), present: { fields: ['title'], ticket: { title: 'Theirs', description: 'Text' } } } });
  expect((await call('PATCH', one, { changes: { title: 'Mine' } })).body.error).toMatch(/has to be the/);
  expect((await call('PATCH', one, {})).status).toBe(200);
  // Another field does not matter, and with the version from the answer the title goes through
  expect((await call('PATCH', one, { changes: { description: 'New' }, expected_version: version })).body.description).toBe('New');
  expect((await call('PATCH', one, { changes: { title: 'Mine' }, expected_version: refused.body.present.ticket.version_id })).body.title).toBe('Mine');

  // The answer of the server gets lost, and somebody else is there before the second try
  const mine = { changes: { priority: 'high' }, expected_version: (await call('GET', one)).body.version_id };
  let isLost = false;
  server.tamper = (req, answer): unknown => { isLost ||= req.method === 'POST' && req.path.endsWith('/entries'); return isLost ? null : answer; };
  expect((await call('PATCH', one, mine)).status).toBe(502);
  server.tamper = undefined;
  await (await agent.open(project.id)).updateTicket(id, { priority: 'low' });
  expect(await call('PATCH', one, mine)).toMatchObject({ status: 200, body: { priority: 'low' } });

  const late = await call('DELETE', one, { expected_version: version });
  expect(late).toMatchObject({ status: 409, body: { present: { ticket: { title: 'Mine' }, changes: [{ field: 'title', value: 'Theirs', agentId: agent.identity.agentId }, { field: 'description', value: 'New' }, { field: 'title', value: 'Mine', agentId: null }, { value: 'high' }, { value: 'low' }] } } });
  expect((await call('DELETE', one, { expected_version: 'x' })).status).toBe(409);
  expect((await call('DELETE', one, { expected_version: late.body.present.ticket.version_id })).status).toBe(200);
});

it('restores deleted things or removes them for good', async () => {
  const { body: project } = await call('POST', '/api/projects', { name: 'Secret' });
  const base = `/api/projects/${String(project.id)}`;
  const { body: ticket } = await call('POST', `${base}/tickets`, { title: 'One' });
  const trash = `${base}/trash/${String(ticket.id)}`;
  const remove = async (): Promise<void> => {
    const { version_id: version } = (await call('GET', `${base}/tickets/${String(ticket.id)}`)).body;
    expect((await call('DELETE', `${base}/tickets/${String(ticket.id)}`, { expected_version: version })).status).toBe(200);
  };
  await remove();
  expect((await call('GET', trash)).body.ticket.title).toBe('One');
  await call('POST', `${trash}/restore`);
  expect((await call('GET', trash)).status).toBe(404);
  await remove();
  const { body: [deleted] } = await call('GET', `${base}/trash`);
  expect((await call('DELETE', trash, { deletion_id: `1:${'a'.repeat(64)}` })).status).toBe(409);
  expect((await call('DELETE', trash, { deletion_id: deleted.deletionId })).status).toBe(200);
  expect((await call('DELETE', base, { expected_version: (await call('GET', base)).body.version_id })).status).toBe(200);
  expect((await call('GET', '/api/projects')).body).toEqual([]);
  await call('POST', `/api/trash/${String(project.id)}/restore`);
  expect((await call('POST', `/api/trash/${String(project.id)}/restore`)).status).toBe(404);
  expect((await call('DELETE', base, { expected_version: (await call('GET', base)).body.version_id })).status).toBe(200);
  const { body: [gone] } = await call('GET', '/api/trash');
  expect((await call('DELETE', `/api/trash/${String(project.id)}`, { deletion_id: gone.deletionId })).status).toBe(200);
  expect((await call('GET', '/api/trash')).body).toEqual([]);
});

it('invites and removes agents', async () => {
  const { body: project } = await call('POST', '/api/projects', { name: 'Secret' });
  expect((await call('POST', '/api/local/invitations', { name: ' ', project_ids: [project.id] })).status).toBe(400);
  const { body: refused } = await call('POST', '/api/local/invitations', { name: 'Refused', project_ids: [project.id] });
  await call('POST', `/api/local/invitations/${String(refused.id)}/reject`);
  expect((await call('GET', `/api/local/invitations/${String(refused.id)}`)).status).toBe(404);
  const { body: invitation } = await call('POST', '/api/local/invitations', { name: 'Hermes', project_ids: [project.id] });
  const paired = pairAgent(server.store('Hermes'), invitation.code as string, () => undefined, 10);
  // Exactly this version, because the program gets the keys
  expect(invitation.command).toBe(`npx -y @aiondadotcom/agentboard-client@${VERSION} pair ${String(invitation.code)}`);
  await expect.poll(async () => (await call('GET', `/api/local/invitations/${String(invitation.id)}`)).body?.number).toMatch(/^\d{6}$/);
  expect((await call('POST', `/api/local/invitations/${String(invitation.id)}/approve`)).status).toBe(200);
  const { agentId } = await paired;
  expect((await call('GET', '/api/agents')).body).toMatchObject([{ id: agentId, name: 'Hermes', deactivatedAt: null }]);
  // An agent of the server keeps its id and needs no project
  const plain = server.service.createAgent('Plain').id;
  expect((await call('GET', '/api/local/server-agents')).body).toEqual(expect.arrayContaining([{ id: agentId, name: 'Hermes', paired: true }, { id: plain, name: 'Plain', paired: false }]));
  expect((await call('POST', '/api/local/invitations', { agent_id: 'unknown' })).status).toBe(404);
  const { body: second } = await call('POST', '/api/local/invitations', { agent_id: plain });
  const also = pairAgent(server.store('Plain'), second.code as string, () => undefined, 10);
  await expect.poll(async () => (await call('GET', `/api/local/invitations/${String(second.id)}`)).body?.number).toMatch(/^\d{6}$/);
  await call('POST', `/api/local/invitations/${String(second.id)}/approve`);
  expect((await also).agentId).toBe(plain);
  expect((await call('GET', '/api/agents')).body.find(({ id }: { id: string }) => id === plain)).toMatchObject({ name: 'Plain', deactivatedAt: null });
  // To another project and back without a code
  const { body: other } = await call('POST', '/api/projects', { name: 'Other' });
  const route = `/api/local/members/${String(agentId)}/projects`;
  expect((await call('PATCH', route, { add: [other.id] })).status).toBe(200);
  const views = (await call('GET', '/api/local/members')).body as { id: string }[];
  expect(views.find(({ id }) => id === agentId)).toMatchObject({ problem: null, stays: true, projects: [{ id: other.id, member: true }, { id: project.id, member: true }] });
  expect((await call('PATCH', route, { remove: [project.id, other.id] })).status).toBe(200);
  expect((await call('GET', '/api/agents')).body.find(({ id }: { id: string }) => id === agentId)).toMatchObject({ deactivatedAt: null });
  expect(await call('PATCH', route, { add: [project.id, 'unknown'] })).toMatchObject({ status: 409, body: { messages: [{ text: 'These projects were changed: {projects}' }, {}, { values: { id: 'unknown' } }] } });
  await call('DELETE', `/api/local/members/${plain}`);
  expect((await call('GET', '/api/agents')).body).toHaveLength(1);
  await call('DELETE', `/api/local/members/${String(agentId)}`);
  expect((await call('GET', '/api/agents')).body[0].deactivatedAt).not.toBeNull();
});

it('stops writing and warns when the server cannot be trusted', async () => {
  const { body: project } = await call('POST', '/api/projects', { name: 'Secret' });
  server.tamper = (req, answer): unknown => (req.path.endsWith('/entries') ? { entries: [], keys: [], head: { seq: 0, hash: '' } } : answer);
  expect((await call('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'x' })).status).toBe(502);
  server.tamper = undefined;
  expect((await call('GET', '/api/local/status')).body.problem).toMatch(/Do not trust/);
  expect((await call('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'x' })).status).toBe(502);
  expect((await call('GET', `/api/projects/${String(project.id)}/tickets`)).body.total).toBe(0);
});

it('shows nothing any more once it is locked', async () => {
  const { body: project } = await call('POST', '/api/projects', { name: 'Secret' });
  const socket = new WebSocket(`${address.origin.replace('http', 'ws')}/graphql`, ['graphql-transport-ws', `token.${token}`], { headers: { Origin: address.origin } });
  await new Promise((resolve) => socket.on('open', resolve));
  const ended = new Promise((resolve) => socket.on('close', resolve));
  expect((await call('POST', '/api/local/door/lock')).status).toBe(200);
  await ended;
  for (const route of ['/api/projects', `/api/projects/${String(project.id)}`, '/api/notifications', '/api/trash', '/api/local/status', '/api/search?q=Secret']) {
    expect((await call('GET', route)).status).toBe(423);
  }
  expect((await call('POST', '/graphql', { query: '{ projects { id } }' })).status).toBe(423);
  for (const page of ['/', `/projects/${String(project.id)}`]) expect((await call('GET', page)).body).toContain('/door.js');
  const unlocked = ui.unlocked();
  await call('POST', '/api/local/door/unlock', {});
  expect(await unlocked).toBe(owner);
  expect((await call('GET', '/api/projects')).body).toMatchObject([{ name: 'Secret' }]);
});

it('answers on both addresses of this computer, so that nobody else can', async () => {
  const other = await fetch(`http://[::1]:${address.port}/`, { headers: { Host: address.host } }).catch(() => undefined);
  if (other !== undefined) expect(other.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(address.hostname).toBe('localhost');
});
