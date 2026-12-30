import { test, expect, type Page } from './test.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import Database from 'better-sqlite3';
import { PNG } from 'pngjs';
import WebSocket from 'ws';
import { runKeysCommand } from '../../src/keys.js';
import { replaceOwner } from '../../client/src/replace-owner.js';
import { Store } from '../../client/src/store.js';
import { ADMIN_KEY } from './admin-key.js';

// One frontend and two MCP clients, each a separate process with its own keys,
// share an encrypted project through the real server.

// E2E_CLIENT=client/dist/cli.js checks the finished bundle instead of the sources
const CLI = process.env['E2E_CLIENT'] === undefined ? ['--import', 'tsx', path.resolve('client/src/cli.ts')] : [path.resolve(process.env['E2E_CLIENT'])];
test.use({ actionTimeout: 5000 });

let directory: string;
let server: string;
let serverFingerprint = '';
let database: string;
const processes: ChildProcess[] = [];
const connections: Client[] = [];

const environment = (name: string): Record<string, string> =>
  ({ ...process.env as Record<string, string>, AGENTBOARD_CLIENT_HOME: path.join(directory, name), AGENTBOARD_ADMIN_KEY: ADMIN_KEY, AGENTBOARD_SERVER_FINGERPRINT: serverFingerprint });

function run(name: string, ...args: string[]): { child: ChildProcess; lines: string[]; line: (wanted: RegExp) => Promise<string> } {
  const child = spawn(process.execPath, [...CLI, ...args], { env: environment(name) });
  processes.push(child);
  const lines: string[] = [];
  createInterface({ input: child.stdout }).on('line', (text) => lines.push(text));
  createInterface({ input: child.stderr }).on('line', (text) => { if (!/Warning|trace-deprecation/.test(text)) lines.push(`ERROR ${text}`); });
  const line = async (wanted: RegExp): Promise<string> => {
    await expect.poll(() => lines.some((text) => wanted.test(text)), { message: `${name} ${args[0] ?? ''}: ${String(wanted)} in ${lines.join('\n')}`, timeout: 15_000 }).toBe(true);
    return lines.find((text) => wanted.test(text)) as string;
  };
  return { child, lines, line };
}

async function connect(name: string): Promise<(tool: string, args?: Record<string, unknown>) => Promise<any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...CLI, 'mcp'], env: environment(name), stderr: 'ignore' }));
  connections.push(client);
  return async (tool, args = {}) => {
    const { content, isError } = await client.callTool({ name: tool, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    const text = content[0]?.text ?? '';
    if (isError === true) throw new Error(text);
    return JSON.parse(text);
  };
}

/** With an id: an agent the server already knows. */
async function invite(page: Page, name: string, id?: string): Promise<void> {
  await page.click('#agent-count');
  if (id === undefined) await page.fill('#local-invite input[name=name]', name);
  else await page.selectOption('#local-invite select[name=agent]', id);
  await page.click('#local-invite button[type=submit]');
  const text = await page.locator('#local-code').textContent() ?? '';
  expect(text).toContain('"agentboard-encrypted"');
  const pairing = run(name, 'pair', /ab1\.\S+/.exec(text)?.[0] ?? '');
  const shown = (/number (\d{3} \d{3})/.exec(await pairing.line(/number/)) ?? [])[1];
  await expect(page.locator('#local-number')).toHaveText(shown ?? '');
  await page.click('[data-action=allow]');
  await expect(page.locator('#local-invitation')).toContainText(`${name} is set up.`);
  // The way for later: under the agent, with its name
  const later = page.locator('.agent-row', { hasText: name }).locator('+ .local-connect');
  await expect(later.locator('code')).toHaveText([/"mcpServers"[\s\S]*whoami/, /^\{[\s\S]*"command": "npx"[\s\S]*"--as"[\s\S]*\}$/, /^claude mcp add -s user agentboard-encrypted -- .+ mcp --as [a-z0-9-]+$/, /^codex mcp add agentboard-encrypted -- .+ mcp --as [a-z0-9-]+$/]);
  await pairing.line(/Set up as/);
  // Neither key ever shows up in what the agent sees
  expect(pairing.lines.join('\n')).not.toMatch(/ab-[0-9a-f]{8}/);
  await page.click('dialog[open] [data-action=close]');
}

const PASSWORD = 'seven quiet Lamps 48 under water';

/** A passkey as on a laptop, without a person. It computes the same secret values as a real one. */
async function addAuthenticator(page: Page): Promise<void> {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
}

const addressOf = async (started: ReturnType<typeof run>): Promise<string> => (/http\S+/.exec(await started.line(/Open/)) ?? [])[0] ?? '';

/** From the command to the open board, as the owner does it. */
async function setUpOwner(page: Page): Promise<{ address: string; phrase: string; recoveryFile: string; program: ReturnType<typeof run> }> {
  await addAuthenticator(page);
  const program = run('owner', 'init', server);
  const address = await addressOf(program);
  await page.goto(address);
  await page.fill('#new-password', PASSWORD);
  await page.fill('#repeat-password', PASSWORD);
  await page.click('#create-passkey');
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);
  const phrase = (await page.locator('#words li').allTextContents()).join(' ');
  expect(phrase.split(' ')).toHaveLength(24);
  await expect(page.locator('#sheet-server-fingerprint')).toHaveText(serverFingerprint);
  await page.click('#saved');
  await page.fill('#new-phrase', phrase);
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#done')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const recoveryFile = path.join(directory, 'recovery.json');
  await download.saveAs(recoveryFile);
  await page.click('#continue');
  await expect(page.locator('#local-create')).toBeVisible();
  return { address, phrase, recoveryFile, program };
}

let serverProcess: ChildProcess;
async function startServer(encryptedOnly = false): Promise<void> {
  serverProcess = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, PORT: new URL(server).port, HOST: '127.0.0.1', DB_PATH: database, ADMIN_API_KEY: ADMIN_KEY, ENCRYPTED_ONLY: String(encryptedOnly) }, stdio: 'ignore',
  });
  processes.push(serverProcess);
  await expect.poll(() => fetch(`${server}/login.html`).then(() => true, () => false), { timeout: 15_000 }).toBe(true);
}
async function end(child: ChildProcess): Promise<void> {
  child.kill();
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
}

// An own server for each test: it can have only one owner
test.beforeEach(async ({}, { title }) => {
  const encryptedOnly = title.includes('only accepts encrypted connections');
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-encrypted-'));
  database = path.join(directory, 'board.db');
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address() as AddressInfo;
  await new Promise((resolve) => reservation.close(resolve));
  server = `http://127.0.0.1:${String(port)}`;
  await startServer(encryptedOnly);
  // As a person would do it: read on the server, not over the network
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/keys.ts', 'fingerprint'], { env: { ...process.env, DB_PATH: database } });
  serverFingerprint = /(?:[0-9A-F]{4} ){9}[0-9A-F]{4}/.exec(stdout)?.[0] ?? '';
});

