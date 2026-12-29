import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomFillSync } from 'node:crypto';
import fs from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PNG } from 'pngjs';
import { appendEntry } from '../../src/e2e/entry.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { addScreenshot, approveDraft, saveDiagram, saveDraft } from '../src/attachments.js';
import { createMcpServer } from '../src/mcp.js';
import { TamperError, Workspace, type Project } from '../src/project.js';
import { LocalUi } from '../src/ui.js';
import { openDoor, TestServer } from './server.js';

const root = path.resolve(import.meta.dirname, '../..');
const EVIL = '<style>p{background:url(https://evil.example/a)}</style><script>alert(1)</script><p onclick="alert(1)">Secret</p><img src="https://evil.example/b"><iframe src="/"></iframe><a href="/">x</a>';
const FLOW = {
  lanes: [{ id: 'user', name: 'User' }], nodes: [{ id: 'a', type: 'start', label: 'Open', lane: 'user' }, { id: 'b', type: 'end', label: 'Done', lane: 'user' }], flows: [{ from: 'a', to: 'b' }],
};
const png = (width: number, height = 200, isNoise = false): string => {
  const image = new PNG({ width, height });
  if (isNoise) randomFillSync(image.data);
  return PNG.sync.write(image).toString('base64');
};

let server: TestServer;
let owner: Workspace;
let agent: Workspace;
let project: Project;
let theirs: Project;
let ticketId: string;
const clients: Client[] = [];

type Call = (tool: string, args?: Record<string, unknown>) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function connect(workspace: Workspace): Promise<Call> {
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([createMcpServer(workspace).connect(far), client.connect(near)]);
  clients.push(client);
  return async (name, args = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: { project_id: project.id, ticket_id: ticketId, ...args } }) as { content: { text: string }[]; isError?: boolean };
    if (isError === true) throw new Error(content[0]?.text);
    return JSON.parse(content[0]?.text ?? '');
  };
}

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  ticketId = await project.createTicket({ title: 'One' });
  agent = await server.agent(owner, 'Hermes', [project.id]);
  theirs = await agent.open(project.id);
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await server.stop();
});

const copyOf = (name: string): string[] => {
  const directory = path.join(server.directory, name, 'projects', `${project.id}.files`, ticketId);
  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
};
const freshClient = async (): Promise<Project> => {
  const store = server.store(`copy-${String(Math.random())}`);
  return new Workspace(owner.identity, store).open(project.id);
};

