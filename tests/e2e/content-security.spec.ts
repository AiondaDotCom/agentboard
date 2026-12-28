import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_KEY } from './admin-key.js';

const PAYLOADS = [
  '<img src="x" onerror="window.pwned=1">',
  '<svg onload="window.pwned=1"></svg>',
  '<iframe srcdoc="<script>parent.pwned=1</script>"></iframe>',
  '<details open ontoggle="window.pwned=1"><summary>More</summary>text</details>',
  '<a href="javascript:window.pwned=1" class="evil-link">inline link</a>',
  '[markdown link](javascript:window.pwned=1)',
  '<div class="modal-overlay" id="agents-modal" style="position:fixed;inset:0" data-action="logout">fake dialog</div>',
  '<form action="https://evil.test"><input type="password" name="key"><button>Sign in</button></form>',
].join('\n\n');

const FORMATTING = [
  '## Heading', '**bold** and `code`', '- [x] done task', '| A | B |\n|---|---|\n| 1 | 2 |',
  '```\n+--+\n|  |\n+--+\n```', '[safe link](https://example.com/)',
].join('\n\n');

interface Board { project: { id: string }; ticket: { id: string }; agent: { id: string; apiKey: string } }

async function createBoard(request: APIRequestContext, key: string, text: string): Promise<Board> {
  const uid = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  const admin = { 'X-Admin-Key': key };
  const project = await (await request.post('/api/projects', { headers: admin, data: { name: `Content ${uid}` } })).json() as Board['project'];
  const agent = await (await request.post('/api/agents', { headers: admin, data: { name: `content-${uid}` } })).json() as Board['agent'];
  const headers = { 'X-Api-Key': agent.apiKey };
  const ticket = await (await request.post(`/api/projects/${project.id}/tickets`, { headers, data: { title: 'Untrusted ticket', description: text } })).json() as Board['ticket'];
  const comment = await request.post(`/api/projects/${project.id}/tickets/${ticket.id}/comments`, { headers, data: { body: text } });
  expect(comment.ok()).toBeTruthy();
  return { project, ticket, agent };
}

async function login(page: Page, key: string): Promise<void> {
  await page.goto('/login.html');
  await page.locator('#password').fill(key);
  await page.locator('.btn-login').click();
  await expect(page.locator('#loading-screen')).toBeHidden();
  // A single project opens directly, several show the overview
  await expect(page.locator('#board, #project-overview').filter({ visible: true })).toHaveCount(1);
}

/** Collects everything the Content-Security-Policy refuses to run or load. */
function collectViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().includes('Content Security Policy')) violations.push(msg.text());
  });
  return violations;
}

const pwned = (page: Page): Promise<unknown> => page.evaluate(() => (window as unknown as { pwned?: number }).pwned);

test('scripts and fake UI in tickets and comments stay inert', async ({ page, request }) => {
  const key = ADMIN_KEY;
  const { project, ticket } = await createBoard(request, key, PAYLOADS);
  await login(page, key);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);

  for (const area of ['#modal-desc', '.modal-comment-body']) {
    const content = page.locator(area);
    await expect(content).toContainText('inline link');
    for (const link of await content.locator('a').all()) await link.click();
    await expect(content.locator('svg, iframe, form, button, script, input')).toHaveCount(0);
    await expect(content.locator('[class], [id], [style], [data-action], [onerror], [ontoggle], [href^="javascript"]')).toHaveCount(0);
  }
  await page.waitForTimeout(300);
  expect(await pwned(page)).toBeUndefined();
});

test('ordinary Markdown keeps its formatting', async ({ page, request }) => {
  const key = ADMIN_KEY;
  const { project, ticket } = await createBoard(request, key, FORMATTING);
  await login(page, key);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);

  const content = page.locator('#modal-desc');
  await expect(content.locator('h2')).toHaveText('Heading');
  await expect(content.locator('strong')).toHaveText('bold');
  await expect(content.locator('input[type="checkbox"][disabled]')).toBeChecked();
  await expect(content.locator('td')).toHaveText(['1', '2']);
  await expect(content.locator('pre code')).toContainText('+--+');
  await expect(content.locator('a')).toHaveAttribute('href', 'https://example.com/');
});