test.afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const child of processes.splice(0)) {
    await end(child);
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

for (const [name, encryptedOnly] of [['', false], [' on a server that only accepts encrypted connections', true]] as const) test(`a frontend and two MCP clients read, write and follow the same encrypted tickets${name}`, async ({ page }) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Not in the preview of a draft: it is isolated and has no storage
  await page.addInitScript(() => { if (window === window.top) localStorage.setItem('agentboard.language', 'en'); });

  // --- Setup: owner with frontend, then two agents by pairing code
  const { address, phrase } = await setUpOwner(page);
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=name]', 'Secret-Project');
  await page.click('dialog[open] button[type=submit]');
  await expect(page.locator('#board')).toBeVisible();
  const projectId = page.url().split('/projects/')[1] ?? '';
  await invite(page, 'Hermes');
  await invite(page, 'Iris');

  const [hermes, iris] = await Promise.all([connect('Hermes'), connect('Iris')]);
  const watchers = { Hermes: run('Hermes', 'watch'), Iris: run('Iris', 'watch') };
  await Promise.all(Object.values(watchers).map((watcher) => watcher.line(/watching/)));

  // An API key alone is worth nothing, wherever it is tried
  const stored = (name: string): { credential: string } => JSON.parse(fs.readFileSync(path.join(directory, name, name === 'owner' ? 'owner.json' : 'identity.json'), 'utf8')) as { credential: string };
  const socketWith = (headers: Record<string, string>): WebSocket => new WebSocket(`${server.replace('http', 'ws')}/graphql`, 'graphql-transport-ws', { headers });
  const copied = { 'X-Api-Key': stored('Iris').credential };
  expect((await once(socketWith(copied), 'error') as [Error])[0].message).toMatch(/40[13]/);
  for (const route of ['/api/projects', '/api/e2e/projects', '/mcp', '/graphql']) {
    const headers = { ...copied, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
    expect([401, 403]).toContain((await fetch(server + route, { method: route.startsWith('/api') ? 'GET' : 'POST', headers, ...(route.startsWith('/api') ? {} : { body: '{}' }) })).status);
  }

  // What travels over GraphQL, read by a signed-in person but without decrypting
  const raw: string[] = [];
  const session = { Cookie: `agentboard_session=${stored('owner').credential}` };
  const socket = socketWith(session);
  if (encryptedOnly) {
    expect((await once(socket, 'error') as [Error])[0].message).toContain('403');
    expect((await fetch(`${server}/api/projects`, { headers: session })).status).toBe(403);
  } else {
    socket.on('message', (data: Buffer) => {
      const text = data.toString();
      raw.push(text);
      if (text.includes('connection_ack')) socket.send(JSON.stringify({ id: '1', type: 'subscribe', payload: { query: `subscription { encryptedEntryAdded(projectId: "${projectId}") { seq hash stored } }` } }));
    });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'connection_init' }));
    await expect.poll(() => raw.length).toBeGreaterThan(0);
    await page.waitForTimeout(500);
  }

  // --- Each of the three writes a ticket
  const fromHermes = await hermes('create_ticket', { project_id: projectId, title: 'Secret-Hermes', description: 'Secret-text **bold**', priority: 'high' });
  const fromIris = await iris('create_ticket', { project_id: projectId, title: 'Secret-Iris', group: 'web' });
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=title]', 'Secret-Frontend');
  await page.fill('dialog[open] textarea[name=description]', 'Secret-written in the browser');
  await page.click('dialog[open] button[type=submit]');

  // --- All three read all three. The frontend got them by event, without a reload
  const titles = ['Secret-Frontend', 'Secret-Hermes', 'Secret-Iris'];
  for (const title of titles) await expect(page.locator('.ticket-card', { hasText: title })).toBeVisible();
  for (const agent of [hermes, iris]) {
    const { data } = await agent('list_tickets', { project_id: projectId });
    expect(data.map((ticket: { title: string }) => ticket.title).sort()).toEqual(titles);
  }
  const fromFrontend = (await iris('list_tickets', { project_id: projectId })).data.find((ticket: { title: string }) => ticket.title === 'Secret-Frontend');
  expect(await hermes('get_ticket', { project_id: projectId, ticket_id: fromFrontend.id })).toMatchObject({ description: 'Secret-written in the browser', agentId: null });
  expect(await iris('get_ticket', { project_id: projectId, ticket_id: fromHermes.id })).toMatchObject({ description: 'Secret-text **bold**', priority: 'high' });

  // --- Each changes or comments on the ticket of another
  await hermes('add_comment', { project_id: projectId, ticket_id: fromFrontend.id, body: 'Secret-comment by Hermes' });
  await iris('move_ticket', { project_id: projectId, ticket_id: fromHermes.id, column: 'in_progress' });
  await expect(page.locator('.column[data-column=in_progress] .ticket-card', { hasText: 'Secret-Hermes' })).toBeVisible();
  await page.locator('.ticket-card', { hasText: 'Secret-Frontend' }).click();
  await expect(page.locator('#modal-comments')).toContainText('Secret-comment by Hermes');
  await page.fill('#local-comment', 'Secret-reply from the browser');
  await page.click('.local-comment button[type=submit]');
  await expect(page.locator('#modal-comments')).toContainText('Secret-reply from the browser');
  await expect.poll(async () => (await iris('get_comments', { project_id: projectId, ticket_id: fromFrontend.id })).map((comment: { body: string }) => comment.body))
    .toEqual(['Secret-comment by Hermes', 'Secret-reply from the browser']);
  // Live in the open dialog as well
  await iris('add_comment', { project_id: projectId, ticket_id: fromFrontend.id, body: 'Secret-live comment' });
  await expect(page.locator('#modal-comments')).toContainText('Secret-live comment');

  // --- Both agents received every event and decrypted it
  for (const watcher of Object.values(watchers)) {
    await watcher.line(/Secret-live comment/);
    const events = watcher.lines.slice(1).map((text) => JSON.parse(text) as { action: string; ticket?: { title: string }; comment?: { body: string } });
    expect(events.map((event) => [event.action, event.comment?.body ?? event.ticket?.title])).toEqual([
      ['ticket_created', 'Secret-Hermes'], ['ticket_created', 'Secret-Iris'], ['ticket_created', 'Secret-Frontend'],
      ['comment_added', 'Secret-comment by Hermes'], ['ticket_moved', 'Secret-Hermes'],
      ['comment_added', 'Secret-reply from the browser'], ['comment_added', 'Secret-live comment'],
    ]);
  }

  // --- The server never sees any of it
  await expect.poll(() => raw.filter((text) => text.includes('encryptedEntryAdded')).length).toBe(encryptedOnly ? 0 : 7);
  expect(raw.join('\n')).not.toContain('Secret-');
  const inDatabase = [database, `${database}-wal`].filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, 'latin1')).join('');
  expect(inDatabase).toContain(projectId);
  expect(inDatabase).not.toContain('Secret-');
  expect(inDatabase).not.toContain(phrase);
  socket.close();

  // --- A draft with a screenshot and a process diagram show up in the open dialog, without scripts
  const target = { project_id: projectId, ticket_id: fromFrontend.id };
  const draft = await hermes('save_html_draft', { ...target, title: 'Secret-Screen', html: '<h1>Secret-draft</h1><script>document.body.textContent = "script"</script>' });
  await expect(page.frameLocator('#ticket-drafts iframe').getByRole('heading')).toHaveText('Secret-draft');
  await hermes('add_draft_screenshot', { ...target, draft_id: draft.id, version: 1, expected_version: draft.version_id, width: 390, height: 200, theme: 'light', png_base64: PNG.sync.write(new PNG({ width: 390, height: 200 })).toString('base64') });
  await expect.poll(() => page.locator('#ticket-drafts .draft-shots img').evaluateAll((images) => images.map((image) => { image.scrollIntoView(); return (image as HTMLImageElement).naturalWidth; }))).toEqual([390]);
  await page.getByRole('button', { name: 'Approve this version' }).click();
  await expect(page.locator('#ticket-drafts')).toContainText('Approved by user');
  expect((await iris('list_html_drafts', target))[0].approvedAt).not.toBeNull();
  await iris('save_process_diagram', {
    ...target, title: 'Secret-Flow', lanes: [{ id: 'user', name: 'User' }], flows: [{ from: 'a', to: 'b' }],
    nodes: [{ id: 'a', type: 'start', label: 'Open', lane: 'user' }, { id: 'b', type: 'end', label: 'Secret-end', lane: 'user' }],
  });
  await expect(page.locator('#ticket-process svg')).toContainText('Secret-end');
  // Somebody saves a new version while the person is asked: it is shown and not deleted
  const [known] = await iris('list_process_diagrams', target);
  const notices: string[] = [];
  page.on('dialog', (dialog) => { void (async (): Promise<void> => {
    notices.push(dialog.message());
    if (dialog.type() === 'confirm') await iris('save_process_diagram', { ...target, title: 'Secret-Flow 2', lanes: known.lanes, nodes: known.nodes, flows: known.flows, diagram_id: known.id, expected_version: known.version_id });
    await dialog.accept();
  })(); });
  await page.locator('#ticket-process').getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('#ticket-process')).toContainText('Secret-Flow 2');
  // The new version arrives as an event, perhaps before the refusal
  await expect.poll(() => notices).toEqual([expect.stringContaining('Remove this process diagram'), expect.stringContaining('Not removed')]);
  page.removeAllListeners('dialog');
  expect([database, `${database}-wal`].filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, 'latin1')).join('')).not.toContain('Secret-');

  // --- Nobody overwrites or deletes what they have not seen, and nothing typed gets lost
  if (await page.locator('.ticket-panel.hidden').count() > 0) await page.locator('.ticket-card', { hasText: 'Secret-Frontend' }).click();
  await page.click('#local-edit');
  await page.fill('.edit-ticket [name=title]', 'Secret-Frontend, typed here');
  const { version_id: version } = await hermes('get_ticket', target);
  await hermes('update_ticket', { ...target, title: 'Secret-Frontend by Hermes', expected_version: version });
  await expect(page.locator('#modal-title')).toHaveText('Secret-Frontend by Hermes');
  await page.click('.edit-ticket [type=submit]');
  await expect(page.locator('#edit-ticket-present-title')).toContainText('Secret-Frontend by Hermes');
  await expect(page.locator('.edit-ticket [name=title]')).toHaveValue('Secret-Frontend, typed here');
  await shoot(page, 'conflict');
  expect((await iris('get_ticket', target)).title).toBe('Secret-Frontend by Hermes');
  await page.click('.edit-ticket [type=submit]');
  await expect(page.locator('.edit-ticket')).toHaveCount(0);
  await expect(page.locator('#modal-title')).toHaveText('Secret-Frontend, typed here');
  await expect(hermes('update_ticket', { ...target, title: 'x', expected_version: version })).rejects.toThrow(/version_conflict.*typed here/s);

  // After a restored backup nobody has seen what would be deleted: only reading it again helps
  const ticketRoute = `**/api/projects/${projectId}/tickets/${target.ticket_id}`;
  await page.route(ticketRoute, async (route) => {
    if (route.request().method() !== 'DELETE') { await route.fallback(); return; }
    await route.fulfill({ status: 409, json: { code: 'version_conflict', error: 'x', present: { ticket: { title: 'Secret-restored', version_id: 'x' } } } });
  });
  await page.click('#local-delete');
  await page.click('.edit-ticket [type=submit]');
  await expect(page.locator('.edit-ticket-present')).toContainText('no longer exists');
  await expect(page.locator('.edit-ticket [type=submit]')).toBeHidden();
  await page.click('.edit-ticket .dialog-actions button');
  await expect(page.locator('.edit-ticket')).toHaveCount(0);
  await page.unroute(ticketRoute);

  await page.click('#local-delete');
  await iris('add_comment', { ...target, body: 'Secret-do not delete this yet' });
  await expect(page.locator('#modal-comments')).toContainText('Secret-do not delete this yet');
  await page.click('.edit-ticket [type=submit]');
  await expect(page.locator('.edit-ticket-present')).toContainText('Secret-do not delete this yet');
  await shoot(page, 'conflict-delete');
  expect((await iris('get_ticket', target)).title).toBe('Secret-Frontend, typed here');
  // Seen now, so it goes through
  await page.click('.edit-ticket [type=submit]');
  await expect(page.locator('.edit-ticket')).toHaveCount(0);
  await expect(page.locator('.ticket-card', { hasText: 'typed here' })).toHaveCount(0);
  await expect(iris('get_ticket', target)).rejects.toThrow(/not found/);

  const { columns, version_id: projectVersion } = await hermes('get_project', { project_id: projectId });
  await page.click('#edit-columns-btn');
  await hermes('update_project', { project_id: projectId, expected_version: projectVersion, columns: [...columns.slice(0, 1), { id: 'late', title: 'Secret-late' }, ...columns.slice(1)] });
  await page.locator('.columns-editor-title').first().fill('Secret-first');
  await page.locator('[data-action=save-columns]').click();
  await expect(page.locator('#columns-error')).toContainText('Secret-late');
  await expect(page.locator('.columns-editor-title').first()).toHaveValue('Secret-first');
  await page.locator('[data-action=close-columns]').first().click();

  // --- Rules apply although the server cannot read anything
  const { agentId } = await hermes('whoami');
  await iris('assign_ticket', { project_id: projectId, ticket_id: fromIris.id, assignee_id: (await iris('whoami')).agentId });
  const second = await hermes('create_ticket', { project_id: projectId, title: 'Secret-same group', group: 'web', depends_on: [fromIris.id] });
  await expect(hermes('assign_ticket', { project_id: projectId, ticket_id: second.id, assignee_id: agentId })).rejects.toThrow(/already belongs to another agent/);
  await expect(hermes('move_ticket', { project_id: projectId, ticket_id: second.id, column: 'in_progress' })).rejects.toThrow(/unfinished/);

  // --- Whoever is removed is locked out, the others go on with a new key
  await page.goto(`${new URL(address).origin}/projects/${projectId}`);
  await page.click('#agent-count');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await page.locator('#local-members .agent-row', { hasText: 'Iris' }).getByRole('button').click();
  await expect(page.locator('#local-members')).not.toContainText('Iris');
  await hermes('create_ticket', { project_id: projectId, title: 'Secret-after removal' });
  await expect(iris('list_tickets', { project_id: projectId })).rejects.toThrow(/not found/);
  await page.click('dialog[open] [data-action=close]');
  await expect(page.locator('.ticket-card', { hasText: 'Secret-after removal' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the owner locks and unlocks, changes the factors and opens a new computer', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { localStorage.setItem('agentboard.language', 'en'); });
  const { phrase, recoveryFile, program } = await setUpOwner(page);
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=name]', 'Secret-Project');
  await page.click('dialog[open] button[type=submit]');
  await expect(page.locator('#board')).toBeVisible();

  // Locked: nothing to see, and the passkey alone opens it again. The board is still loading and hears of it first
  await page.route('**/door/lock', async (route) => {
    const refused = page.waitForResponse((answer) => answer.status() === 423);
    const response = await route.fetch();
    await refused;
    // By then the page has left, and the request with it
    await route.fulfill({ response }).catch(() => undefined);
  }, { times: 1 });
  await page.click('#local-lock');
  await expect(page.locator('#passkey-only')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('Secret-Project');
  await page.click('#passkey-only');
  await expect(page.getByText('Secret-Project').first()).toBeVisible();

  // New factors with the same passkey. The old phrase is worthless afterwards
  await page.goto(`${new URL(page.url()).origin}/protect`);
  await page.fill('#code', (/\d{3} \d{3}/.exec(await program.line(/Code for changing/)) ?? [])[0] ?? '');
  await page.click('#change-form [type=submit]');
  await page.fill('#new-password', `${PASSWORD} new`);
  await page.fill('#repeat-password', `${PASSWORD} new`);
  await page.click('#known-passkeys button');
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);
  const newPhrase = (await page.locator('#words li').allTextContents()).join(' ');
  expect(newPhrase).not.toBe(phrase);
  await page.click('#saved');
  await page.fill('#new-phrase', phrase);
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#error')).toContainText('not the words shown');
  await page.fill('#new-phrase', newPhrase);
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#done')).toBeVisible();

  // Neither secret keys nor factors are on the disk
  const kept = fs.readdirSync(path.join(directory, 'owner')).filter((name) => name.endsWith('.json')).map((name) => fs.readFileSync(path.join(directory, 'owner', name), 'utf8')).join('');
  for (const secret of [PASSWORD, phrase, newPhrase, 'secretKeys']) expect(kept).not.toContain(secret);

  // An empty computer: password and phrase, then the fingerprint
  const other = await browser.newContext();
  const second = await other.newPage();
  await second.addInitScript(() => { localStorage.setItem('agentboard.language', 'en'); });
  await second.goto(await addressOf(run('second', 'init', server)));
  await expect(second.locator('#unlock-form')).toBeVisible();
  await second.fill('#password', PASSWORD);
  await second.fill('#phrase', phrase);
  await second.click('#unlock-form [type=submit]');
  await expect(second.locator('#error')).toContainText('cannot be opened');
  await second.fill('#password', `${PASSWORD} new`);
  await second.fill('#phrase', newPhrase);
  await second.click('#unlock-form [type=submit]');
  await expect(second.locator('#fingerprint')).toHaveText(/^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
  await second.click('#same');
  await expect(second.getByText('Secret-Project').first()).toBeVisible();
  // The outdated recovery file is refused
  await second.click('#local-lock');
  // The page decides itself whether this is open, once it is complete
  await expect(second.locator('#other-ways')).toBeVisible();
  await second.locator('#other-ways').evaluate((details) => { (details as HTMLDetailsElement).open = true; });
  await second.fill('#password', PASSWORD);
  await second.fill('#phrase', phrase);
  await second.setInputFiles('#file', recoveryFile);
  await second.click('#unlock-form [type=submit]');
  await expect(second.locator('#error')).toContainText('older');
  await other.close();
  expect(errors).toEqual([]);

  // The next start has the same address, so the browser still knows the language
  await end(program.child);
  const visitor = await (await browser.newContext({ locale: 'en-US' })).newPage();
  const start = async (): Promise<string> => {
    const board = run('owner', 'ui');
    await visitor.goto(await addressOf(board));
    await expect(visitor.locator('#passkey-only')).toBeVisible();
    const { origin } = new URL(visitor.url());
    const language = await visitor.locator('[data-language-select]').inputValue();
    await visitor.selectOption('[data-language-select]', 'de');
    await end(board.child);
    return `${origin} ${language}`;
  };
  const { origin } = new URL(page.url());
  expect(await start()).toBe(`${origin} en`);
  expect(await start()).toBe(`${origin} de`);
});

test('the page of the owner keys speaks the language of the browser, or the chosen one', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'fr-CA' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await addAuthenticator(page);
  await page.goto(await addressOf(run('owner', 'init', server)));
  const [title, language] = [page.locator('#setup-title'), page.locator('[data-language-select]')];
  await expect(title).toHaveText('Protège tes clés');
  await expect(language).toHaveValue('fr');

  // Another language keeps what was typed and translates what is shown already
  await page.fill('#new-password', 'short');
  await page.fill('#repeat-password', 'short');
  await page.click('#create-passkey');
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);
  const phrase = (await page.locator('#words li').allTextContents()).join(' ');
  await page.click('#saved');
  await page.fill('#new-phrase', phrase);
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#error')).toHaveText('Le mot de passe doit avoir au moins 16 caractères');
  await language.selectOption('pt-BR');
  await expect(title).toHaveText('Proteja suas chaves');
  await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
  await expect(page.locator('#error')).toHaveText('A senha precisa de pelo menos 16 caracteres');
  await expect(page.locator('#new-password')).toHaveValue('short');
  await expect(page.locator('#new-phrase')).toHaveValue(phrase);
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);

  // The choice survives a reload. The board has English and German only, and is never half translated
  await page.reload();
  await expect(title).toHaveText('Proteja suas chaves');
  await expect(language).toHaveValue('pt-BR');
  await page.fill('#new-password', PASSWORD);
  await page.fill('#repeat-password', PASSWORD);
  await page.click('#create-passkey');
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);
  const words = (await page.locator('#words li').allTextContents()).join(' ');
  await page.click('#saved');
  await page.fill('#new-phrase', words);
  await page.click('#setup-form [type=submit]');
  await page.click('#continue');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.click('#language-continue');
  await page.click('#local-lock');
  await expect(page.locator('#passkey-only')).toHaveText('Desbloquear com a passkey');

  // Unlocking says it in the chosen language, and which word is wrong
  await page.locator('#other-ways').evaluate((details) => { (details as HTMLDetailsElement).open = true; });
  await page.fill('#password', PASSWORD);
  await page.fill('#phrase', words.replace(/^\S+/, 'xyz'));
  await page.click('#unlock-form [type=submit]');
  await expect(page.locator('#error')).toHaveText(/^A palavra 1 da frase de recuperação está escrita errado$/);
  await language.selectOption('es');
  await expect(page.locator('#error')).toHaveText(/^La palabra 1 de la frase de recuperación está mal escrita$/);
  await expect(page.locator('#needed')).toContainText('La passkey o la frase de recuperación');
  await expect(page.locator('#password')).toHaveValue(PASSWORD);
  await context.close();
  expect(errors).toEqual([]);
});

