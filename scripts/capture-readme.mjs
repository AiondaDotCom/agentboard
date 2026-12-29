// Capture the real UI against a disposable demo database, never the user's board.
// Run via `npm run screenshots` (builds the server first).
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { AgentboardDB } from '../dist/db/database.js';
import { BoardService } from '../dist/services/board.service.js';
import { FALLBACK_COLUMNS } from '../dist/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runKeysCommand } from '../dist/keys.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'agentboard-readme-'));
let child;
let setupServer;
const agents = [];
let client;
let browser;
try {
  const dbPath = path.join(temp, 'demo.db');
  const db = new AgentboardDB(dbPath);
  const service = new BoardService(db);
  let adminKey;
  try {
    adminKey = service.resetKey('admin');
    service.reportRuntime({ host: 'demo-workstation', workingCodex: 2, workingClaude: 1, workingOpenCode: 0, workingCursor: 0, idleCodex: 0, idleClaude: 0, idleOpenCode: 0, idleCursor: 0 });
    db.setSetting('runtime_work_started_at', new Date(Date.now() - (3 * 60 + 12) * 60_000).toISOString());
  } finally { db.close(); }

  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const baseURL = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['dist/server.js'], {
    cwd: root, env: { ...process.env, PORT: String(port), DB_PATH: dbPath }, stdio: 'ignore',
  });
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (child.exitCode !== null) throw new Error('Screenshot server exited before startup');
    try { if ((await fetch(`${baseURL}/login.html`)).ok) { ready = true; break; } } catch { /* starting */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error('Screenshot server did not start');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, colorScheme: 'dark' });
  await page.addInitScript(() => localStorage.setItem('agentboard.language', 'en'));
  const login = await page.request.post(`${baseURL}/api/auth/login`, { data: { key: adminKey } });
  if (!login.ok()) throw new Error('Screenshot login failed');
  await mkdir(path.join(root, 'docs'), { recursive: true });
  async function capture(name, options = {}, from = page) {
    await from.evaluate(() => document.fonts.ready);
    await from.screenshot({ path: path.join(root, 'docs', name), animations: 'disabled', ...options });
    console.log(`docs/${name}`);
  }
  // HTML draft and process diagram, created through the REST API.
  async function api(method, url, data, headers) {
    const response = await fetch(`${baseURL}${url}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
    });
    if (!response.ok) throw new Error(`${method} ${url} failed: ${response.status} ${await response.text()}`);
    return response.json();
  }
  const designer = await api('POST', '/api/agents', { name: 'design-agent' }, { 'X-Admin-Key': adminKey });
  const asDesigner = { 'X-Api-Key': designer.apiKey };
  const mailApp = await api('POST', '/api/projects', { name: 'Demo Mail App', description: 'Sample project for the README screenshots.' }, { 'X-Admin-Key': adminKey });
  const folderTicket = await api('POST', `/api/projects/${mailApp.id}/tickets`, {
    title: 'Create folder with AI-assisted description', column: 'in_progress', priority: 'high',
    description: '## Goal\n\nUsers create a folder and can let an AI service turn a rough note into a clear description.\n\n- The name must be unique in the account\n- The AI suggestion is optional and editable\n- If the AI service fails, the user keeps their own text',
  }, asDesigner);
  const ticketApi = `/api/projects/${mailApp.id}/tickets/${folderTicket.id}`;
  const folderScreen = (aiPanel) => `<style>
  .screen { padding: 20px 18px 28px; font: 15px/1.45 system-ui, sans-serif; color: light-dark(#1c1c1e, #f5f5f7); }
  .bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 22px; }
  .bar span { color: #0a7cff; } .bar b { font-size: 17px; }
  label { display: block; font-size: 13px; font-weight: 600; color: light-dark(#5b5b60, #a1a1a6); margin: 16px 0 6px; }
  .field { border: 1px solid light-dark(#d1d1d6, #3a3a3c); border-radius: 10px; padding: 11px 12px; background: light-dark(#fff, #2c2c2e); }
  .note { min-height: 64px; color: light-dark(#3a3a3c, #d1d1d6); }
  .ai { margin-top: 16px; border-radius: 12px; padding: 14px; background: light-dark(#eef5ff, #1d2a3a); border: 1px solid light-dark(#b8d6ff, #2f4d73); }
  .ai h4 { margin: 0 0 6px; font-size: 14px; color: light-dark(#0057c2, #8ec2ff); }
  .ai p { margin: 0 0 12px; }
  .row { display: flex; gap: 8px; }
  .btn { flex: 1; text-align: center; border-radius: 10px; padding: 10px; font-weight: 600; }
  .primary { background: #0a7cff; color: #fff; } .secondary { background: light-dark(#e5e5ea, #3a3a3c); }
  .hint { font-size: 12px; color: light-dark(#6e6e73, #98989d); margin-top: 6px; }
</style>
<div class="screen">
  <div class="bar"><span>Cancel</span><b>New folder</b><span>Create</span></div>
  <label>Name</label><div class="field">Invoices 2026</div>
  <div class="hint">Unique within your account</div>
  <label>Description</label><div class="field note">all bills from suppliers, also receipts for tax</div>
  ${aiPanel}
</div>`;
  let draft = await api('POST', `${ticketApi}/drafts`, {
    title: 'New folder',
    html: folderScreen('<div class="row" style="margin-top:16px"><div class="btn secondary">Improve with AI</div></div>'),
  }, asDesigner);
  draft = await api('POST', `${ticketApi}/drafts`, {
    title: 'New folder', draft_id: draft.id, expected_version: draft.version,
    html: folderScreen(`<div class="ai"><h4>AI suggestion</h4>
    <p>Supplier invoices and tax-relevant receipts for 2026.</p>
    <div class="row"><div class="btn primary">Use suggestion</div><div class="btn secondary">Keep mine</div></div></div>`),
  }, asDesigner);
  assert.equal(draft.version, 2, 'The draft screenshot should show a second version');

  const lanes = [{ id: 'user', name: 'User' }, { id: 'app', name: 'App' }, { id: 'server', name: 'Server' }, { id: 'ai', name: 'AI service' }];
  const nodes = [
    { id: 'open', type: 'start', label: 'Open “New folder”', lane: 'user' },
    { id: 'enter', type: 'task', label: 'Enter name and note', lane: 'user' },
    { id: 'improve', type: 'task', label: 'Tap “Improve with AI”', lane: 'user' },
    { id: 'send', type: 'task', label: 'Send note to AI service', lane: 'app' },
    { id: 'suggest', type: 'task', label: 'Suggest clear description', lane: 'ai' },
    { id: 'received', type: 'decision', label: 'Suggestion received?', lane: 'app' },
    { id: 'failed', type: 'task', label: 'Show error, keep own text', lane: 'app' },
    { id: 'accept', type: 'task', label: 'Accept or edit suggestion', lane: 'user' },
    { id: 'submit', type: 'task', label: 'Send folder to server', lane: 'app' },
    { id: 'valid', type: 'decision', label: 'Name valid and unique?', lane: 'server' },
    { id: 'create', type: 'task', label: 'Create folder', lane: 'server' },
    { id: 'show', type: 'task', label: 'Show folder in list', lane: 'app' },
    { id: 'done', type: 'end', label: 'Folder ready', lane: 'user' },
  ];
  const flows = [
    { from: 'open', to: 'enter' }, { from: 'enter', to: 'improve' }, { from: 'improve', to: 'send' },
    { from: 'send', to: 'suggest' }, { from: 'suggest', to: 'received' },
    { from: 'received', to: 'accept', label: 'yes' }, { from: 'received', to: 'failed', label: 'error' },
    { from: 'accept', to: 'submit' }, { from: 'failed', to: 'submit' }, { from: 'submit', to: 'valid' },
    { from: 'valid', to: 'create', label: 'valid' }, { from: 'create', to: 'show' }, { from: 'show', to: 'done' },
  ];
  const v1 = await api('POST', `${ticketApi}/process-diagrams`, {
    title: 'Create folder', lanes, nodes, flows: [...flows, { from: 'valid', to: 'enter', label: 'invalid' }],
  }, asDesigner);
  // Version 2 adds a hint step; existing steps keep their sub-IDs (S1…, F1…).
  const diagram = await api('POST', `${ticketApi}/process-diagrams`, {
    title: 'Create folder', diagram_id: v1.id, expected_version: v1.version, lanes,
    nodes: [...nodes, { id: 'hint', type: 'task', label: 'Explain what to change', lane: 'app' }],
    flows: [...flows, { from: 'valid', to: 'hint', label: 'invalid' }, { from: 'hint', to: 'enter' }],
  }, asDesigner);
  assert.equal(diagram.nodes.find(n => n.id === 'create').ref, v1.nodes.find(n => n.id === 'create').ref,
    'Sub-IDs must stay stable across diagram versions');

  // Ticket as full page, light: the mobile draft preview with its draft ID; process folded away.
  await page.addInitScript(() => localStorage.setItem('agentboard.ticketFull', '1'));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${baseURL}/projects/${mailApp.id}/tickets/${folderTicket.id}`);
  await page.locator('#ticket-drafts .draft-id code').waitFor();
  await page.locator('#ticket-process .pd-card').waitFor();
  await page.locator('#modal-process-section > summary').click();
  await page.locator('#ticket-drafts iframe').waitFor();
  await page.frameLocator('#ticket-drafts iframe').locator('.ai').waitFor();
  await page.locator('#modal-drafts-section').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await capture('ticket-html-draft.png');

  // Ticket as full page, dark: the whole process diagram with lanes and sub-IDs.
  // Wide enough that the 14-step diagram is drawn at its natural size (labels stay legible).
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 2400, height: 1200 });
  await page.goto(`${baseURL}/projects/${mailApp.id}/tickets/${folderTicket.id}`);
  await page.locator('#ticket-process .pd-card svg').waitFor();
  await page.locator('#modal-drafts-section > summary').click();
  await page.locator('#modal-process-section').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await capture('ticket-process-diagram.png');

  // "Show large" with a selected step: its sub-ID and the copy button.
  await page.locator('#ticket-process .pd-card .draft-action', { hasText: 'Show large' }).click();
  await page.locator('dialog.pd-dialog[open]').waitFor();
  const created = diagram.nodes.find(n => n.id === 'create').ref;
  await page.locator(`dialog.pd-dialog g.pd-node[data-ref="${created}"]`).click();
  await page.locator('dialog.pd-dialog .pd-detail-active').waitFor();
  const svgBounds = await page.locator('dialog.pd-dialog .pd-svg').boundingBox();
  assert.ok(svgBounds.width >= 2200, `Diagram should be drawn at natural size, got ${svgBounds.width}px`);
  // The dialog fills the window; keep only the diagram, the selected step and the copy button.
  const detailBounds = await page.locator('dialog.pd-dialog .pd-steps').boundingBox();
  await capture('process-diagram-large.png', { clip: { x: 0, y: 0, width: 2400, height: Math.ceil(detailBounds.y + detailBounds.height + 24) } });

  // First setup of the encryption: a second empty server and the real client.
  const reserved = createServer();
  reserved.listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  const setupURL = `http://127.0.0.1:${reserved.address().port}`;
  await new Promise(resolve => reserved.close(resolve));
  const { ADMIN_API_KEY: _admin, AGENTBOARD_ADMIN_KEY: _typed, ...clean } = process.env;
  const env = { ...clean, PORT: new URL(setupURL).port, HOST: '127.0.0.1', DB_PATH: path.join(temp, 'setup.db'), AGENTBOARD_SETUP_DIR: path.join(temp, 'setup'), AGENTBOARD_CLIENT_HOME: path.join(temp, 'owner') };
  runKeysCommand(['first-start'], env, true);
  const print = /([0-9A-F]{4} ){9}[0-9A-F]{4}/.exec(runKeysCommand(['fingerprint'], env, false).join('\n'))[0];
  setupServer = spawn(process.execPath, ['dist/server.js'], { cwd: root, env, stdio: 'ignore' });
  const until = async (work, message) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await work().catch(() => undefined);
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(message);
  };
  await until(async () => (await fetch(`${setupURL}/login.html`)).ok, 'Setup server did not start');
  client = spawn(process.execPath, ['client/dist/cli.js', 'init', setupURL], { cwd: root, env: { ...env, AGENTBOARD_SERVER_FINGERPRINT: print }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  client.stdout.on('data', data => { output += data; });
  const address = await until(async () => /http\S+token=\S+/.exec(output)?.[0], 'The client did not show its address');
  // Without motion, the server's view is encrypted from the start
  const setup = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce', locale: 'en-US' });
  const devtools = await setup.context().newCDPSession(setup);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await setup.goto(address);
  await setup.locator('#intro').waitFor();
  await setup.screenshot({ path: path.join(root, 'docs', 'setup.png') });
  console.log('docs/setup.png');
  await setup.click('#suggest');
  await setup.click('#create-passkey');
  await setup.locator('#new-passkeys li').waitFor();
  const words = (await setup.locator('#words li').allTextContents()).join(' ');
  await setup.click('#saved');
  await setup.fill('#new-phrase', words);
  await setup.check('#first-key-saved');
  await setup.click('#setup-submit');
  await setup.locator('#connect').waitFor();
  await setup.screenshot({ path: path.join(root, 'docs', 'setup-agents.png'), fullPage: true });
  console.log('docs/setup-agents.png');

  // The board itself: real encrypted projects, written by three agents that were
  // invited, compared and allowed like any other. Nothing in the pictures is staged.
  const { origin } = new URL(setup.url());
  const local = (method, route, body) => setup.evaluate(async ([verb, url, data]) => {
    const response = await fetch(url, { method: verb, headers: { 'Content-Type': 'application/json' }, ...(data ? { body: JSON.stringify(data) } : {}) });
    if (!response.ok) throw new Error(`${verb} ${url} failed: ${response.status} ${await response.text()}`);
    return response.status === 204 ? null : response.json();
  }, [method, route, body]);
  const RELEASE = 'Agentboard · Release 1.0';
  const made = await local('POST', '/api/projects', { name: RELEASE, description: 'A shared workspace for AI agents and human reviewers.' });
  const release = made.id;
  await local('PUT', `/api/projects/${release}/columns`, { shown: made.columns, columns: FALLBACK_COLUMNS });
  const { id: platform } = await local('POST', '/api/projects', { name: 'Platform Reliability', description: 'Resilient services, observability and performance.' });
  const { id: guides } = await local('POST', '/api/projects', { name: 'Developer Experience', description: 'Make the first integration straightforward.' });

  async function join(name) {
    const home = { ...env, AGENTBOARD_CLIENT_HOME: path.join(temp, name) };
    const invitation = await local('POST', '/api/local/invitations', { name, project_ids: [release, platform, guides] });
    const pairing = spawn(process.execPath, ['client/dist/cli.js', 'pair', invitation.command.split(' ').at(-1)], { cwd: root, env: home, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const stream of [pairing.stdout, pairing.stderr]) stream.on('data', data => { said += data; });
    const finished = once(pairing, 'exit');
    const { number } = await until(() => local('GET', `/api/local/invitations/${invitation.id}`), `${name} did not answer`);
    await until(async () => said.includes(`${number.slice(0, 3)} ${number.slice(3)}`), `${name} shows another number`);
    await local('POST', `/api/local/invitations/${invitation.id}/approve`);
    const [code] = await finished;
    assert.equal(code, 0, said);
    const mcp = new Client({ name: 'screenshots', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ['client/dist/cli.js', 'mcp'], cwd: root, env: home, stderr: 'ignore' }));
    agents.push(mcp);
    return async (tool, args = {}) => {
      const { content, isError } = await mcp.callTool({ name: tool, arguments: args });
      if (isError) throw new Error(`${tool}: ${content[0].text}`);
      return JSON.parse(content[0].text);
    };
  }
  const planner = await join('architecture-agent');
  const builder = await join('implementation-agent');
  const reviewer = await join('review-agent');
  const ids = Object.fromEntries((await local('GET', '/api/agents')).map(agent => [agent.name, agent.id]));
  const ticket = async (title, column, description, agent = builder, priority = 'medium', more = {}) =>
    (await agent('create_ticket', { project_id: release, title, description, column, priority, work_type: 'mechanical', ...more })).id;
  const assign = (id, name) => planner('assign_ticket', { project_id: release, ticket_id: id, assignee_id: ids[name] });
  const comment = (agent, id, body) => agent('add_comment', { project_id: release, ticket_id: id, body });
  await ticket('Keyboard navigation for the board', 'backlog', 'Reach columns, cards and ticket details without a mouse.', planner);
  await ticket('Export project activity', 'backlog', 'Download recent activity for a project review.', planner, 'low');
  await ticket('Validate webhook delivery', 'blocked', 'Check retries and delivery status against the staging endpoint.', builder, 'high', { blocked_reason: 'Waiting for the staging endpoint' });
  const detail = await ticket('Keep every project in view', 'in_progress', '## A live inbox for the whole board\n\nAgents work across several projects at once. The notification bell brings their updates into one place.\n\n- Stream ticket changes and comments immediately\n- Show unread events directly on the bell\n- Keep the board accessible beside ticket details\n- Restore missed events after reconnecting', builder, 'high', { group: 'Realtime' });
  await assign(detail, 'implementation-agent');
  await assign(await ticket('Recover events after reconnecting', 'in_progress', 'Reload durable event history and avoid duplicate entries.', builder, 'high', { group: 'Realtime' }), 'implementation-agent');
  await ticket('Polish mobile ticket details', 'rework', 'Keep long descriptions readable at narrow viewport widths.');
  const review = await ticket('Follow the system color scheme', 'in_review', 'Check light and dark surfaces, status colors and form controls.', reviewer);
  await assign(review, 'review-agent');
  await ticket('Choose English or German', 'done', 'Save the preferred UI language in local storage.');
  await ticket('Make ticket changes visible', 'done', 'Animate updates without requiring a browser refresh.');
  const { id: traces } = await builder('create_ticket', { project_id: platform, title: 'Trace slow API requests', description: 'Connect request timings to database queries.', column: 'in_progress' });
  await reviewer('create_ticket', { project_id: platform, title: 'Review connection limits', description: 'Verify behavior under concurrent agent sessions.', column: 'backlog' });
  await planner('create_ticket', { project_id: guides, title: 'Document the MCP connection', description: 'Explain the invitation and the first tool call.', column: 'in_review' });
  await comment(planner, detail, 'The bell should cover **all projects**, even while someone is watching a different board.');
  await comment(builder, detail, 'The live stream and unread counter are connected. Read state survives a reload.');
  await comment(reviewer, detail, 'Verified comments, status changes and reconnects. The board remains usable beside the ticket.');
  await reviewer('move_ticket', { project_id: platform, ticket_id: traces, column: 'done' });
  await comment(reviewer, review, 'Both color schemes follow the system setting without reloading the page.');
  // The last event has reached the board of the owner
  const read = await until(async () => {
    const [latest] = await local('GET', '/api/notifications');
    return latest.kind === 'comment_added' && latest.ticketTitle === 'Follow the system color scheme' && latest.id - 3;
  }, 'The changes of the agents did not arrive');

  const board = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, colorScheme: 'dark', locale: 'en-US' });
  await board.addInitScript(last => {
    localStorage.setItem('agentboard.language', 'en');
    localStorage.setItem('agentboard.notifications.read', String(last));
  }, read);
  await board.goto(address);
  await board.locator('.overview-table tbody tr').first().waitFor();
  assert.equal(await board.locator('#local-create').textContent(), 'New project');
  assert.equal(await board.locator('.encryption-tag').count(), 0, 'Encrypted projects have no tag');
  await board.goto(`${origin}/projects/${release}`);
  await board.locator('.ticket-card').first().waitFor();
  await board.waitForFunction(() => document.getElementById('notification-count').textContent === '3');
  await capture('board.png', {}, board);

  await board.emulateMedia({ colorScheme: 'light' });
  // Show all six columns beside the panel so clipping cannot look like an overlay.
  await board.setViewportSize({ width: 2560, height: 1200 });
  await board.locator(`[data-ticket-id="${detail}"] .ticket-title`).click();
  await board.locator('#modal-comments .modal-comment').first().waitFor();
  await board.waitForFunction(() => getComputedStyle(document.querySelector('.modal-ticket')).backgroundColor === 'rgb(255, 255, 255)');
  const boardBounds = await board.locator('#board').boundingBox();
  const panelBounds = await board.locator('#ticket-modal').boundingBox();
  assert.ok(boardBounds.x + boardBounds.width <= panelBounds.x, 'Ticket panel must sit beside the board');
  for (const column of await board.locator('#board .column').all()) {
    const bounds = await column.boundingBox();
    assert.ok(bounds.x >= boardBounds.x && bounds.x + bounds.width <= panelBounds.x,
      'Every column must be fully visible in the split-view screenshot');
  }
  await capture('ticket-split-view.png', {}, board);
  await board.emulateMedia({ colorScheme: 'dark' });
  await board.waitForFunction(() => getComputedStyle(document.querySelector('.modal-ticket')).backgroundColor !== 'rgb(255, 255, 255)');
  await capture('ticket-split-view-dark.png', {}, board);
  await board.emulateMedia({ colorScheme: 'light' });
  await board.locator('#ticket-modal .modal-close').click();
  await board.locator('#ticket-modal').waitFor({ state: 'hidden' });
  await board.setViewportSize({ width: 1600, height: 680 });
  // Loaded again: after a change of the size, Chrome draws the fixed header twice
  await board.goto(origin);
  await board.locator('.overview-table tbody tr').first().waitFor();
  await capture('overview.png', {}, board);

  await board.locator('.overview-project-name', { hasText: RELEASE }).click();
  await board.locator('.ticket-card').first().waitFor();
  await board.setViewportSize({ width: 1600, height: 1000 });
  await board.emulateMedia({ colorScheme: 'dark' });
  await board.locator('#notifications-toggle').click();
  await board.locator('.notification-item').first().waitFor();
  await board.waitForFunction(() => document.getElementById('notifications-title').textContent === 'Notifications');
  await capture('notifications.png', {}, board);
} finally {
  if (browser) await browser.close();
  await Promise.allSettled(agents.map(agent => agent.close()));
  for (const started of [client, setupServer, child]) {
    if (!started || started.exitCode !== null) continue;
    started.kill('SIGTERM');
    await once(started, 'exit');
  }
  await rm(temp, { recursive: true, force: true });
}