describe('the tools', () => {
  it('take a draft from the first version to a passed review, for all clients', async () => {
    const [call, asOwner] = [await connect(agent), await connect(owner)];
    const draft = await call('save_html_draft', { title: 'Screen', html: EVIL });
    expect(draft).toMatchObject({ version: 1, title: 'Screen', html: EVIL, reviewStatus: 'pending', approvedAt: null, agentId: agent.identity.agentId });
    expect(draft.captureUrls).toHaveLength(4);
    const version = { draft_id: draft.id, version: 1 };
    const seenVersion = { ...version, expected_version: draft.version_id };
    await expect(call('review_html_draft', { ...seenVersion, status: 'passed', findings: 'x', screenshot_ids: ['x'], visually_inspected: true })).rejects.toThrow(/does not belong/);
    const operations = draft.captureUrls.map(({ width, theme }: { width: number; theme: string }) =>
      ({ op: 'add_draft_screenshot', args: { project_id: project.id, ticket_id: ticketId, ...seenVersion, png_base64: png(width), width, height: 200, theme } }));
    const shots = await call('batch', { operations });
    expect(shots.map((shot: { ok: boolean }) => shot.ok)).toEqual([true, true, true, true]);
    const ids = shots.map((shot: { result: { id: string } }) => shot.result.id);
    await expect(call('review_html_draft', { ...seenVersion, status: 'passed', findings: 'x', screenshot_ids: ids.slice(1), visually_inspected: true })).rejects.toThrow(/BOTH light and dark/);
    expect(await call('review_html_draft', { ...seenVersion, status: 'passed', findings: 'Fine', screenshot_ids: ids, visually_inspected: true })).toMatchObject({ reviewStatus: 'passed', review: { findings: 'Fine' } });
    const seen = await asOwner('list_html_drafts');
    expect(seen).toMatchObject([{ id: draft.id, reviewStatus: 'passed', screenshots: ids.map((id: string) => ({ id })) }]);
    expect(seen[0]).not.toHaveProperty('html');
    expect(seen[0]).not.toHaveProperty('error');
    expect((await asOwner('get_html_draft', version)).html).toBe(EVIL);

    // The next version needs the last one, and starts without a review
    for (const wrong of [undefined, 2]) await expect(asOwner('save_html_draft', { title: 'x', html: 'x', draft_id: draft.id, expected_version: wrong })).rejects.toThrow(/^version_conflict.*"expected_version": "\d+-[0-9a-f]{16}"/);
    await expect(call('save_html_draft', { title: 'x', html: 'x', expected_version: 1 })).rejects.toThrow(/needs the id/);
    await expect(call('save_html_draft', { title: 'x', html: 'x', draft_id: 'draft-0000', expected_version: 1 })).rejects.toThrow(/not found/);
    expect(await asOwner('save_html_draft', { title: 'Screen', html: 'New', draft_id: draft.id, expected_version: draft.version_id })).toMatchObject({ version: 2, reviewStatus: 'pending', agentId: null });
    expect((await call('list_html_drafts')).map((view: { version: number }) => view.version)).toEqual([2, 1]);
    await expect(call('review_html_draft', { ...seenVersion, status: 'needs_changes', findings: 'x', screenshot_ids: ids, visually_inspected: true })).rejects.toThrow(/^version_conflict: Someone else has changed this.*"html":"New"/s);
    await expect(call('get_html_draft', { ...version, version: 3 })).rejects.toThrow(/not found/);
  });

  it('show previews on this computer only, without scripts and network', async () => {
    const call = await connect(agent);
    const draft = await call('save_html_draft', { title: 'Screen', html: EVIL });
    const url = draft.captureUrls.find(({ theme }: { theme: string }) => theme === 'dark').url as string;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/draft\/[\w-]{43}\?theme=dark$/);
    const response = await fetch(url);
    const page = await response.text();
    expect(page).toContain('Secret');
    expect(page).toContain('color-scheme:dark');
    expect(page).not.toMatch(/<script|onclick|<iframe|<a |evil\.example\/b/);
    const policy = response.headers.get('content-security-policy');
    for (const rule of ["default-src 'none'", "script-src 'none'", 'img-src data:', "connect-src 'none'", 'sandbox']) expect(policy).toContain(rule);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect((await fetch(new URL('/draft/unknown', url))).status).toBe(404);
    expect((await fetch(new URL('/', url))).status).toBe(404);
    expect((await fetch(`${draft.previewUrl as string}/screenshots/unknown`)).status).toBe(404);
    const rebound = await new Promise((resolve) => { request(url, { headers: { Host: 'evil.example' } }, (answer) => { resolve(answer.statusCode); answer.resume(); }).end(); });
    expect(rebound).toBe(404);
    // The address ends with the ticket
    await call('delete_ticket', { expected_version: (await call('get_ticket')).version_id });
    expect((await fetch(url)).status).toBe(404);
  });

  it('keep the short ids of a process diagram and never delete an unseen version', async () => {
    const [call, asOwner] = [await connect(agent), await connect(owner)];
    const first = await call('save_process_diagram', { title: 'Flow', ...FLOW });
    expect(first).toMatchObject({ version: 1, nodes: [{ ref: 'S1' }, { ref: 'S2' }], flows: [{ ref: 'F1' }] });
    await expect(call('save_process_diagram', { title: 'Flow', ...FLOW, nodes: FLOW.nodes.slice(0, 1).concat(FLOW.nodes[0] as never) })).rejects.toThrow(/Duplicate node/);
    const nodes = [FLOW.nodes[0], { id: 'c', type: 'task', label: 'Work', lane: 'user' }, FLOW.nodes[1]];
    const second = await asOwner('save_process_diagram', { title: 'Flow', ...FLOW, nodes, flows: [{ from: 'a', to: 'c' }, { from: 'c', to: 'b' }], diagram_id: first.id, expected_version: first.version_id });
    expect(second.nodes.map(({ ref }: { ref: string }) => ref)).toEqual(['S1', 'S3', 'S2']);
    expect(await call('get_process_diagram', { diagram_id: first.id, version: 2 })).toEqual(second);
    expect((await call('list_process_diagrams')).map((view: { version: number }) => view.version)).toEqual([2, 1]);
    await expect(call('get_process_diagram', { diagram_id: first.id, version: 3 })).rejects.toThrow(/not found/);

    await expect(call('delete_process_diagram', { diagram_id: first.id, expected_version: first.version_id })).rejects.toThrow(new RegExp(`^version_conflict.*"expected_version": "${String(second.version_id)}"`));
    const [result] = await call('batch', { operations: [{ op: 'delete_process_diagram', args: { project_id: project.id, ticket_id: ticketId, diagram_id: first.id, expected_version: first.version_id } }] });
    expect(result.ok).toBe(false);
    expect(await call('list_process_diagrams')).toHaveLength(2);
    expect(await call('delete_process_diagram', { diagram_id: first.id, expected_version: second.version_id })).toEqual({ deleted: true, id: first.id, versions: 2 });
    expect(await asOwner('list_process_diagrams')).toEqual([]);
    await expect(asOwner('delete_process_diagram', { diagram_id: first.id })).rejects.toThrow(/not found/);
  });

  it('do not offer an approval', async () => {
    const call = await connect(owner);
    const { tools } = await clients[0]?.listTools() as { tools: { name: string }[] };
    expect(tools.map(({ name }) => name).filter((name) => name.includes('approve'))).toEqual([]);
    await expect(call('batch', { operations: [{ op: 'approve_html_draft' }] })).rejects.toThrow(/is unknown/);
  });
});