test('the owner changes the owner keys after a theft, and everyone follows', async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { localStorage.setItem('agentboard.language', 'en'); });
  const { phrase, program } = await setUpOwner(page);
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=name]', 'Secret-Project');
  await page.click('dialog[open] button[type=submit]');
  await expect(page.locator('#board')).toBeVisible();
  const projectId = page.url().split('/projects/')[1] ?? '';
  await invite(page, 'Hermes');
  await invite(page, 'Iris');
  const hermes = await connect('Hermes');
  await hermes('create_ticket', { project_id: projectId, title: 'Secret-before' });

  // Agents may write to a readable project, allowed with the earlier keys
  const { origin } = new URL(page.url());
  const headers = { 'X-Admin-Key': ADMIN_KEY, 'Content-Type': 'application/json' };
  const readable = await (await fetch(`${server}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'Readable' }) })).json() as { id: string };
  const allowing = run('owner', 'allow-plain', readable.id);
  await page.goto(await addressOf(allowing));
  await page.click('#passkey-only');
  await allowing.line(/Project "Readable"/);
  allowing.child.stdin?.write('yes\n');
  await allowing.line(/Allowed\./);

  // The guide leads to the new keys
  await page.goto(`${origin}/owner-keys.html`);
  await expect(page.locator('#computers li')).toHaveCount(1);
  await expect(page.locator('#plain')).toBeHidden();
  await page.click('#guide-computer summary');
  await expect(page.locator('#guide-computer')).toContainText('reset the admin key');
  const oldFingerprint = await page.locator('#fingerprint').textContent() ?? '';
  await page.click('#change');
  await page.fill('#code', (/\d{3} \d{3}/.exec(await program.line(/Code for new owner keys/)) ?? [])[0] ?? '');
  await page.click('#change-form [type=submit]');
  await expect(page.locator('#change-note')).toBeVisible();
  await page.fill('#new-password', `${PASSWORD} new`);
  await page.fill('#repeat-password', `${PASSWORD} new`);
  await page.click('#create-passkey');
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);
  const newPhrase = (await page.locator('#words li').allTextContents()).join(' ');
  expect(newPhrase).not.toBe(phrase);
  const newFingerprint = await page.locator('#sheet-owner-fingerprint').textContent() ?? '';
  expect(newFingerprint).not.toBe(oldFingerprint);
  await page.click('#saved');
  await page.fill('#new-phrase', newPhrase);
  await page.fill('#admin-key', ADMIN_KEY);
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#done')).toBeVisible();

  // On the board, the project is read-only until its members are compared
  await page.goto(`${new URL(page.url()).origin}/projects/${projectId}`);
  await expect(page.locator('.local-outdated')).toContainText('1 project still uses');
  await expect(hermes('create_ticket', { project_id: projectId, title: 'x' })).rejects.toThrow(/replace-owner/);
  await page.click('.local-outdated');
  await expect(page.locator('#fingerprint')).toHaveText(newFingerprint);
  const members = page.locator('#projects .door-member');
  // The computer has a new key and cannot be confirmed
  await expect(members).toHaveCount(2);
  await expect(page.locator('.door-member input:checked')).toHaveCount(0);
  if (process.env['E2E_SHOTS'] !== undefined) await page.screenshot({ path: path.join(process.env['E2E_SHOTS'], 'owner-keys.png'), fullPage: true });
  await members.filter({ hasText: 'Hermes' }).locator('input').check();
  const asked: string[] = [];
  page.once('dialog', (dialog) => { asked.push(dialog.message()); void dialog.accept(); });
  await page.click('#projects button[type=submit]');
  await expect(page.locator('#open-projects')).toBeHidden();
  expect(asked.join()).toContain('lose access: Iris');

  // The earlier permission counts only after the owner has confirmed it
  const allowed = page.locator('#plain-projects .door-member');
  await expect(allowed).toHaveCount(1);
  await expect(allowed).toContainText(readable.id);
  await expect(allowed.locator('input')).not.toBeChecked();
  await allowed.locator('input').check();
  await page.click('#plain-form button[type=submit]');
  await expect(page.locator('#plain')).toBeHidden();

  // The agent waits for a person. Without a terminal, the command refuses
  await expect(hermes('list_tickets', { project_id: projectId })).rejects.toThrow(/replace-owner/);
  await run('Hermes', 'replace-owner').line(/Only a person/);
  await replaceOwner(new Store(path.join(directory, 'Hermes')), () => Promise.resolve(newFingerprint));
  const again = await connect('Hermes');
  await again('create_ticket', { project_id: projectId, title: 'Secret-after' });
  await replaceOwner(new Store(path.join(directory, 'Iris')), () => Promise.resolve(newFingerprint));
  await expect((await connect('Iris'))('list_tickets', { project_id: projectId })).rejects.toThrow(/not found/);
  await page.goto(`${new URL(page.url()).origin}/projects/${projectId}`);
  for (const title of ['Secret-before', 'Secret-after']) await expect(page.locator('.ticket-card', { hasText: title })).toBeVisible();
  await expect(page.locator('.local-problem')).toHaveCount(0);

  // The new passkey alone opens this computer
  await page.click('#local-lock');
  await page.click('#passkey-only');
  await expect(page.locator('#local-create')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a first setup on the computer of the server shows the admin key, and encrypted projects have no tag', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const address = `http://127.0.0.1:${String((free.address() as AddressInfo).port)}`;
  free.close();
  const { ADMIN_API_KEY: unused, AGENTBOARD_ADMIN_KEY: unusedToo, ...clean } = process.env;
  const setup = path.join(directory, 'setup');
  const env = { ...clean, PORT: new URL(address).port, HOST: '127.0.0.1', DB_PATH: path.join(directory, 'first.db'), AGENTBOARD_SETUP_DIR: setup, AGENTBOARD_CLIENT_HOME: path.join(directory, 'first') };
  const key = /admin-\S+/.exec(runKeysCommand(['first-start'], env, true).join('\n'))?.[0] ?? '';
  const print = /([0-9A-F]{4} ){9}[0-9A-F]{4}/.exec(runKeysCommand(['fingerprint'], env, false).join('\n'))?.[0] ?? '';
  processes.push(spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: 'ignore' }));
  await expect.poll(() => fetch(`${address}/login.html`).then(() => true, () => false), { timeout: 15_000 }).toBe(true);

  // Nobody types the admin key: standard input is closed
  const client = spawn(process.execPath, [...CLI, 'init', address], { env: { ...env, AGENTBOARD_SERVER_FINGERPRINT: print }, stdio: ['ignore', 'pipe', 'pipe'] });
  processes.push(client);
  let output = '';
  for (const stream of [client.stdout, client.stderr]) stream.on('data', (data: Buffer) => { output += data.toString(); });
  await expect.poll(() => /http\S+token=\S+/.exec(output)?.[0] ?? output, { timeout: 15_000 }).toMatch(/^http/);
  expect(output).not.toContain(key);
  await addAuthenticator(page);
  await page.goto(/http\S+token=\S+/.exec(output)?.[0] ?? '');
  await expect(page.locator('#first-key')).toHaveText(key);
  await expect(page.locator('#intro')).toContainText('post-quantum');
  const logo = page.getByRole('img', { name: 'Aionda' });
  expect(await logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  // Once the short animation is over, the server shows nothing readable
  await expect(page.locator('#view-cipher')).toHaveText('q7Vx/T2mKe9Rb+Lw4Zs0uA==');
  const home = page.getByRole('link', { name: 'aionda.com' });
  await expect(home).toHaveAttribute('href', 'https://aionda.com');
  await expect(home).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.locator('.door-footer p')).toHaveText('Agentboard is an open source project by Aionda.');
  await expect(page.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', 'https://github.com/AiondaDotCom/agentboard');
  for (const [colorScheme, width] of [['dark', 1280], ['light', 1280], ['light', 390], ['dark', 390]] as const) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const selection = page.locator('.door header select');
    expect((await selection.boundingBox())?.y).toBeLessThan(((await logo.boundingBox())?.y ?? 0) + 20);
    await page.screenshot({ path: test.info().outputPath(`setup-${colorScheme}-${String(width)}.png`) });
    await page.locator('.door-footer').screenshot({ path: test.info().outputPath(`footer-${colorScheme}-${String(width)}.png`) });
  }
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('#sheet')).toBeVisible();
  await expect(page.locator('.door-brand')).toBeHidden();
  await page.screenshot({ path: test.info().outputPath('print.png') });
  await page.emulateMedia({ media: null, colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.selectOption('[data-language-select]', 'de');
  await expect(page.locator('#intro')).toContainText('Ende-zu-Ende');
  await expect(page.locator('.door-footer p')).toHaveText('Agentboard ist ein Open-Source-Projekt von Aionda.');
  await page.screenshot({ path: test.info().outputPath('intro.png') });
  await page.fill('#new-password', PASSWORD);
  await page.fill('#repeat-password', PASSWORD);
  await page.click('#create-passkey');
  await expect(page.locator('#new-passkeys li')).toHaveCount(1);
  const phrase = (await page.locator('#words li').allTextContents()).join(' ');
  await page.click('#saved');
  await page.fill('#new-phrase', phrase);
  // Not without having saved it
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#done')).toBeHidden();
  await page.locator('#first-key-field').screenshot({ path: test.info().outputPath('first-key.png') });
  await page.check('#first-key-saved');
  await page.click('#setup-form [type=submit]');
  await expect(page.locator('#done')).toBeVisible();
  await expect(page.locator('#first-key')).toHaveText('');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator('#connect-claude')).toHaveText(/^claude mcp add -s user agentboard-encrypted -- npx -y @aiondadotcom\/agentboard-client@\S+ mcp --as claude-code$/);
  await expect(page.locator('#connect-codex')).toHaveText(/^codex mcp add agentboard-encrypted -- npx -y \S+ mcp --as codex$/);
  expect(JSON.parse(await page.locator('#connect-json').textContent() ?? '')).toMatchObject({ mcpServers: { 'agentboard-encrypted': { command: 'npx' } } });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.click('#copy-codex');
  // The button says for a moment that it worked
  await expect(page.locator('#copy-codex')).toHaveClass(/copied/);
  await expect(page.locator('#copy-codex')).toHaveText(/^✓ /);
  await expect(page.locator('#copy-codex')).not.toHaveClass(/copied/);
  await expect(page.locator('#copy-codex')).not.toHaveText(/✓/);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await page.locator('#connect-codex').textContent());
  await page.screenshot({ path: test.info().outputPath('done.png'), fullPage: true });
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: test.info().outputPath('done-small.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.selectOption('[data-language-select]', 'en');
  expect(fs.readdirSync(setup)).toEqual([]);

  // The state comes from the project, and the name only from the person
  await page.click('#continue');
  const { origin } = new URL(page.url());
  const create = async (name: string): Promise<string> => page.evaluate(async (given) => {
    const response = await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: given }) });
    return ((await response.json()) as { id: string }).id;
  }, name);
  const id = await create('Plans (not encrypted)');
  await create('Second');
  await page.goto(`${origin}/`);
  await expect(page.locator('#overview-tbody tr')).toHaveCount(2);
  await expect(page.locator('.encryption-tag')).toHaveCount(0);
  await page.goto(`${origin}/projects/${id}`);
  await expect(page.locator('.board-project-title')).toHaveText('Plans (not encrypted)');
  await expect(page.locator('.encryption-tag')).toHaveCount(0);
  if (await page.locator('#language-welcome').isVisible()) await page.click('#language-continue');
  await page.click('.board-project-rename');
  // Somebody else is faster
  await page.evaluate(async (project) => fetch(`/api/projects/${project}/name`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Faster', shown: 'Plans (not encrypted)' }) }), id);
  await page.fill('#rename-name', 'Plans');
  await page.click('#rename-form [type=submit]');
  await expect(page.locator('#rename-error')).toContainText('“Faster”');
  await page.click('#rename-form [type=submit]');
  await expect(page.locator('.board-project-title')).toHaveText('Plans');
  await expect(page.locator('#rename-dialog')).toBeHidden();
  // All buttons of the settings have the same width and distance
  await page.click('#settings-toggle');
  const boxes = await page.locator('#settings-dialog .btn-logout').filter({ visible: true }).evaluateAll((buttons) => buttons.map((button) => { const { left, width, top, bottom } = button.getBoundingClientRect(); return { left, width, top, bottom }; }));
  await page.locator('#settings-dialog').screenshot({ path: test.info().outputPath('settings.png') });
  expect(boxes).toHaveLength(2);
  const [upper, lower] = boxes as [typeof boxes[0], typeof boxes[0]];
  expect([lower?.left, lower?.width]).toEqual([upper?.left, upper?.width]);
  expect((lower?.top ?? 0) - (upper?.bottom ?? 0)).toBeCloseTo(10, 0);
  await page.click('#settings-close');
  // An agent on the computer of the owner, exactly as the text for it says
  await page.click('#agent-count');
  await page.fill('#local-invite input[name=name]', 'Claude Code');
  await page.locator('#local-invite input[name=project]').first().check();
  await page.click('#local-invite button[type=submit]');
  const prompt = await page.locator('#local-code').textContent() ?? '';
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copy = page.locator('#local-invitation [data-action=copy]');
  await copy.click();
  await expect(copy).toHaveText('✓ Copied!');
  await expect(copy).toHaveClass(/copied/);
  await page.screenshot({ path: test.info().outputPath('prompt.png') });
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
  await expect(copy).toHaveText('Copy');
  await page.evaluate(() => { navigator.clipboard.writeText = (): Promise<void> => Promise.reject(new Error('denied')); });
  await copy.click();
  await expect(copy).toHaveText('Copy failed');
  await expect(copy).not.toHaveClass(/copied/);
  const args = (/agentboard-client@\S+ (pair .+)/.exec(prompt)?.[1] ?? '').split(' ');
  expect(args.slice(2)).toEqual(['--as', 'claude-code']);
  const refused = run('first', ...args.slice(0, 2));
  await refused.line(/add --as <name>/);
  const pairing = run('first', ...args);
  await pairing.line(/number \d{3} \d{3}/);
  await page.click('[data-action=allow]');
  await pairing.line(/Set up as "Claude Code".* mcp --as claude-code$/);
  const { mcpServers } = JSON.parse(/\{[\s\S]*\}/.exec(prompt)?.[0] ?? '') as { mcpServers: Record<string, { args: string[] }> };
  const agent = new Client({ name: 'test', version: '1' });
  connections.push(agent);
  await agent.connect(new StdioClientTransport({ command: process.execPath, args: [...CLI, ...mcpServers['agentboard-encrypted']?.args.slice(2) ?? []], env: environment('first'), stderr: 'ignore' }));
  expect(JSON.stringify(await agent.callTool({ name: 'whoami', arguments: {} }))).toContain('Claude Code');
  await page.locator('.local-connect > summary').first().click();
  await page.locator('.local-connect .local-connect summary').click();
  await page.locator('.local-connect .local-connect').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('later.png') });
  await page.click('dialog[open] [data-action=close]');
  // The other pages with the same head
  for (const file of ['owner-keys.html', 'restore.html', 'locked']) {
    if (file === 'locked') await page.evaluate(() => fetch('/api/local/door/lock', { method: 'POST' }));
    await page.goto(`${origin}/${file === 'locked' ? '' : file}`);
    await expect(page.getByRole('img', { name: 'Aionda' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'aionda.com' })).toBeVisible();
    await expect(page.locator('h1').filter({ visible: true }).first()).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`${file}.png`) });
  }
  const other = await browser.newContext();
  expect((await other.request.post(`${address}/api/auth/login`, { data: { key } })).status()).toBe(200);
  await other.close();
});