test('the policy alone blocks inline scripts, should HTML ever slip through', async ({ page }) => {
  const violations = collectViolations(page);
  await login(page, ADMIN_KEY);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<img src="x" onerror="window.pwned=1"><button id="probe" onclick="window.pwned=1">x</button>');
    document.getElementById('probe')?.click();
  });
  await expect.poll(() => violations.length).toBeGreaterThan(0);
  expect(await pwned(page)).toBeUndefined();
});

test('every button still works and nothing of the UI violates the policy', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const violations = collectViolations(page);
  const external: string[] = [];
  page.on('request', (r) => { if (r.resourceType() === 'script' && !r.url().startsWith('http://localhost')) external.push(r.url()); });
  const clipboard = (): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
  const key = ADMIN_KEY;
  const { project, ticket, agent } = await createBoard(request, key, FORMATTING);
  await login(page, key);

  // Overview: copying the id must not open the project
  const row = page.locator(`tr[data-project-id="${project.id}"]`);
  await row.locator('.overview-project-id').click();
  await expect.poll(clipboard).toBe(project.id);
  await expect(page.locator('#project-overview')).toBeVisible();

  // Agent keys: replace and copy, close with X and by clicking the backdrop
  await page.locator('#agent-count').click();
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await page.locator('.agent-row', { hasText: agent.id }).locator('[data-action="replace-key"]').click();
  await expect(page.locator('#new-agent-key-value')).toHaveText(/^ab-/);
  await page.locator('#new-agent-key .btn-copy').click();
  await expect.poll(clipboard).toBe(await page.locator('#new-agent-key-value').textContent());
  await page.locator('#agents-modal .modal-title').click();
  await expect(page.locator('#agents-modal')).toBeVisible();
  await page.locator('#agents-modal .modal-close').click();
  await expect(page.locator('#agents-modal')).toBeHidden();
  await page.locator('#agent-count').click();
  await page.locator('#agents-modal').click({ position: { x: 5, y: 5 } });
  await expect(page.locator('#agents-modal')).toBeHidden();

  // Card actions must not open the ticket
  await row.click();
  const card = page.locator(`.ticket-card[data-ticket-id="${ticket.id}"]`);
  await card.locator('.ticket-id').click();
  await expect.poll(clipboard).toBe(ticket.id);
  await expect(page.locator('#ticket-modal')).toBeHidden();
  await card.hover();
  await card.locator('.btn-close').click();
  await card.hover();
  await card.locator('.btn-open').click();
  await expect(card.locator('.btn-close')).toHaveCount(1);
  await expect(page.locator('#ticket-modal')).toBeHidden();

  // Ticket dialog
  await card.locator('.ticket-open').click();
  await page.locator('.modal-tab[data-tab="history"]').click();
  await expect(page.locator('#tab-history')).toBeVisible();
  await page.locator('.modal-tab[data-tab="comments"]').click();
  await expect(page.locator('#tab-comments')).toBeVisible();
  await page.locator('#ticket-modal .modal-close').click();
  await expect(page.locator('#ticket-modal')).toBeHidden();

  // Column editor
  await page.locator('#edit-columns-btn').click();
  const titles = page.locator('.columns-editor-title');
  await page.locator('[data-action="add-column"]').click();
  await titles.last().fill('Extra');
  await page.locator('.columns-editor-row').last().locator('[data-action="move-up"]').click();
  await expect(titles.nth(5)).toHaveValue('Extra');
  await page.locator('.columns-editor-row').nth(5).locator('[data-action="move-down"]').click();
  await expect(titles.last()).toHaveValue('Extra');
  await page.locator('.columns-editor-row').last().locator('[data-action="remove"]').click();
  await expect(titles).toHaveCount(6);
  await page.locator('[data-action="save-columns"]').click();
  await expect(page.locator('#columns-modal')).toBeHidden();

  // Navigation and sign-out
  await page.locator('.logo-link').click();
  await expect(page.locator('#project-overview')).toBeVisible();
  await page.locator('#logout-btn').click();
  await expect(page.locator('#login-form')).toBeVisible();

  expect(violations).toEqual([]);
  expect(external).toEqual([]);
});