describe('an agent that forges an approval', () => {
  it('is stopped by its own client, by the server and by everyone who reads it', async () => {
    const draft = await saveDraft(theirs, ticketId, { title: 'Screen', html: 'x' });
    await expect(approveDraft(theirs, draft)).rejects.toThrow(/Only the owner/);
    const change = { kind: 'draft.approve', objectId: draft.id, parentId: ticketId, refers: theirs.state.head };
    const entry = appendEntry(theirs.state.head, { projectId: project.id, epoch: 1, time: Date.now(), operationId: 'forged-0001', changes: [change] }, agent.identity.keys);
    await expect(agent.api.call('POST', `/projects/${project.id}/entries`, { entry, contents: [{}] })).rejects.toThrow(/Only the owner/);
    await project.sync();
    // A server that plays along
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => (req.path.endsWith('/entries') ? { ...answer, entries: [{ entry, contents: [{}] }], head: { seq: entry.seq, hash: 'a'.repeat(64) } } : answer);
    await expect(project.sync()).rejects.toThrow(/entry \d+ is not valid. Only the owner/);
    server.tamper = undefined;
    await approveDraft(project, draft);
    await theirs.sync();
    expect(theirs.state.tickets.get(ticketId)?.drafts[0]?.versions[0]?.approvedAt).toBeGreaterThan(0);
  });
});