test('the local board is closed to everyone without its address', async ({ page, request, browser }) => {
  const address = new URL((await setUpOwner(page)).address);
  const token = address.hash.replace('#token=', '');
  const projects = `${address.origin}/api/projects`;
  expect((await request.get(projects)).status()).toBe(401);
  const headers = { 'X-Agentboard-Token': token };
  expect((await request.get(projects, { headers })).status()).toBe(200);
  // Also not in the way of anyone else who asks for the keys
  for (const route of ['', '/file']) expect((await request.get(`${address.origin}/api/local/door${route}`)).status()).toBe(401);
  expect((await request.get(projects, { headers: { ...headers, Host: 'rebound.example' } })).status()).toBe(401);
  expect((await request.post(projects, { headers: { ...headers, Origin: 'http://other.example' }, data: { name: 'x' } })).status()).toBe(401);

  // Another program on this computer, visited while the board is open, learns nothing
  const seen: string[] = [];
  const other = createHttpServer((req, res) => { seen.push(JSON.stringify([req.url, req.headers])); res.setHeader('Content-Type', 'text/html').end('<img src="/again">'); });
  await once(other.listen(0, '127.0.0.1'), 'listening');
  try {
    // The page may still be loading, and one navigation ends the other
    await expect(async () => { await page.goto(address.href); }).toPass();
    await expect(page.locator('#local-create')).toBeVisible();
    await expect.poll(() => page.url()).not.toContain(token);
    expect(await page.context().cookies()).toEqual([]);
    // A new tab or a bookmark works without the token, another browser does not
    const tab = await page.context().newPage();
    await tab.goto(address.origin);
    await expect(tab.locator('#local-create')).toBeVisible();
    await tab.close();
    const stranger = await browser.newContext();
    const theirs = await stranger.newPage();
    await theirs.goto(address.origin);
    await expect(theirs.getByText('Open the address that "agentboard-client ui" shows')).toBeVisible();
    await stranger.close();
    // The page may still be loading, and one navigation ends the other
    await expect(async () => { await page.goto(`http://127.0.0.1:${String((other.address() as AddressInfo).port)}/`); }).toPass();
    await expect.poll(() => seen.length).toBeGreaterThan(1);
    expect(seen.join()).not.toContain(token);
  } finally {
    other.close();
  }
});

test('an agent from before keeps its readable projects next to the encrypted ones', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => { localStorage.setItem('agentboard.language', 'en'); });
  const { address } = await setUpOwner(page);
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=name]', 'Secret-Project');
  await page.click('dialog[open] button[type=submit]');
  await expect(page.locator('#board')).toBeVisible();
  const encrypted = page.url().split('/projects/')[1] ?? '';

  // Worked with its API key alone so far
  const post = async (route: string, headers: Record<string, string>, body: object): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const answer = await fetch(server + route, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: answer.status, body: await answer.json() as unknown };
  };
  const { body: veteran } = await post('/api/agents', { 'X-Admin-Key': ADMIN_KEY }, { name: 'Veteran' });
  const key = { 'X-Api-Key': veteran.apiKey as string };
  const batch = (op: string, args: object): Promise<any> => post('/api/batch', key, { operations: [{ op, args }] }); // eslint-disable-line @typescript-eslint/no-explicit-any
  const readable = (await batch('create_project', { name: 'Readable' })).body.results[0].result.id as string;
  const before = (await batch('create_ticket', { project_id: readable, title: 'From before' })).body.results[0].result.id as string;

  await invite(page, 'Veteran', veteran.id as string);
  expect([401, 403]).toContain((await batch('list_projects', {})).status);
  expect([401, 403]).toContain((await post('/mcp', { ...key, Accept: 'application/json, text/event-stream' }, {})).status);
  const { credential } = JSON.parse(fs.readFileSync(path.join(directory, 'Veteran', 'identity.json'), 'utf8')) as { credential: string };
  expect([401, 403]).toContain((await post('/api/batch', { 'X-Api-Key': credential }, { operations: [{ op: 'list_projects' }] })).status);

  // The same agent, one session, both kinds
  const agent = await connect('Veteran');
  expect((await agent('whoami')).agentId).toBe(veteran.id);
  expect((await agent('list_projects')).map(({ id, encrypted: isEncrypted, writable }: Record<string, unknown>) => [id, isEncrypted, writable])).toEqual([[encrypted, true, undefined], [readable, false, false]]);
  expect(await agent('get_ticket', { project_id: readable, ticket_id: before })).toMatchObject({ title: 'From before', agentId: veteran.id });
  await expect(agent('add_comment', { project_id: readable, ticket_id: before, body: 'x' })).rejects.toThrow(/allow-plain/);

  // Only a person can allow it. The agent has no terminal for the command
  await run('Veteran', 'allow-plain', readable).line(/Only a person can decide this/);
  const allowing = run('owner', 'allow-plain', readable);
  await page.goto(await addressOf(allowing));
  await page.click('#passkey-only');
  await allowing.line(/Project "Readable"/);
  allowing.child.stdin?.write('yes\n');
  await allowing.line(/Allowed\./);

  const watcher = run('Veteran', 'watch');
  await watcher.line(/watching/);
  const results = await agent('batch', { operations: [
    { op: 'add_comment', args: { project_id: readable, ticket_id: before, body: 'Both work' } },
    { op: 'create_ticket', args: { project_id: encrypted, title: 'Secret-ticket' } },
  ] });
  expect(results).toMatchObject([{ ok: true, result: { body: 'Both work', agentId: veteran.id } }, { ok: true, result: { title: 'Secret-ticket' } }]);
  await watcher.line(/"encrypted":true.*Secret-ticket/);
  await agent('move_ticket', { project_id: readable, ticket_id: before, column: 'in_progress' });
  await watcher.line(/"encrypted":false,"action":"ticket_moved".*From before/);
  await page.goto(address);
  expect([database, `${database}-wal`].filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, 'latin1')).join('')).not.toContain('Secret-');
});

/** SHOTS=directory keeps pictures of the steps, to look at them. */
async function shoot(page: Page, name: string, fullPage = false): Promise<void> {
  const target = process.env['SHOTS'];
  if (target === undefined) return;
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [width, theme] of [[390, 'light'], [390, 'dark'], [1280, 'light'], [1280, 'dark']] as const) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate((value) => { document.documentElement.dataset['theme'] = value; }, theme);
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(target, `${name}-${String(width)}-${theme}.png`), fullPage });
  }
  await page.setViewportSize(size);
}

test('a paired agent gets further projects without a code, and loses single ones', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => { if (window === window.top) localStorage.setItem('agentboard.language', 'en'); });
  const { address } = await setUpOwner(page);
  const createProject = (name: string): Promise<string> => page.evaluate(async (given) => {
    const response = await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: given }) });
    return ((await response.json()) as { id: string }).id;
  }, name);
  const createTicket = async (title: string): Promise<void> => {
    await page.click('#local-create');
    await page.fill('dialog[open] input[name=title]', title);
    await page.click('dialog[open] button[type=submit]');
    await expect(page.locator('.ticket-card', { hasText: title })).toBeVisible();
  };
  const [first, second, third] = [await createProject('First project'), await createProject('Second project'), await createProject('Third project')];
  await page.goto(`${new URL(address).origin}/projects/${first}`);
  await expect(page.locator('#board')).toBeVisible();
  await invite(page, 'Hermes');
  const identity = (): string => fs.readFileSync(path.join(directory, 'Hermes', 'identity.json'), 'utf8');
  const before = identity();
  // One connection for the whole test: nothing happens on the computer of the agent
  const hermes = await connect('Hermes');
  const titlesIn = async (id: string): Promise<string[]> => ((await hermes('list_tickets', { project_id: id })).data as { title: string }[]).map(({ title }) => title).sort();
  await expect(hermes('list_tickets', { project_id: second })).rejects.toThrow();

  await page.goto(`${new URL(address).origin}/projects/${second}`);
  await createTicket('From before');
  await page.click('#agent-count');
  const row = page.locator('.agent-row', { hasText: 'Hermes' });
  const box = (id: string): ReturnType<Page['locator']> => row.locator(`input[value="${id}"]`);
  const save = row.locator('[type=submit]');
  await expect(row.locator('.local-membership > p')).toHaveText('Projects: First project');
  await shoot(page, 'closed');
  await row.locator('summary', { hasText: 'Choose projects' }).click();
  await expect(box(first)).toBeChecked();
  await expect(row).toContainText(second);
  await expect(save).toBeDisabled();
  await box(second).check();
  await shoot(page, 'chosen');
  await save.click();
  await expect(row.locator('[role=status]')).toHaveText('Saved.');
  await expect(row.locator('.local-membership > p')).toHaveText('Projects: First project, Second project');
  await expect(save).toBeDisabled();
  await shoot(page, 'saved');

  expect(await titlesIn(second)).toEqual(['From before']);
  await hermes('create_ticket', { project_id: second, title: 'From Hermes' });
  await expect(page.locator('.ticket-card', { hasText: 'From Hermes' })).toBeVisible();
  expect(identity()).toBe(before);

  // One of two does not work. What did stays, and saving again repeats only the other
  const questions: string[] = [];
  let answer = false;
  page.on('dialog', (dialog) => { questions.push(dialog.message()); void (answer ? dialog.accept() : dialog.dismiss()); });
  await box(second).uncheck();
  await box(third).check();
  await save.click();
  expect(questions[0]).toContain(`Remove Hermes from these projects: Second project (${second})?`);
  expect(questions[0]).toContain('What it has already read stays known to it.');
  await expect(box(second)).not.toBeChecked();
  expect(await titlesIn(second)).toEqual(['From Hermes', 'From before']);
  answer = true;
  await page.route('**/api/local/members/*/projects', async (route) => {
    const { add, remove } = route.request().postDataJSON() as { add: string[]; remove: string[] };
    await route.continue({ postData: JSON.stringify({ add: [...add, 'unknown'], remove }) });
  }, { times: 1 });
  await save.click();
  await expect(row.locator('[role=alert]')).toHaveText(/These projects were changed: "Second project".*"Third project".*not changed.*"unknown" \(unknown\): Project not found/s);
  await shoot(page, 'partly');
  await expect(row.locator('.local-membership > p')).toHaveText('Projects: First project, Third project');

  // New content of the project it was removed from stays secret, also from the running program
  await page.click('dialog[open] [data-action=close]');
  await createTicket('After the removal');
  await expect(hermes('list_tickets', { project_id: second })).rejects.toThrow();
  await expect(hermes('create_ticket', { project_id: second, title: 'x' })).rejects.toThrow();
  await expect(page.locator('.ticket-card')).toHaveCount(3);
  expect((await hermes('list_projects')).filter(({ error }: { error?: string }) => error === undefined).map(({ id }: { id: string }) => id).sort()).toEqual([first, third].sort());
  await hermes('create_ticket', { project_id: third, title: 'Goes on' });

  // Without any project it stays there, and comes back without a code
  await page.click('#agent-count');
  await row.locator('summary', { hasText: 'Choose projects' }).click();
  await row.locator('.select-all input').check();
  await row.locator('.select-all input').uncheck();
  await save.click();
  await expect(row.locator('.local-membership > p')).toHaveText('Set up, but in no project at the moment.');
  expect(questions.at(-1)).toContain('stays set up');
  await expect(hermes('list_tickets', { project_id: first })).rejects.toThrow();
  await box(second).check();
  await save.click();
  await expect(row.locator('.local-membership > p')).toHaveText('Projects: Second project');
  expect(await titlesIn(second)).toEqual(['After the removal', 'From Hermes', 'From before']);
  expect(identity()).toBe(before);

  // Whoever cannot be added can still be removed, and the reasons are translated
  await page.route('**/api/local/members', async (route) => {
    const views = await (await route.fetch()).json() as { problem: unknown; projects: { id: string; name: string; deleted: boolean; problem: unknown }[] }[];
    for (const view of views) {
      view.problem = { text: 'This agent has two different keys in your projects. One of them may be outdated or stolen, so it cannot be added to projects. Invite it again with a new code, or remove it from all projects.' };
      for (const project of view.projects) if (project.id === first) Object.assign(project, { name: 'A project with a much longer name that needs more than one line on a phone', problem: { text: 'Waits until you finish the restore of the server' } });
    }
    await route.fulfill({ json: views });
  });
  await page.click('dialog[open] [data-action=close]');
  await page.evaluate(() => { (window as unknown as { i18n: { setLanguage: (value: string) => void } }).i18n.setLanguage('de'); });
  await page.click('#agent-count');
  await row.locator('summary', { hasText: 'Projekte wählen' }).click();
  await expect(row).toContainText('zwei verschiedene Schlüssel');
  await expect(row).toContainText('Wartet, bis du die Rücksicherung des Servers abgeschlossen hast');
  await expect(box(first)).toBeDisabled();
  await expect(box(third)).toBeDisabled();
  await expect(box(second)).toBeEnabled();
  await shoot(page, 'refused');
});