describe('large content', () => {
  const withScreenshot = async (): Promise<{ draft: Awaited<ReturnType<typeof saveDraft>>; shots: string[] }> => {
    const draft = await saveDraft(theirs, ticketId, { title: 'Screen', html: 'x' });
    const shots = [];
    for (const theme of ['light', 'dark'] as const) shots.push(await addScreenshot(theirs, draft, { png_base64: png(390), width: 390, height: 200, theme }));
    return { draft, shots };
  };

  it('of the largest size reaches the other clients, and nothing larger is sent', async () => {
    const draft = await saveDraft(theirs, ticketId, { title: 'Screen', html: 'x' });
    const image = png(1400, 1070, true);
    expect(image.length).toBeGreaterThan(7.5 * 1024 * 1024);
    await addScreenshot(theirs, draft, { png_base64: image, width: 1400, height: 1070, theme: 'light' });
    const sent = server.requests.length;
    await expect(addScreenshot(theirs, draft, { png_base64: png(1400, 1200, true), width: 1400, height: 1200, theme: 'light' })).rejects.toThrow(/at most/);
    await expect(saveDraft(theirs, ticketId, { title: 'x', html: 'x'.repeat(512 * 1024 + 1) })).rejects.toThrow(/at most/);
    expect(server.requests).toHaveLength(sent);
    await project.sync();
    expect(copyOf('owner')).toHaveLength(2);
  });

  it('arrives with the live event and is part of the copy on both sides', async () => {
    const problems: unknown[] = [];
    const stop = project.follow((problem) => { problems.push(problem); });
    await expect.poll(() => server.requests.filter((name) => name.endsWith('/entries')).length).toBeGreaterThan(4);
    await withScreenshot();
    await expect.poll(() => project.state.tickets.get(ticketId)?.drafts[0]?.versions[0]?.screenshots.length).toBe(2);
    stop();
    expect(problems).toEqual([]);
    expect(copyOf('owner').sort()).toEqual(copyOf('Hermes').sort());
    expect(copyOf('owner')).toHaveLength(3);
  });

  it('is refused when the server changes, exchanges or loses it', async () => {
    await withScreenshot();
    const [first, second] = [...theirs.state.tickets.get(ticketId)?.drafts[0]?.versions[0]?.screenshots ?? []].map(({ file }) => file);
    const other = await agent.api.call('GET', `/projects/${project.id}/files/${String(second)}`);
    const before = project.state.head;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => (req.path.includes('/files/') ? { ...answer, ct: `AAAA${String(answer.ct).slice(4)}` } : answer);
    await expect(project.sync()).rejects.toThrow(/exchanged or changed a file/);
    server.tamper = (req, answer): unknown => (req.path.endsWith(String(first)) ? other : answer);
    await expect(project.sync()).rejects.toThrow(/exchanged or changed a file/);
    server.tamper = (req, answer): unknown => (req.path.endsWith(String(first)) ? 'nothing' : answer);
    await expect(project.sync()).rejects.toThrow(TamperError);
    server.tamper = undefined;
    // Nothing of it was taken over, and the rest is only loaded once
    expect(project.state.head).toEqual(before);
    await project.sync();
    expect(copyOf('owner')).toHaveLength(3);

    const { db } = server.db as unknown as { db: { prepare: (sql: string) => { run: (...values: unknown[]) => void } } };
    db.prepare('DELETE FROM e2e_files WHERE hash = ?').run(first);
    await expect(freshClient()).rejects.toThrow(/files are missing that nobody deleted for good/);
    // Whoever has it is not affected
    await project.sync();
  });

  it('is loaded again when the copy is damaged', async () => {
    const { draft } = await withScreenshot();
    await project.sync();
    const directory = path.join(server.directory, 'owner/projects', `${project.id}.files`, ticketId);
    for (const [index, name] of copyOf('owner').entries()) fs.writeFileSync(path.join(directory, name), index === 0 ? '{' : '{}');
    const call = await connect(owner);
    expect((await call('get_html_draft', { draft_id: draft.id, version: 1 })).error).toMatch(/damaged in the local copy/);
    expect(await call('get_html_draft', { draft_id: draft.id, version: 1 })).toMatchObject({ html: 'x' });
  });

  it('is removed for good from every copy', async () => {
    await withScreenshot();
    await project.sync();
    await theirs.deleteTicket(ticketId);
    await project.sync();
    expect(copyOf('owner')).toHaveLength(3);
    await project.restoreTicket(ticketId);
    expect(project.state.tickets.get(ticketId)?.drafts).toHaveLength(1);
    await project.deleteTicket(ticketId);
    await project.purgeTicket(ticketId, project.state.head);
    await theirs.sync();
    expect([copyOf('owner'), copyOf('Hermes')]).toEqual([[], []]);
    expect((await freshClient()).state.tickets.size).toBe(0);

    ticketId = await project.createTicket({ title: 'Two' });
    await saveDraft(project, ticketId, { title: 'Screen', html: 'x' });
    await project.delete();
    await project.purge(project.state.head);
    expect(fs.existsSync(path.join(server.directory, 'owner/projects', `${project.id}.files`))).toBe(false);
  });
});