test('the owner takes over a readable project in the board, with its agents and files', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { if (window === window.top) localStorage.setItem('agentboard.language', 'en'); });

  // --- A readable project with two agents, as it exists today
  const agents: Record<string, { id: string; apiKey: string }> = {};
  for (const name of ['Hermes', 'Iris']) {
    agents[name] = await (await fetch(`${server}/api/agents`, { method: 'POST', headers: { 'X-Admin-Key': ADMIN_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })).json() as { id: string; apiKey: string };
  }
  const { Hermes: { id: hermesId, apiKey } = { id: '', apiKey: '' }, Iris: { id: irisId } = { id: '' } } = agents;
  const plain = new Client({ name: 'plain', version: '1' });
  await plain.connect(new StreamableHTTPClientTransport(new URL(`${server}/mcp`), { requestInit: { headers: { 'X-Api-Key': apiKey } } }) as Parameters<Client['connect']>[0]);
  connections.push(plain);
  const old = async (tool: string, args: Record<string, unknown>): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const { content, isError } = await plain.callTool({ name: tool, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    if (isError === true) throw new Error(content[0]?.text);
    return JSON.parse(content[0]?.text ?? '');
  };
  const { id: oldId, columns: oldColumns } = await old('create_project', { name: 'Readable project' });
  await old('update_project', { project_id: oldId, columns: oldColumns.map((column: { id: string; title: string }, index: number) => ({ ...column, instruction: index === 0 ? 'Clarify it first' : '' })) });
  const base = await old('create_ticket', { project_id: oldId, title: 'Base' });
  const top = await old('create_ticket', { project_id: oldId, title: 'Top', depends_on: [base.id] });
  await old('assign_ticket', { project_id: oldId, ticket_id: base.id, assignee_id: hermesId });
  await old('assign_ticket', { project_id: oldId, ticket_id: top.id, assignee_id: irisId });
  const target = { project_id: oldId, ticket_id: base.id };
  await old('update_ticket', { ...target, priority: 'high' });
  await old('add_comment', { ...target, body: 'Old comment' });
  const draft = await old('save_html_draft', { ...target, title: 'Screen', html: '<h1>Old draft</h1>' });
  const shots: string[] = [];
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    shots.push((await old('add_draft_screenshot', { ...target, draft_id: draft.id, version: 1, width, height: 200, theme, png_base64: PNG.sync.write(new PNG({ width, height: 200 })).toString('base64') })).id);
  }
  await old('review_html_draft', { ...target, draft_id: draft.id, version: 1, status: 'passed', findings: 'Looked fine', screenshot_ids: shots, visually_inspected: true });
  await old('save_process_diagram', {
    ...target, title: 'Flow', lanes: [{ id: 'user', name: 'User' }], flows: [{ from: 'a', to: 'b' }],
    nodes: [{ id: 'a', type: 'start', label: 'Open', lane: 'user' }, { id: 'b', type: 'end', label: 'Old end', lane: 'user' }],
  });

  // --- The old board, as any person of the server sees it. The old draft is approved there
  const oldBoard = await (await browser.newContext()).newPage();
  await oldBoard.addInitScript(() => { if (window === window.top) localStorage.setItem('agentboard.language', 'en'); });
  await oldBoard.goto(`${server}/login.html`);
  await oldBoard.locator('input[type=password]').fill(ADMIN_KEY);
  await oldBoard.locator('button[type=submit]').click();
  await oldBoard.waitForURL((url) => !url.pathname.includes('login'));
  await oldBoard.goto(`${server}/projects/${oldId}/tickets/${base.id}`);
  await oldBoard.getByRole('button', { name: 'Approve this version' }).click();
  await expect(oldBoard.locator('#ticket-drafts')).toContainText('Approved by user');
  await expect(oldBoard.locator('#takeover-notice')).toBeHidden();

  // --- Both agents are invited with their id, before there is any encrypted project
  await setUpOwner(page);
  await expect(page.locator('.take-over-hint')).toContainText('1 project on the server is not encrypted.');
  await shoot(page, 'overview');
  for (const [name, { id }] of Object.entries(agents)) {
    await page.click('#agent-count');
    await page.selectOption('#local-invite select[name=agent]', id);
    await expect(page.locator('#local-existing')).toContainText(id);
    await expect(page.locator('#local-existing')).toContainText('the current key of this agent stops working on its own');
    await expect(page.locator('#local-existing')).toContainText('This name comes from the server');
    if (name === 'Hermes') await shoot(page, 'invite');
    await page.click('#local-invite button[type=submit]');
    const pairing = run(name, 'pair', /ab1\.\S+/.exec(await page.locator('#local-code').textContent() ?? '')?.[0] ?? '');
    const shown = (/number (\d{3} \d{3})/.exec(await pairing.line(/number/)) ?? [])[1];
    await expect(page.locator('#local-number')).toHaveText(shown ?? '');
    await expect(page.locator('#local-invitation')).toContainText('the current key of this agent stops working on its own');
    if (name === 'Hermes') {
      await shoot(page, 'approve');
      // Nothing has changed for the agent yet
      expect((await old('list_projects', {})).length).toBeGreaterThan(0);
    }
    await page.click('[data-action=allow]');
    await pairing.line(/Set up as/);
    await expect(page.locator('#local-members')).toContainText(id);
    await page.click('dialog[open] [data-action=close]');
  }
  expect([401, 403]).toContain((await fetch(`${server}/api/batch`, { method: 'POST', headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' }, body: '{}' })).status);

  // --- An agent cannot do it
  await run('Hermes', 'take-over', oldId).line(/ERROR The board is for the owner/);

  // --- Start, stop before the release, lock, and continue
  const box = page.locator('dialog.take-over');
  await page.locator('.take-over-hint button').click();
  await expect(box).toContainText(oldId);
  await shoot(page, 'list');
  await box.getByRole('button', { name: 'Take over', exact: true }).click();
  // "Select all" follows the choice, and the choice follows it
  const [all, members] = [box.getByLabel('Select all'), box.locator('input[name=option]')];
  await expect(box.locator('input[name=option]:checked')).toHaveCount(2);
  await expect(all).toBeChecked();
  await members.first().uncheck();
  expect(await all.evaluate((input: HTMLInputElement) => [input.checked, input.indeterminate])).toEqual([false, true]);
  await all.check();
  await all.uncheck();
  await expect(box.locator('input[name=option]:checked')).toHaveCount(0);
  await all.check();
  await expect(box.locator('input[name=option]:checked')).toHaveCount(2);
  await shoot(page, 'members');
  await box.getByRole('button', { name: 'Continue' }).click();
  await expect(box).toContainText('Readable copies stay in older backups and logs');
  await shoot(page, 'start');
  await box.getByRole('button', { name: 'Start' }).click();
  await expect(box).toContainText('Compared: everything matches', { timeout: 30_000 });
  await expect(oldBoard.locator('#takeover-notice')).toContainText('is being moved');
  await shoot(page, 'release');
  await box.getByRole('button', { name: 'No' }).click();
  await expect(box).toContainText('Not released');
  await box.getByRole('button', { name: 'Close dialog' }).click();
  await page.click('#local-lock');
  await page.click('#passkey-only');
  await expect(page.locator('#takeover-notice')).toContainText('still being taken over');
  await shoot(page, 'running');
  await page.locator('#takeover-notice button').click();
  await expect(box).toContainText('Compared: everything matches', { timeout: 30_000 });
  await box.getByRole('button', { name: 'Release' }).click();
  await expect(box).toContainText('Released. Work continues in');
  await shoot(page, 'released');
  await box.getByRole('button', { name: 'Back to the list' }).click();
  await box.getByRole('link', { name: 'Open new project' }).click();
  await expect(page.locator('#takeover-notice')).toBeHidden();
  await expect(oldBoard.locator('#takeover-notice')).toContainText('was moved to an encrypted project');
  await shoot(oldBoard, 'archive');
  await oldBoard.goto(server);
  await expect(oldBoard.locator('#takeover-notice')).toContainText('was moved to an encrypted project');

  // --- Nothing got lost, and the old approval does not count
  const projectId = page.url().split('/projects/')[1] ?? '';
  await page.locator('.ticket-card', { hasText: 'Base' }).click();
  await expect(page.locator('#modal-comments')).toContainText('Taken over, not signed by the author: Hermes');
  await expect(page.locator('#modal-comments')).toContainText('Old comment');
  await page.locator('[data-tab=history]').click();
  const change = page.locator('#modal-revisions .modal-revision', { hasText: 'high' });
  await expect(change).toContainText('Taken over, not signed by the author: Hermes');
  await expect(change.locator('.modal-revision-agent')).toHaveText('Hermes');
  await shoot(page, 'history');
  await page.locator('[data-tab=comments]').click();
  await expect(page.frameLocator('#ticket-drafts iframe').getByRole('heading')).toHaveText('Old draft');
  await expect(page.locator('#ticket-drafts')).toContainText('Not yet approved by user');
  await expect(page.locator('#ticket-drafts')).toContainText('That approval was not signed and does not count here');
  await expect(page.locator('#ticket-drafts .draft-shots img')).toHaveCount(4);
  await expect(page.locator('#ticket-process svg')).toContainText('Old end');
  await shoot(page, 'ticket');

  // --- Both agents go on through their client, with their assignments
  const [hermes, iris] = await Promise.all([connect('Hermes'), connect('Iris')]);
  const { data } = await hermes('list_tickets', { project_id: projectId });
  const [newBase, newTop] = ['Base', 'Top'].map((title) => data.find((ticket: { title: string }) => ticket.title === title));
  expect(newBase).toMatchObject({ assigneeId: hermesId });
  expect(await hermes('get_ticket', { project_id: projectId, ticket_id: newBase.id })).toMatchObject({ columnInstruction: 'Clarify it first' });
  expect(newTop).toMatchObject({ assigneeId: irisId, dependsOn: [newBase.id] });
  await iris('add_comment', { project_id: projectId, ticket_id: newBase.id, body: 'Taken over, not signed by the author: Hermes' });
  await expect(page.locator('#modal-comments .modal-comment')).toHaveCount(2);
  await expect(page.locator('#modal-comments .taken-over-note')).toHaveCount(1);
  expect((await hermes('list_html_drafts', { project_id: projectId, ticket_id: newBase.id }))[0]).toMatchObject({ review: null, approvedAt: null });

  // --- Deleting a ticket for good says what stays, and then the old project goes
  await hermes('delete_ticket', { project_id: projectId, ticket_id: newTop.id, expected_version: (await hermes('get_ticket', { project_id: projectId, ticket_id: newTop.id })).version_id });
  await page.goto(`${new URL(page.url()).origin}/projects/${projectId}`);
  await page.locator('#show-trash').click();
  await page.locator('#trash-list [data-action=purge]').click();
  await expect(page.locator('#purge-takeover')).toContainText(`agentboard-client take-over ${oldId} --delete-old`);
  await shoot(page, 'purge');
  await page.locator('[data-action=cancel-purge]').click();
  await page.goto(`${new URL(page.url()).origin}/projects/${projectId}`);
  await page.locator('#settings-toggle').first().click();
  await page.click('#take-over-open');
  // As after a restored backup, which had ended the write protection for a while
  const changeOld = (sql: string): void => { const db = new Database(database); db.prepare(sql).run(oldId); db.close(); };
  changeOld("INSERT INTO comments (id, ticket_id, agent_id, body) SELECT 'late-comment', id, (SELECT id FROM agents LIMIT 1), 'Late' FROM tickets WHERE project_id = ? LIMIT 1");
  await box.getByRole('button', { name: 'Delete old project' }).click();
  await expect(box).toContainText('New: comment by');
  await shoot(page, 'rest');
  await box.getByLabel('Stop and delete nothing').check();
  await box.getByRole('button', { name: 'Continue' }).click();
  await expect(box).toContainText('Nothing was deleted.');
  changeOld("DELETE FROM comments WHERE id = 'late-comment' AND ? <> ''");
  await box.getByRole('button', { name: 'Back to the list' }).click();
  await box.getByRole('button', { name: 'Delete old project' }).click();
  await expect(box).toContainText('Readable copies stay in older backups and logs');
  await box.getByRole('button', { name: 'Delete for good' }).click();
  await box.locator('input[type=password]').fill('wrong');
  await shoot(page, 'delete');
  await box.getByRole('button', { name: 'Delete for good' }).click();
  await expect(box.locator('.take-over-failed')).toBeVisible();
  await box.getByRole('button', { name: 'Back to the list' }).click();
  await box.getByRole('button', { name: 'Delete old project' }).click();
  await box.getByRole('button', { name: 'Delete for good' }).click();
  await box.locator('input[type=password]').fill(ADMIN_KEY);
  await box.getByRole('button', { name: 'Delete for good' }).click();
  await expect(box).toContainText(/Deleted/);
  await box.getByRole('button', { name: 'Back to the list' }).click();
  await expect(box).toContainText('All projects of the server are encrypted.');
  await box.getByRole('button', { name: 'Close dialog' }).click();

  // --- The admin key can be changed here as well. This server gets its key from the environment and says so
  await page.locator('#settings-toggle').first().click();
  await page.click('#change-admin-key');
  await expect(page.locator('#admin-key-new')).toHaveText(/^admin-[0-9a-f]{64}$/);
  await expect(page.locator('#admin-key-everywhere')).toBeHidden();
  await page.fill('#admin-key-current', ADMIN_KEY);
  await page.locator('#admin-key-form input[required][type=checkbox]').check();
  await shoot(page, 'admin-key');
  await page.click('#admin-key-form [type=submit]');
  await expect(page.locator('#admin-key-error')).toContainText('ADMIN_API_KEY');

  // The admin key was for one step only
  const kept = fs.readdirSync(path.join(directory, 'owner')).filter((name) => name.endsWith('.json')).map((name) => fs.readFileSync(path.join(directory, 'owner', name), 'utf8')).join('');
  expect(kept).not.toContain(ADMIN_KEY);
  expect(errors).toEqual([]);
});

test('the owner leads a restored server back, with what the agents still have', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { if (window === window.top && localStorage.getItem('agentboard.language') === null) localStorage.setItem('agentboard.language', 'en'); });
  const { program } = await setUpOwner(page);
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=name]', 'Secret-Project');
  await page.click('dialog[open] button[type=submit]');
  await expect(page.locator('#board')).toBeVisible();
  const projectId = page.url().split('/projects/')[1] ?? '';
  await invite(page, 'Hermes');
  await invite(page, 'Iris');
  const [hermes, iris] = await Promise.all([connect('Hermes'), connect('Iris')]);
  const before = await hermes('create_ticket', { project_id: projectId, title: 'Secret-before' });
  await expect(page.locator('.ticket-card', { hasText: 'Secret-before' })).toBeVisible();
  // Nothing to do yet, and nothing in the way
  await expect(page.locator('.local-restore')).toHaveCount(0);
  const board = new URL(page.url()).origin;
  await page.goto(`${board}/restore.html`);
  await expect(page.locator('#content')).toContainText('There is nothing to do');
  await shoot(page, 'restore-0-nothing', true);

  // --- The backup, made while the server is stopped
  const files = ['', '-wal', '-shm'].map((ending) => `${database}${ending}`);
  await end(serverProcess);
  await page.reload();
  await expect(page.locator('#error')).toContainText('The server cannot be reached');
  await shoot(page, 'restore-0-offline', true);
  for (const file of files.filter((each) => fs.existsSync(each))) fs.copyFileSync(file, `${file}.backup`);
  await startServer();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('#content')).toContainText('There is nothing to do');

  // --- Both agents go on. The computer of the owner is off, and only Iris has seen everything
  await end(program.child);
  await expect.poll(() => hermes('create_ticket', { project_id: projectId, title: 'Secret-after' }).then(() => true, () => false), { timeout: 15_000 }).toBe(true);
  await iris('create_ticket', { project_id: projectId, title: 'Secret-late', depends_on: [before.id] });
  await iris('add_comment', { project_id: projectId, ticket_id: before.id, body: 'Secret-comment' });
  for (const connection of connections.splice(0)) await connection.close();

  // --- The operator puts the backup back
  await end(serverProcess);
  for (const file of files) {
    fs.rmSync(file, { force: true });
    if (fs.existsSync(`${file}.backup`)) fs.copyFileSync(`${file}.backup`, file);
  }
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/keys.ts', 'after-restore'], { env: { ...process.env, DB_PATH: database, ADMIN_API_KEY: ADMIN_KEY } });
  expect(stdout).toContain('No access from the backup is valid any more');
  await startServer();

  // --- The board says so by itself
  const address = await addressOf(run('owner', 'init', server));
  await page.goto(address);
  await page.click('#passkey-only');
  await expect(page.locator('.local-restore')).toContainText('restored from a backup');
  await shoot(page, 'restore-0-notice');
  await page.click('#settings-toggle');
  await expect(page.locator('#local-restore')).toBeVisible();
  await page.click('#settings-close');
  await page.click('.local-restore');
  const content = page.locator('#content');
  const next = page.locator('#next');
  await expect(content).toContainText('To be set up again: 2');
  await shoot(page, 'restore-1-start', true);
  await next.click();
  await expect(page.locator('#fingerprint')).toHaveText(/^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
  await expect(next).toBeHidden();
  await page.getByRole('button', { name: 'No, it is different' }).click();
  await expect(content).toContainText('Then stop here');
  await shoot(page, 'restore-2-keys', true);
  await page.getByRole('button', { name: 'Yes, it is the same' }).click();

  // --- Iris has everything. The owner allows her to bring it back
  const card = (name: string): ReturnType<Page['locator']> => content.locator('.restore-card', { hasText: name });
  const setUpAgain = async (name: string, shot: string): Promise<void> => {
    await card(name).getByRole('button', { name: 'Set up again' }).click();
    await expect(card(name).getByRole('checkbox', { name: 'Secret-Project' })).toBeChecked();
    await shoot(page, `${shot}-projects`, true);
    await card(name).getByRole('button', { name: 'Create code' }).click();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await card(name).getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(card(name).locator('button.copied')).toHaveText('✓ Copied to the clipboard');
    const pairing = run(name, 'pair', /ab1\.\S+/.exec(await card(name).locator('.restore-prompt').textContent() ?? '')?.[0] ?? '');
    const shown = (/number (\d{3} \d{3})/.exec(await pairing.line(/number/)) ?? [])[1];
    await expect(card(name).locator('.restore-number')).toHaveText(shown ?? '');
    await shoot(page, `${shot}-number`, true);
    await card(name).getByRole('button', { name: 'Allow' }).click();
    await pairing.line(/Set up as/);
  };
  await expect(card('Iris')).toContainText('Not set up again yet');
  await shoot(page, 'restore-3-copies', true);
  await setUpAgain('Iris', 'restore-3');
  await expect(card('Iris')).toContainText('not heard from yet');
  const irisAgain = await connect('Iris');
  await irisAgain('list_projects');
  // Noticed without a click
  await expect(card('Iris')).toContainText('Has reported and handed over its copy', { timeout: 15_000 });
  await shoot(page, 'restore-3-reported', true);

  // --- Left and continued: the page knows where it was
  await page.goto(`${new URL(address).origin}/`);
  await page.click('.local-restore');
  await expect(content).toContainText('Your other computers');
  await next.click();
  await expect(content).toContainText('Not heard from yet: Hermes');
  await shoot(page, 'restore-4-decide', true);
  // Without the explicit confirmation nothing goes on
  const onward = page.getByRole('button', { name: 'Next question' });
  await onward.click();
  await expect(content.getByRole('checkbox', { name: 'Go on without them' })).not.toBeChecked();
  await expect(onward).toBeVisible();
  await content.getByRole('checkbox', { name: 'Go on without them' }).check();
  await onward.click();
  await expect(content).toContainText('Nothing is known to be missing');
  await shoot(page, 'restore-4-finish', true);
  await page.getByRole('button', { name: 'Finish this project' }).click();
  await expect(content).toContainText('Every project is finished');
  await page.locator('#accepted summary').click();
  await expect(page.locator('#accepted')).toContainText(/Number: \d+[0-9a-f]{64}/);
  await shoot(page, 'restore-4-finished', true);
  await next.click();
  await setUpAgain('Hermes', 'restore-5');
  await expect(content).toContainText('All agents are set up again');
  await shoot(page, 'restore-5-agents', true);
  await next.click();
  await expect(content).toContainText('Nothing was put aside');
  await shoot(page, 'restore-6-aside', true);
  await page.selectOption('header select', 'de');
  await expect(page.locator('h1')).toHaveText('Nach einer Rücksicherung');
  await page.selectOption('header select', 'en');
  await page.getByRole('link', { name: 'Open the board' }).click();

  // --- All three read everything, write, and get the events decrypted
  await expect(page.locator('#local-create')).toBeVisible();
  await expect(page.locator('.local-problem')).toHaveCount(0);
  await page.goto(`${new URL(address).origin}/projects/${projectId}`);
  for (const title of ['Secret-before', 'Secret-after', 'Secret-late']) await expect(page.locator('.ticket-card', { hasText: title })).toBeVisible();
  const hermesAgain = await connect('Hermes');
  for (const agent of [hermesAgain, irisAgain]) {
    const { data } = await agent('list_tickets', { project_id: projectId });
    expect(data.map(({ title }: { title: string }) => title).sort()).toEqual(['Secret-after', 'Secret-before', 'Secret-late']);
    expect((await agent('get_comments', { project_id: projectId, ticket_id: before.id })).map(({ body }: { body: string }) => body)).toEqual(['Secret-comment']);
  }
  const watchers = [run('Hermes', 'watch'), run('Iris', 'watch')];
  await Promise.all(watchers.map((watcher) => watcher.line(/watching/)));
  await hermesAgain('create_ticket', { project_id: projectId, title: 'Secret-new by Hermes' });
  await irisAgain('create_ticket', { project_id: projectId, title: 'Secret-new by Iris' });
  await page.click('#local-create');
  await page.fill('dialog[open] input[name=title]', 'Secret-new by the owner');
  await page.click('dialog[open] button[type=submit]');
  for (const title of ['Secret-new by Hermes', 'Secret-new by Iris', 'Secret-new by the owner']) {
    await expect(page.locator('.ticket-card', { hasText: title })).toBeVisible();
    for (const watcher of watchers) await watcher.line(new RegExp(title));
  }
  expect(files.filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file, 'latin1')).join('')).not.toContain('Secret-');
  expect(errors).toEqual([]);
});