describe('a program that ends while it deletes for good', () => {
  const store = (): ReturnType<TestServer['store']> => server.store('owner');
  const restarted = (): Promise<Project> => new Workspace(owner.identity, store()).open(project.id);
  /** What a program had on disk that ended before it carried out the deletion. */
  const putBack = async (work: () => Promise<void>): Promise<void> => {
    const directory = path.join(server.directory, 'owner/projects');
    const saved = path.join(server.directory, 'saved');
    fs.cpSync(directory, saved, { recursive: true });
    const before = store().entries(project.id);
    await work();
    const late = store().entries(project.id).slice(before.length);
    fs.cpSync(saved, directory, { recursive: true });
    store().appendEntries(project.id, late);
  };
  const contentsOfTicket = (): unknown[] => store().entries(project.id).flatMap(({ entry, contents }) =>
    contents.filter((_, index) => [entry.changes[index]?.objectId, entry.changes[index]?.parentId].includes(ticketId)));

  beforeEach(async () => {
    await saveDraft(project, ticketId, { title: 'Screen', html: 'x' });
  });

  it('removes a ticket the next time', async () => {
    const kept = await project.createTicket({ title: 'Kept' });
    await project.deleteTicket(ticketId);
    await putBack(() => project.purgeTicket(ticketId, project.state.head));
    expect(contentsOfTicket().some((content) => content !== null)).toBe(true);
    expect(copyOf('owner')).toHaveLength(1);
    const again = await restarted();
    expect(contentsOfTicket().every((content) => content === null)).toBe(true);
    expect(copyOf('owner')).toEqual([]);
    expect(again.text(again.state.tickets.get(kept)?.sealed['title'], 'ticket', kept, 'title')).toBe('Kept');
  });

  it('removes a project the next time', async () => {
    await project.delete();
    await putBack(() => project.purge(project.state.head));
    expect(copyOf('owner')).toHaveLength(1);
    expect((await restarted()).state.purged).toBe(true);
    expect(contentsOfTicket().every((content) => content === null)).toBe(true);
    expect(copyOf('owner')).toEqual([]);
  });

  it('leaves a comparison copy behind for an hour at most', () => {
    const left = path.join(server.directory, 'owner', 'comparison.0b8f0c1e-6f0e-4f0e-8f0e-0123456789ab.tmp');
    fs.mkdirSync(path.join(left, 'projects'), { recursive: true });
    store();
    expect(fs.existsSync(left)).toBe(true);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(left, old, old);
    store();
    expect(fs.existsSync(left)).toBe(false);
  });
});