// The routes have their own tests with real histories. Here every kind of loss comes at once
test('nothing is given up after a restore without an explicit answer', async ({ page }) => {
  await page.addInitScript(() => { if (localStorage.getItem('agentboard.language') === null) localStorage.setItem('agentboard.language', 'en'); });
  await setUpOwner(page);
  const hash = (letter: string): string => letter.repeat(64);
  const time = '2026-03-01T10:00:00.000Z';
  const change = (seq: number, kind: string, ticketId: string, texts: object, values: object = {}): object => ({ seq, time, author: 'Hermes', kind, objectId: ticketId, ticketId, texts, values });
  const history = (letter: string, more: object): object => ({ hash: hash(letter), seq: 9, closing: 0, current: false, recommended: false, common: { seq: 4, hash: hash('0') }, from: time, until: time, changes: [], orders: [], disputed: [], takeover: 'running', ...more });
  const deletion = { hash: hash('e'), time, project: false, tickets: [{ id: 't4', title: 'Old price list' }], closing: null };
  const agent = (id: string, name: string, more: object): object => ({ id, name, suspended: false, paired: true, projects: ['p1'], claims: ['p1'], checks: [], blocked: null, ...more });
  const project = {
    id: 'p1', name: 'Customer portal', open: true, deleted: false, purged: false, problem: 'This project still belongs to earlier owner keys. Change it first under "Owner keys and computers"', head: { seq: 9, hash: hash('a') }, until: time, closing: 0, takeover: 'running',
    histories: [
      history('a', { current: true, orders: [hash('e')], disputed: [deletion], takeover: 'released', changes: [change(5, 'ticket.create', 't1', { title: 'Pay by invoice', description: 'Customers ask for it' }), change(6, 'comment.create', 't1', { body: 'Agreed with the bank' })] }),
      history('b', { recommended: true, changes: [change(5, 'ticket.update', 't2', {}, { column: 'done', assignee: 'g1' })] }),
    ],
    disputed: false, withheld: false, stuck: null, formerOwner: true, back: { seq: 4, hash: hash('0'), until: time, takeover: 'running' }, missingEpochs: [2], heldEpochs: [], doubtfulEpochs: [], missingPeriods: [{ epoch: 2, from: time, until: time }], steps: [],
    onlyHere: { digest: hash('9'), isOldThere: false, tickets: [{ id: 't1', title: 'Pay by invoice', parts: ['the whole ticket'] }, { id: 't2', title: 'Login fails', parts: ['comments', 'drafts'] }] },
    gaps: [{ missingUntil: 11, known: [{ seq: 12, kinds: ['ticket.create'] }] }],
    missing: [
      { seq: 3, time, kind: 'ticket.update', ticketId: 't2', title: 'Login fails' },
      { seq: 4, time, kind: null, ticketId: null, title: '' },
    ],
    orders: [
      { hash: hash('c'), seq: 7, project: false, certain: true, tickets: [{ id: 't3', title: 'Private data', changedLater: true }] },
      { hash: hash('e'), seq: 9, project: false, certain: false, tickets: [{ id: 't4', title: 'Old price list', changedLater: false }] },
      { hash: hash('d'), seq: 8, project: false, certain: false, tickets: [{ id: 't1', title: 'Pay by invoice', changedLater: false }] },
    ],
    computers: [{ key: 'k1', id: 'k1', name: 'Laptop', fingerprint: 'AAAA 1111', own: true }, { key: 'k2', id: 'k2', name: 'Office', fingerprint: 'BBBB 2222', own: false }],
    agents: [{ id: 'g1', name: 'Hermes', ready: true }, { id: 'g2', name: 'Iris', ready: false }, { id: 'g3', name: 'Late agent', ready: false }],
    columns: [{ id: 'backlog', title: 'Backlog' }, { id: 'done', title: 'Done' }], tickets: { t1: 'Pay by invoice', t2: 'Login fails' },
  };
  const stuck = {
    ...project, id: 'p2', name: 'p2', head: null, formerOwner: false, back: null, until: null, takeover: null, histories: [], gaps: [], missing: [], missingEpochs: [], heldEpochs: [], doubtfulEpochs: [], missingPeriods: [], orders: [], computers: [], agents: [], onlyHere: null,
    problem: 'The history of this project is damaged or incomplete in every copy so far. Nobody can check who was allowed to write, so the project stays locked. Set up more agents or computers that have a copy',
    stuck: { source: 'old1', sourceExists: false, givenUp: false },
  };
  const view = {
    set: 'restored', withoutCopy: false, server: 'http://board', fingerprint: 'AB12 CD34', refused: [], closed: [{ id: 'n1', name: 'Shop, first try' }, { id: 'n2', name: 'Shop' }], accepted: [], projects: [project, stuck],
    targets: [{ source: 'old2', name: 'Old shop', candidates: ['n1', 'n2'] }],
    agents: [agent('g1', 'Hermes', { claims: ['p1', 'p2'] }), agent('g2', 'Iris', { suspended: true, paired: false, claims: [], blocked: 'CCCC 3333' }), agent('g3', 'Late agent', { suspended: true, paired: false, claims: [] })],
  };
  const unchecked = { id: 'p2', digest: hash('d'), name: 'Newsletter', tickets: [
    { id: 't8', title: 'Send in March', description: 'To all customers', blockedReason: '', priority: null, workType: null, group: null, author: 'unknown (0123456789abcdef)', time, deleted: false, dependsOn: [], drafts: [{ id: 'd8', title: 'Layout', screenshots: 1 }], diagrams: [], missing: ['screenshot s8 of the HTML draft "Layout"'], comments: [{ id: 'c8', author: 'Hermes', time, body: 'Text is ready' }] },
    { id: 't9', title: 'Pay to a new account', description: '', blockedReason: '', priority: null, workType: null, group: null, author: 'Iris', time, deleted: true, dependsOn: [], drafts: [], diagrams: [], missing: [], comments: [] },
  ] };
  const sent: { route: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  let disputed: string[] = [];
  let keyless: string[] = [];
  await page.route('**/api/local/owner/restore**', async (route) => {
    const request = route.request();
    const wanted = request.url().split('/restore')[1] ?? '';
    if (request.method() === 'GET') { await route.fulfill({ json: wanted === '/status' ? { open: 2, agents: 2, targets: 1, unknown: 0, disputed, keyless, state: 'same' } : wanted.endsWith('/unchecked') ? unchecked : view }); return; }
    sent.push({ route: wanted, body: request.postDataJSON() });
    if (wanted.endsWith('/rescue')) await route.fulfill({ json: { id: 'n9' } });
    else if (wanted === '/finish') await route.fulfill({ json: { open: true } });
    else await route.fulfill({ status: 409, json: { error: 'The project was changed since you looked at it. Look at it again' } });
  });
  const board = new URL(page.url()).origin;
  await page.goto(`${board}/restore.html#3`);
  const content = page.locator('#content');
  await expect(content).toContainText('Late agent');
  await shoot(page, 'restore-7-agents', true);
  await page.goto(`${board}/restore.html#2`);
  await page.reload();
  await page.getByRole('button', { name: 'Yes, it is the same' }).click();
  await page.locator('#steps button', { hasText: 'Decide' }).click();

  // Neither history is chosen, the suggestion is only a hint. Only this one question is there
  await expect(content).toContainText('There are different histories');
  await expect(content).toContainText('Agreed with the bank');
  await expect(content).not.toContainText('Content that nobody has any more');
  await expect(content.locator('input:checked')).toHaveCount(0);
  await shoot(page, 'restore-7-histories', true);
  const first = page.getByRole('button', { name: 'Go on with history A' });
  await first.press('Enter');
  await expect(first).toBeVisible();
  await page.getByRole('button', { name: 'Go on from the state before' }).press('Enter');
  expect(sent).toEqual([]);
  await content.getByRole('checkbox', { name: 'I deleted this for good: Old price list' }).press('Space');
  await first.press('Enter');

  // One question after the other, each with its own confirmation. Only the keyboard is used
  const questions: { title: string; confirm?: string; shot: string }[] = [
    { title: 'These changes will no longer count', confirm: 'I have read the list. These changes no longer count.', shot: 'dropped' },
    { title: 'This would be hidden', confirm: 'I have saved this or give it up for good.', shot: 'only-here' },
    { title: 'Is this your project?', confirm: 'This is my project. It gets my current keys.', shot: 'owner' },
    { title: 'Changes that nobody can put together', confirm: 'I give up these changes.', shot: 'gaps' },
    { title: 'Content that nobody has any more', confirm: 'I give up this content. It will be shown as lost.', shot: 'lost' },
    { title: 'Was this deleted for good by you?', shot: 'orders' },
    { title: 'Which computers are yours?', shot: 'computers' },
    { title: 'Some agents have not reported yet', confirm: 'Go on without them', shot: 'silent' },
  ];
  const onward = page.getByRole('button', { name: 'Next question' });
  const question = page.locator('#question');
  for (const { title, confirm, shot } of questions) {
    await expect(question).toHaveText(title);
    await expect(content.locator('input:checked')).toHaveCount(0);
    if (shot === 'lost') await expect(content).toContainText(/Login fails: Ticket changed .*A change nobody can tell anything about/);
    await shoot(page, `restore-7-${shot}`, true);
    if (confirm !== undefined) {
      await onward.press('Enter');
      await expect(question).toHaveText(title);
      await content.getByRole('checkbox', { name: confirm }).press('Space');
    }
    await onward.press('Enter');
  }
  const finish = page.getByRole('button', { name: 'Finish this project' });
  await expect(content).toContainText('Stays deleted, you had deleted it for good: Private data');
  await expect(content).toContainText('This project was taken over from a readable one. The original tickets there are not deleted by this.');
  await shoot(page, 'restore-7-finish', true);
  await page.selectOption('header select', 'de');
  await expect(content).toContainText('Bleibt gelöscht');
  await expect(content).toContainText('Die ursprünglichen Tickets dort werden dadurch nicht gelöscht.');
  await shoot(page, 'restore-7-finish-de', true);
  await page.selectOption('header select', 'en');
  expect(sent).toEqual([]);
  await finish.press('Enter');
  await expect(page.locator('#error')).toContainText('Look at it again');
  expect(sent).toEqual([{ route: '/projects/p1/close', body: {
    head: project.head, computers: [], orders: [hash('c'), hash('e')], accept_lost: true, accept_gaps: true, accept_only_here: hash('9'), confirm_owner: true,
  } }]);
  // Nothing that was entered is gone after the refusal
  for (let step = 0; step < 4; step++) await page.getByRole('button', { name: 'Previous question' }).press('Enter');
  await expect(content.getByRole('checkbox', { name: 'I give up this content.' })).toBeChecked();

  // A project nobody can check: what can be read, and giving it up
  await page.locator('.restore-waiting button', { hasText: 'p2' }).press('Enter');
  await page.getByRole('button', { name: 'See what can still be read of it' }).press('Enter');
  await expect(content).toContainText('Only you have access to the new project');
  await expect(content.locator('input:checked')).toHaveCount(0);
  await content.locator('.restore-rescue summary', { hasText: 'Show the content' }).press('Enter');
  await expect(content).toContainText('Text is ready');
  await shoot(page, 'restore-7-rescue', true);
  await page.getByRole('button', { name: 'Create the new project' }).press('Enter');
  await expect(page.locator('#error')).toContainText('Choose at least one ticket');
  await content.getByRole('checkbox', { name: 'Send in March' }).press('Space');
  await page.getByRole('button', { name: 'Create the new project' }).press('Enter');
  expect(sent).toHaveLength(1);
  await expect(content).toContainText('This will be missing in the new project:');
  await shoot(page, 'restore-7-rescue-missing', true);
  await content.getByRole('checkbox', { name: 'What is missing in these tickets stays behind.' }).press('Space');
  await page.getByRole('button', { name: 'Create the new project' }).press('Enter');
  await expect(content).toContainText('The new project is there.');
  expect(sent[1]).toEqual({ route: '/projects/p2/rescue', body: { digest: hash('d'), name: 'Newsletter, brought back', tickets: ['t8'], accept_missing: true } });
  await content.locator('summary', { hasText: 'Nobody is left' }).press('Enter');
  await expect(content).toContainText('the server does not have that one any more either');
  await shoot(page, 'restore-7-stuck', true);
  await page.getByRole('button', { name: 'Give up for good' }).press('Enter');
  expect(sent).toHaveLength(3);
  await content.getByRole('checkbox', { name: 'I give up this project.' }).press('Space');
  await page.getByRole('button', { name: 'Give up for good' }).press('Enter');
  await expect.poll(() => sent[3]).toEqual({ route: '/projects/p2/give-up', body: { source: 'old1' } });

  // One of two that follow the same old project
  await page.locator('.restore-waiting button', { hasText: 'Old shop' }).press('Enter');
  await expect(content).toContainText('each stays a project of its own');
  await expect(content.locator('input[type=radio]:checked')).toHaveCount(0);
  await shoot(page, 'restore-7-target', true);
  await page.getByRole('button', { name: 'Choose this project' }).press('Enter');
  expect(sent).toHaveLength(4);
  await content.getByRole('radio', { name: 'Shop ID: n2' }).press('Space');
  await page.getByRole('button', { name: 'Choose this project' }).press('Enter');
  await expect.poll(() => sent[4]).toEqual({ route: '/sources/old2/target', body: { project_id: 'n2' } });

  // Only one history, and the owner does not remember the deletion in it
  view.projects = [{ ...project, histories: [{ ...project.histories[0], changes: [] }], gaps: [], missing: [], missingEpochs: [], onlyHere: null, back: { seq: 4, hash: hash('0'), until: time, takeover: 'released' } }] as unknown as typeof view.projects;
  view.targets = [];
  await page.reload();
  await expect(question).toHaveText('Was this deleted for good by you?');
  await expect(content.locator('input:checked')).toHaveCount(0);
  await shoot(page, 'restore-7-refuse', true);
  const before = page.getByRole('button', { name: 'Go on from the state before' });
  await before.press('Enter');
  expect(sent).toHaveLength(5);
  await content.getByRole('checkbox', { name: /^All changes after/ }).press('Space');
  await before.press('Enter');
  await expect.poll(() => sent[5]).toEqual({ route: '/projects/p1/choice', body: { hash: hash('0'), orders: [], set: 'restored', head: hash('a') } });

  // Several deletions in a row: those before the first one that is not remembered can stay
  const single = view.projects;
  view.projects = single.map((each) => ({
    ...each, histories: [{ ...project.histories[0], orders: [hash('e'), hash('d')], disputed: [deletion, { hash: hash('d'), time, project: false, tickets: [], closing: { until: time } }] }],
    steps: [{ order: hash('e'), seq: 4, hash: hash('0'), until: time, takeover: 'released' }, { order: hash('d'), seq: 7, hash: hash('7'), until: time, takeover: 'released' }, { order: null, seq: 9, hash: hash('a'), until: time, takeover: 'released' }],
  })) as unknown as typeof view.projects;
  await page.reload();
  await page.locator('#steps button', { hasText: 'Decide' }).click();
  await expect(content).toContainText('I did not decide all of this');
  const steps = content.locator('form', { hasText: 'I did not decide all of this' });
  await steps.getByRole('checkbox', { name: 'I deleted this for good: Old price list' }).press('Space');
  await shoot(page, 'restore-7-steps', true);
  await steps.getByRole('checkbox', { name: 'All later changes no longer count.' }).press('Space');
  await steps.getByRole('button', { name: 'Go on from the state before' }).press('Enter');
  await expect.poll(() => sent[6]).toEqual({ route: '/projects/p1/choice', body: { hash: hash('7'), orders: [hash('e')], set: 'restored', head: hash('a') } });
  sent.pop();
  view.projects = single;

  // The same without any restore: nobody is signed out, and nothing is said about a backup
  await page.evaluate(() => { localStorage.clear(); });
  view.projects = view.projects.map((each) => ({ ...each, open: false, disputed: true }));
  view.agents = [];
  disputed = ['p1'];
  await page.route('**/api/local/owner', (route) => route.fulfill({ json: { fingerprint: view.fingerprint, formerFingerprints: [], computers: [], projects: [{ id: 'p1', name: 'Customer portal', open: true, problem: null, head: project.head, members: [], deleted: false, purged: false, heldBack: [], hidden: false, disputed: view.projects[0]?.histories.flatMap((each) => (each as { disputed: object[] }).disputed) }] } }));
  await page.goto(`${board}/restore.html#1`);
  await page.reload();
  await expect(page.locator('#title')).toHaveText('Check deletions');
  await expect(content).toContainText('No backup of the server was restored');
  await shoot(page, 'restore-9-start', true);
  await page.locator('#steps button', { hasText: 'Owner keys' }).press('Enter');
  await page.getByRole('button', { name: 'Yes, it is the same' }).click();
  await page.locator('#steps button', { hasText: 'Decide' }).press('Enter');
  await shoot(page, 'restore-9-deletions', true);
  const keys = page.getByRole('button', { name: 'Continue to the owner keys' });
  await expect(content).toContainText('I deleted this for good: Old price list');
  await keys.press('Enter');
  await expect(page).toHaveURL(/owner-keys/);
  await expect(page.locator('#projects')).toContainText('deleted for good with earlier keys');
  await expect(page.locator('#projects input:checked')).toHaveCount(0);
  await shoot(page, 'restore-9-owner-keys', true);
  expect(sent).toHaveLength(6);

  // A restore that was finished with the earlier keys is asked for by itself, next to the deletion
  view.projects = view.projects.map((each) => ({ ...each, histories: each.histories.map((one) => ({ ...one, orders: [hash('f'), hash('e')], disputed: [{ hash: hash('f'), time, project: false, tickets: [], closing: { until: time } }, deletion] })) })) as unknown as typeof view.projects;
  await page.goto(`${board}/restore.html#1`);
  await expect(page.locator('#title')).toHaveText('Check earlier decisions');
  await expect(content).toContainText('A restore was finished, signed with earlier owner keys');
  await shoot(page, 'restore-10-start', true);
  await page.locator('#steps button', { hasText: 'Decide' }).press('Enter');
  await expect(question).toHaveText('Did you decide this?');
  await shoot(page, 'restore-10-decisions', true);
  await keys.press('Enter');
  const changed: unknown[] = [];
  await page.route('**/api/local/owner/projects/p1', async (route) => { changed.push(route.request().postDataJSON()); await route.fulfill({ json: {} }); });
  const decisions = page.locator('#projects input.decision');
  await expect(decisions).toHaveCount(2);
  await expect(page.locator('#projects input:checked')).toHaveCount(0);
  await shoot(page, 'restore-10-owner-keys', true);
  const submit = page.getByRole('button', { name: 'Change this project' });
  await page.getByRole('checkbox', { name: /^I finished a restore/ }).press('Space');
  await submit.press('Enter');
  await expect(decisions.last()).toBeFocused();
  expect(changed).toEqual([]);
  await decisions.last().press('Space');
  await submit.press('Enter');
  await expect.poll(() => changed).toEqual([{ confirmed: [], head: project.head, orders: [hash('f'), hash('e')] }]);

  // Only a project key is gone, without a restore: the owner keys cannot be changed there before that is decided
  const keyOnly = { ...project, open: false, disputed: false, histories: [{ ...project.histories[0], orders: [], disputed: [], changes: [] }], gaps: [], missing: [], orders: [], onlyHere: null, back: null };
  view.projects = [keyOnly] as unknown as typeof view.projects;
  [disputed, keyless] = [[], ['p1']];
  await page.evaluate(() => { localStorage.clear(); });
  await page.goto(`${board}/restore.html#1`);
  await page.reload();
  await expect(page.locator('#title')).toHaveText('Missing project key');
  await expect(content).toContainText('A project key is gone on the server and on this computer');
  await expect(content).not.toContainText('Something was deleted for good');
  await expect(content).not.toContainText('what was deleted');
  await shoot(page, 'restore-11-key', true);
  // This computer still has the key, so nothing has to be given up
  view.projects = [{ ...keyOnly, formerOwner: false, problem: null, computers: [], missingEpochs: [], heldEpochs: [2] }] as unknown as typeof view.projects;
  await page.reload();
  await expect(content).toContainText('this computer still has it');
  await expect(content).not.toContainText('accept the loss');
  await shoot(page, 'restore-11-held', true);
  await page.locator('#steps button', { hasText: 'Decide' }).press('Enter');
  await expect(content).toContainText('this computer still has it');
  await expect(content).not.toContainText('I give up');
  await shoot(page, 'restore-11-held-finish', true);
  // Perhaps the server hides the right one: that is asked, never signed without a word
  view.projects = [{ ...keyOnly, open: true, formerOwner: false, problem: null, computers: [], missingEpochs: [], doubtfulEpochs: [2] }] as unknown as typeof view.projects;
  await page.reload();
  await page.locator('#steps button', { hasText: 'Decide' }).press('Enter');
  await expect(content).toContainText('Perhaps the wrong key');
  await expect(content.getByRole('checkbox', { name: 'I give up this content.' })).not.toBeChecked();
  await shoot(page, 'restore-11-doubtful', true);
  view.projects = [keyOnly] as unknown as typeof view.projects;
  await page.goto(`${board}/restore.html#1`);
  await page.reload();
  await page.locator('#steps button', { hasText: 'Decide' }).press('Enter');
  await expect(question).toHaveText('Is this your project?');
  view.projects = [{ ...keyOnly, disputed: true, histories: [project.histories[0]] }] as unknown as typeof view.projects;
  await page.reload();
  await expect(question).toHaveText('Was this deleted for good by you?');
  await expect(keys).toHaveCount(0);

  // The server keeps something back that this computer has: nothing can be finished
  const problem = 'The server does not show everything this computer has, although it was handed over. Do not finish anything: it would be lost, or what you have deleted would be back. Look again later, and check the server if this stays';
  view.projects = [{ ...project, withheld: true, problem }] as unknown as typeof view.projects;
  view.withoutCopy = true;
  await page.evaluate(() => { localStorage.clear(); });
  await page.goto(`${board}/restore.html#4`);
  await page.reload();
  await expect(content).toContainText(problem);
  await expect(content).toContainText('These changes are not in the history the server goes on with');
  await expect(content).toContainText('This computer has no copy of its own');
  await expect(content.getByRole('button', { name: /Finish|Go on with|Next question/ })).toHaveCount(0);
  await shoot(page, 'restore-10-withheld', true);
  await page.locator('#steps button', { hasText: 'Bring back' }).press('Enter');
  await expect(content).toContainText(problem);
  await expect(content).not.toContainText('It has handed over everything it has');
  expect(sent).toHaveLength(6);
});

test('what only a rejected takeover has is named before it is deleted for good', async ({ page }) => {
  await page.addInitScript(() => { if (localStorage.getItem('agentboard.language') === null) localStorage.setItem('agentboard.language', 'en'); });
  await setUpOwner(page);
  const sent: unknown[] = [];
  let isGone = false;
  await page.route('**/api/trash**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') { await route.fulfill({ json: isGone ? [] : [{ id: 'new-project-1', name: 'Shop', deletedAt: '2026-03-01T10:00:00.000Z', deletedBy: null, deletionId: '7:abc', ticketCount: 2, takenFrom: { status: 'rejected', projectId: 'old-project-1' } }] }); return; }
    sent.push(request.postDataJSON());
    isGone = sent.length > 1;
    if (isGone) { await route.fulfill({ status: 204 }); return; }
    await route.fulfill({ status: 400, json: { error: 'Only here', only_here: 'digest', messages: [
      { text: 'This project has something the old one does not have. You can bring it into a new project first, on the page about the restored backup:' },
      { text: '{id} "{title}": {parts}', values: { id: '6d8a1d46-2218-497e-98e4-8348a4e09749', title: 'Pay by invoice', parts: ['comments', 'drafts'] } },
      { text: 'A backup was restored. Unknown work can still be on computers that were switched off. After the deletion they remove their copies as well.' },
    ] } });
  });
  await page.goto(`${new URL(page.url()).origin}/`);
  await page.click('#show-trash');
  await page.click('#trash-list [data-action=purge]');
  const submit = page.locator('#purge-form [type=submit]');
  await submit.click();
  await expect(page.locator('#purge-error')).toContainText('"Pay by invoice": Comments, drafts', { ignoreCase: true });
  const accept = page.locator('#purge-only-here input');
  await expect(accept).not.toBeChecked();
  await expect(page.locator('#purge-only-here a')).toHaveAttribute('href', '/restore.html?rescue=new-project-1');
  await shoot(page, 'purge-only-here');
  await submit.click();
  expect(sent).toHaveLength(1);
  await accept.press('Space');
  await submit.click();
  await expect(page.locator('#purge-dialog')).toBeHidden();
  expect(sent).toEqual([{ deletion_id: '7:abc' }, { deletion_id: '7:abc', accept_only_here: 'digest' }]);

  // The link leads there also when no restore is waiting
  await page.route('**/restore/projects/new-project-1/unchecked', (route) => route.fulfill({ json: { id: 'new-project-1', name: 'Shop', tickets: [{ id: 't1', title: 'Pay by invoice', description: 'Text', author: 'Hermes', time: '2026-03-01T10:00:00.000Z', deleted: false, dependsOn: [], drafts: [], diagrams: [], missing: [], comments: [] }] } }));
  await page.goto(`${new URL(page.url()).origin}/restore.html?rescue=new-project-1`);
  await page.getByRole('button', { name: 'See what can still be read of it' }).click();
  await expect(page.locator('#content').getByRole('checkbox', { name: 'Pay by invoice' })).toBeVisible();
  await shoot(page, 'rescue-from-trash', true);
});