describe('a member that signs content which is not valid', () => {
  it('gets errors shown in its place, never the content', async () => {
    const base = { objectType: 'draft', ticketId };
    const write = (change: object): Promise<void> => theirs.changeAttachment(() => change as never);
    const save = (objectId: string, content: Uint8Array): Promise<void> => write({ ...base, kind: 'draft.save', objectId, texts: { title: 'Screen' }, file: { field: 'html', content } });
    await save('draft-binary', Buffer.from([0xff, 0xfe]));
    const binary = theirs.state.head;
    await save('draft-empty1', Buffer.from(' '));
    const shot = (objectId: string, info: string): Promise<void> => write({ kind: 'draft.screenshot', objectType: 'screenshot', objectId, ticketId, texts: { info }, values: { draft: 'draft-binary' }, file: { field: 'png', content: Buffer.from('<svg onload="alert(1)">') }, refers: binary });
    await shot('shot-fine-info', '{"width":390,"height":200,"theme":"light"}');
    await shot('shot-bad-info1', '{"width":1,"height":200,"theme":"light"}');
    await shot('shot-bad-info2', 'null');
    await write({ ...base, kind: 'draft.review', objectId: 'draft-binary', texts: { review: JSON.stringify({ status: 'passed', findings: 'Trust me', screenshotIds: ['shot-fine-info'] }) }, refers: binary });
    const evil = JSON.stringify({ ...FLOW, nodes: [{ ...FLOW.nodes[0], label: '<img onerror=alert(1)>', type: 'script' }] });
    await write({ kind: 'diagram.save', objectType: 'diagram', objectId: 'diagram-0001', ticketId, texts: { title: 'Evil', diagram: evil } });
    await write({ kind: 'diagram.save', objectType: 'diagram', objectId: 'diagram-0002', ticketId, texts: { title: ' ', diagram: '{' } });
    // One bad version does not spoil the next one
    await saveDiagram(theirs, ticketId, { title: 'Repaired', diagram: FLOW, id: 'diagram-0002', expectedVersion: 1 });

    const call = await connect(owner);
    const draft = (await call('list_html_drafts')).find(({ id }: { id: string }) => id === 'draft-binary');
    expect(draft).toMatchObject({ review: null, reviewStatus: 'pending', screenshots: [{ id: 'shot-fine-info' }] });
    expect(draft.error).toMatch(/Screenshot shot-bad-info1 is not valid[\s\S]*shot-bad-info2[\s\S]*The review is not valid/);
    const page = await fetch(draft.previewUrl as string);
    expect([page.status, await page.text()]).toEqual([422, expect.stringContaining('cannot be shown')]);
    const image = await fetch(draft.screenshots[0].url as string);
    expect([image.status, await image.text()]).toEqual([422, expect.stringContaining('This screenshot is not valid')]);
    expect((await call('get_html_draft', { draft_id: 'draft-empty1', version: 1 })).error).toMatch(/The HTML is not valid/);
    await expect(approveDraft(project, { ticketId, id: 'draft-empty1', version: 1 })).rejects.toThrow(/nonempty/);

    const diagrams = await call('list_process_diagrams');
    const [bad, repaired, broken] = [['diagram-0001', 1], ['diagram-0002', 2], ['diagram-0002', 1]].map(([id, version]) => diagrams.find((view: { id: string; version: number }) => view.id === id && view.version === version));
    expect(bad).toMatchObject({ nodes: [], flows: [], error: expect.stringMatching(/must be/) as unknown });
    expect(JSON.stringify(bad)).not.toContain('onerror');
    expect(broken.error).toMatch(/title is not valid[\s\S]*cannot be read/);
    expect(repaired).toMatchObject({ title: 'Repaired', nodes: [{ ref: 'S1' }, { ref: 'S2' }] });
    expect(repaired).not.toHaveProperty('error');
  });
});

describe('the local board', () => {
  let ui: LocalUi;
  let address: URL;
  const call = async (method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const response = await fetch(`${address.origin}/api/projects/${project.id}${route}`, {
      method, headers: { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };

  const door = (step: string): Promise<Response> => fetch(`${address.origin}/api/local/door/${step}`, { method: 'POST', headers: { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' }, body: '{}' });

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    ui = new LocalUi(openDoor(owner), { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' });
    address = new URL(await ui.start());
    await door('unlock');
  });
  afterEach(async () => { await ui.stop(); vi.restoreAllMocks(); });

  it('ends all previews when it is locked', async () => {
    await saveDraft(theirs, ticketId, { title: 'Screen', html: '<p>Secret</p>' });
    const drafts = `/tickets/${ticketId}/drafts`;
    await expect.poll(async () => (await call('GET', drafts)).body.length).toBe(1);
    const preview = address.origin + String((await call('GET', drafts)).body[0].contentUrl);
    expect(await (await fetch(preview)).text()).toContain('Secret');
    await door('lock');
    expect((await fetch(preview)).status).toBe(404);
    await door('unlock');
    expect((await fetch(preview)).status).toBe(404);
  });

  it('shows drafts without its token and lets the person approve the version seen', async () => {
    const draft = await saveDraft(theirs, ticketId, { title: 'Screen', html: EVIL });
    await addScreenshot(theirs, draft, { png_base64: png(390), width: 390, height: 200, theme: 'light' });
    const drafts = `/tickets/${ticketId}/drafts`;
    await expect.poll(async () => (await call('GET', drafts)).body[0]?.screenshots.length).toBe(1);
    const { body: [view] } = await call('GET', drafts);
    const token = address.hash.replace('#token=', '');
    expect(JSON.stringify(view)).not.toContain(token);
    // Frames and images send no token
    const frame = await fetch(`${address.origin}${String(view.contentUrl)}?theme=light`);
    const page = await frame.text();
    expect(frame.headers.get('content-security-policy')).toMatch(/default-src 'none'.*frame-ancestors 'self'; sandbox$/);
    expect(page).toContain('Secret');
    expect(page).not.toMatch(/<script|onclick/);
    expect(page).not.toContain(token);
    const image = await fetch(address.origin + String(view.screenshots[0].url));
    expect([image.status, image.headers.get('content-type')]).toEqual([200, 'image/png']);
    // The address of a draft opens nothing else
    expect((await fetch(`${address.origin}/api/projects`, { headers: { 'X-Agentboard-Token': String(view.contentUrl).split('/')[2] ?? '' } })).status).toBe(401);
    expect((await fetch(address.origin)).headers.get('content-security-policy')).toContain("frame-src 'self'");

    await saveDraft(theirs, ticketId, { title: 'Screen', html: 'New', id: draft.id, expectedVersion: 1 });
    expect(await call('POST', `${drafts}/${draft.id}/versions/1/approve`, { expected_version: view.version_id })).toMatchObject({ status: 409, body: { code: 'version_conflict', present: { version: 2 } } });
    const newest = (await call('GET', drafts)).body[0].version_id as string;
    for (const wrong of [undefined, 2, view.version_id]) expect(await call('POST', `${drafts}/${draft.id}/versions/2/approve`, { expected_version: wrong })).toMatchObject({ status: 409, body: { present: { version: 2, version_id: newest } } });
    expect((await call('POST', `${drafts}/${draft.id}/versions/2/approve`, { expected_version: newest })).body.approvedAt).toEqual(expect.any(String));
    expect((await call('POST', `${drafts}/unknown/versions/1/approve`, { expected_version: newest })).status).toBe(404);
    const details = (await call('GET', '/activity')).body.map((activity: { details: string }) => activity.details);
    expect(details).toEqual(expect.arrayContaining(['HTML draft: Screen v1', 'HTML draft screenshot v1', 'HTML draft: Screen v2', 'User approved HTML draft v2']));
    const events = await (await fetch(`${address.origin}/api/notifications`, { headers: { 'X-Agentboard-Token': token } })).json() as { detail: string }[];
    expect(events[0]?.detail).toBe('User approved HTML draft v2');
  });

  it('shows and deletes process diagrams, and names them in the trash', async () => {
    const { id } = await saveDiagram(theirs, ticketId, { title: 'Flow', diagram: FLOW });
    await saveDiagram(theirs, ticketId, { title: 'Other', diagram: FLOW });
    await saveDraft(theirs, ticketId, { title: 'Screen', html: 'x' });
    const diagrams = `/tickets/${ticketId}/process-diagrams`;
    await expect.poll(async () => (await call('GET', diagrams)).body.length).toBe(2);
    const versionOf = async (): Promise<string> => (await call('GET', diagrams)).body.find((diagram: { id: string }) => diagram.id === id).version_id;
    const first = await versionOf();
    await saveDiagram(theirs, ticketId, { title: 'Flow', diagram: FLOW, id, expectedVersion: 1 });
    expect((await call('DELETE', `${diagrams}/${id}`, { expected_version: first })).status).toBe(409);
    expect((await call('DELETE', `${diagrams}/${id}`, {})).status).toBe(409);
    expect((await call('DELETE', `${diagrams}/${id}`, { expected_version: await versionOf() })).body).toEqual({ deleted: true, id, versions: 2 });
    expect((await call('GET', '/activity')).body[0].details).toBe('Process diagram removed: Flow');
    await call('DELETE', `/tickets/${ticketId}`, { expected_version: (await call('GET', `/tickets/${ticketId}`)).body.version_id });
    expect((await call('GET', `/trash/${ticketId}`)).body).toMatchObject({ drafts: ['Screen'], processDiagrams: ['Other'] });
    const [{ deletionId }] = (await call('GET', '/trash')).body;
    await call('DELETE', `/trash/${ticketId}`, { deletion_id: deletionId });
    expect((await call('GET', '/activity')).body.map((activity: { details: string }) => activity.details)).toContain('Process diagram removed: ');
  });
});