test('two owner keys that were made after the same backup become one', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  const english = (each: Page): Promise<unknown> => { each.on('pageerror', (error) => errors.push(error.message)); return each.addInitScript(() => { if (localStorage.getItem('agentboard.language') === null) localStorage.setItem('agentboard.language', 'en'); }); };
  const codeFrom = async (program: ReturnType<typeof run>): Promise<string> => (/\d{3} \d{3}/.exec(await program.line(/Code for/)) ?? [])[0] ?? '';
  const choose = async (at: Page, password: string): Promise<string> => {
    await at.fill('#new-password', password);
    await at.fill('#repeat-password', password);
    await at.click('#create-passkey');
    await expect(at.locator('#new-passkeys li')).toHaveCount(1);
    const words = (await at.locator('#words li').allTextContents()).join(' ');
    await at.click('#saved');
    await at.fill('#new-phrase', words);
    await at.fill('#admin-key', ADMIN_KEY);
    await at.click('#setup-form [type=submit]');
    await expect(at.locator('#done')).toBeVisible();
    return words;
  };
  const newKeys = async (at: Page, program: ReturnType<typeof run>, password: string): Promise<string> => {
    await at.goto(`${new URL(at.url()).origin}/new-keys`);
    await at.fill('#code', await codeFrom(program));
    await at.click('#change-form [type=submit]');
    return choose(at, password);
  };
  const create = async (at: Page, name: string): Promise<void> => {
    await at.goto(`${new URL(at.url()).origin}/`);
    await at.click('#local-create');
    await at.fill('dialog[open] input[name=name]', name);
    await at.click('dialog[open] button[type=submit]');
    await expect(at.locator('#board')).toBeVisible();
  };
  const restore = async (): Promise<void> => {
    await end(serverProcess);
    for (const ending of ['', '-wal', '-shm']) {
      fs.rmSync(`${database}${ending}`, { force: true });
      if (fs.existsSync(`${database}${ending}.backup`)) fs.copyFileSync(`${database}${ending}.backup`, `${database}${ending}`);
    }
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/keys.ts', 'after-restore'], { env: { ...process.env, DB_PATH: database, ADMIN_API_KEY: ADMIN_KEY } });
    await startServer();
  };

  await english(page);
  const { phrase, program } = await setUpOwner(page);
  await end(serverProcess);
  for (const ending of ['', '-wal', '-shm']) if (fs.existsSync(`${database}${ending}`)) fs.copyFileSync(`${database}${ending}`, `${database}${ending}.backup`);
  await startServer();
  await page.reload();
  await newKeys(page, program, `${PASSWORD} first`);
  await create(page, 'Secret-First');
  await page.goto(`${new URL(page.url()).origin}/restore.html`);
  await expect(page.locator('#content')).toBeVisible();
  await end(program.child);

  // After the restore, the other computer makes new keys as well
  await restore();
  const context = await browser.newContext();
  const other = await context.newPage();
  await english(other);
  await addAuthenticator(other);
  const second = run('second', 'init', server);
  await other.goto(await addressOf(second));
  await other.locator('#other-ways').evaluate((details) => { (details as HTMLDetailsElement).open = true; });
  await other.fill('#password', PASSWORD);
  await other.fill('#phrase', phrase);
  await other.click('#unlock-form [type=submit]');
  await other.click('#same');
  await expect(other.locator('#local-create')).toBeVisible();
  const otherPhrase = await newKeys(other, second, `${PASSWORD} second`);
  await create(other, 'Secret-Second');
  await context.close();

  // The first computer says so, and leads there
  const again = run('owner', 'init', server);
  const address = await addressOf(again);
  await page.goto(address);
  await expect(page.locator('#warning')).toContainText('new owner keys were made in two places');
  await page.click('#passkey-only');
  await expect(page.locator('#local-create')).toBeVisible();
  await page.goto(`${new URL(address).origin}/restore.html#2`);
  await expect(page.locator('#content')).toContainText('There are two owner keys');
  await shoot(page, 'restore-8-two-keys', true);
  await page.goto(`${new URL(address).origin}/owner-keys.html`);
  await expect(page.locator('#two-owners')).toBeVisible();
  await shoot(page, 'restore-8-owner-keys', true);
  await page.locator('#two-owners a').click();
  await page.fill('#code', await codeFrom(again));
  await page.fill('#other-password', `${PASSWORD} second`);
  await page.fill('#other-phrase', otherPhrase);
  await expect(page.locator('#join-fields input:checked')).toHaveCount(0);
  await expect(page.locator('#own-fingerprint')).toHaveText(/^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
  await shoot(page, 'restore-8-join', true);
  await page.selectOption('header select', 'de');
  await shoot(page, 'restore-8-join-de', true);
  await page.selectOption('header select', 'en');
  await page.getByRole('radio', { name: 'The keys of this computer' }).check();
  await page.click('#change-form [type=submit]');
  await expect(page.locator('#setup-title')).toHaveText('Join both owner keys');
  await shoot(page, 'restore-8-join-factors', true);
  await choose(page, `${PASSWORD} both`);
  await page.click('#continue');
  // Now the server takes the project of this computer, and the owner finishes it
  const content = page.locator('#content');
  await page.locator('#steps button', { hasText: 'Owner keys' }).click();
  await expect(content).not.toContainText('There are two owner keys');
  await page.getByRole('button', { name: 'Yes, it is the same' }).click();
  await page.locator('#steps button', { hasText: 'Decide' }).click();
  await content.getByRole('button', { name: 'Finish this project' }).click();
  await expect(content).toContainText('Every project is finished');
  await page.goto(`${new URL(address).origin}/owner-keys.html`);
  await expect(page.locator('#computers li').first()).toBeVisible();
  await expect(page.locator('#two-owners')).toBeHidden();
  await page.goto(`${new URL(address).origin}/`);
  for (const name of ['Secret-First', 'Secret-Second']) await expect(page.getByText(name).first()).toBeVisible();
  expect(errors).toEqual([]);
});
