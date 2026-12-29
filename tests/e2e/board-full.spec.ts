import { test, expect, type Page } from './test.js';
import { ADMIN_KEY } from './admin-key.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function apiCreateAgent(
  baseURL: string,
  adminKey: string,
  name: string,
): Promise<{ id: string; apiKey: string }> {
  const res = await fetch(`${baseURL}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw new Error(`Failed to create agent: ${res.status}`);
  return res.json() as Promise<{ id: string; apiKey: string }>;
}

async function apiCreateProject(
  baseURL: string,
  adminKey: string,
  name: string,
  description?: string,
): Promise<{ id: string }> {
  const res = await fetch(`${baseURL}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
    body: JSON.stringify({ name, description }),
  });
  if (!res.ok) throw new Error(`Failed to create project: ${res.status}`);
  return res.json() as Promise<{ id: string }>;
}

async function apiCreateTicket(
  baseURL: string,
  apiKey: string,
  projectId: string,
  title: string,
  opts?: { column?: string; description?: string; blocked_reason?: string; depends_on?: string[] },
): Promise<{ id: string }> {
  const res = await fetch(`${baseURL}/api/projects/${projectId}/tickets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
    body: JSON.stringify({
      title,
      column: opts?.column ?? 'backlog',
      description: opts?.description,
      blocked_reason: opts?.blocked_reason,
      depends_on: opts?.depends_on,
    }),
  });
  if (!res.ok) throw new Error(`Failed to create ticket: ${res.status}`);
  return res.json() as Promise<{ id: string }>;
}

async function apiAddComment(
  baseURL: string,
  apiKey: string,
  projectId: string,
  ticketId: string,
  body: string,
): Promise<void> {
  const res = await fetch(`${baseURL}/api/projects/${projectId}/tickets/${ticketId}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`Failed to add comment: ${res.status}`);
}

async function login(page: Page, adminKey: string): Promise<void> {
  await page.goto('/login.html');
  await page.fill('#password', adminKey);
  await page.click('.btn-login');
  await page.waitForURL(/\/(?:index\.html)?$/);
  // Leaving while the page still loads aborts its requests and logs an error
  await expect(page.locator('.overview-project-name, .column').first()).toBeVisible();
}

// Navigate to a specific project on the board
async function navigateToProject(page: Page, projectName: string): Promise<void> {
  // If we're on the board view, go back to overview first
  const projectLabel = page.locator('#current-project-name');
  if (await projectLabel.isVisible().catch(() => false)) {
    await projectLabel.click();
    await page.waitForSelector('.overview-table');
  }

  // Click the project row in the overview table
  await page.locator('.overview-project-name', { hasText: projectName }).click();
  await page.waitForSelector('#board:not(.hidden)');
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

test.describe('Agentboard E2E – Comprehensive Feature Test', () => {
  let adminKey: string;
  let agent: { id: string; apiKey: string };
  let agentName: string;
  let project: { id: string };
  let projectName: string;
  let consoleErrors: string[] = [];

  test.beforeAll(() => {
    adminKey = ADMIN_KEY;
  });

  test.beforeEach(async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    consoleErrors = [];

    // Collect JS console errors and page errors
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(`[console.error] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => {
      consoleErrors.push(`[pageerror] ${err.message}`);
    });

    // Create isolated test data with unique names
    const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    agentName = `e2e-bot-${uid}`;
    agent = await apiCreateAgent(url, adminKey, agentName);
    projectName = `E2E-${uid}`;
    project = await apiCreateProject(url, adminKey, projectName, 'Automated test');
  });

  test.afterEach(() => {
    // Filter out expected noise: WebSocket disconnects, resource loading (401 redirects, CDN), network errors
    const realErrors = consoleErrors.filter(
      (e) =>
        !e.includes('WebSocket') &&
        !e.includes('net::ERR') &&
        !e.includes('Failed to load resource') &&
        !e.includes('favicon'),
    );
    expect(realErrors, `Unexpected JS console errors:\n${realErrors.join('\n')}`).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // 1. Login
  // -------------------------------------------------------------------------

  test('Login: shows error for invalid key, succeeds with correct key', async ({ page }) => {
    await page.goto('/login.html');

    // Page elements present
    await expect(page.locator('.login-logo')).toContainText('Agentboard');
    await expect(page.locator('.login-title')).toContainText('Sign in');
    await expect(page.locator('#password')).toBeVisible();
    await expect(page.locator('.btn-login')).toBeVisible();
    await expect(page.getByRole('link', { name: 'aionda.com' })).toHaveAttribute('href', 'https://aionda.com');
    // Without a session: the logo, but no other file of the board
    expect(await page.getByRole('img', { name: 'Aionda' }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    for (const file of ['/app.js', '/style.css', '/aionda_logo_original.png']) expect((await page.request.get(file, { headers: { Accept: '*/*' } })).status()).toBe(401);

    // Wrong key → error
    await page.fill('#password', 'wrong-key-12345');
    await page.click('.btn-login');
    await expect(page.locator('#error')).toContainText(/invalid/i);

    // Correct key → redirect to dashboard
    await page.fill('#password', adminKey);
    await page.click('.btn-login');
    await page.waitForURL(/\/(?:index\.html)?$/);
    await expect(page.locator('.logo-text')).toContainText('agentboard');
  });

  // -------------------------------------------------------------------------
  // 2. Project Overview
  // -------------------------------------------------------------------------

  test('Overview: shows project with correct ticket counts per column', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    // Seed tickets across columns
    await apiCreateTicket(url, agent.apiKey, project.id, 'Backlog 1', { column: 'backlog' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'Backlog 2', { column: 'backlog' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'Blocked 1', { column: 'blocked' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'In Progress 1', { column: 'in_progress' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'Done 1', { column: 'done' });

    await login(page, adminKey);

    // Overview should be visible
    await page.waitForSelector('.overview-table');
    const projectRow = page.locator('tr', { has: page.locator('.overview-project-name', { hasText: projectName }) });
    await expect(projectRow).toBeVisible();

    // Verify ticket counts per column (chips render in column order, then total)
    const counts = projectRow.locator('.overview-count');
    // Columns: three concept columns, then backlog, blocked, in_progress, rework, in_review, done, total
    await expect(counts.nth(3)).toHaveText('2'); // backlog
    await expect(counts.nth(4)).toHaveText('1'); // blocked
    await expect(counts.nth(5)).toHaveText('1'); // in_progress
    await expect(counts.nth(6)).toHaveText('0'); // rework
    await expect(counts.nth(7)).toHaveText('0'); // in_review
    await expect(counts.nth(8)).toHaveText('1'); // done
    await expect(counts.nth(9)).toHaveText('5'); // total
  });

  // -------------------------------------------------------------------------
  // 3. Board View – Columns & Tickets
  // -------------------------------------------------------------------------

  test('Board: displays tickets in correct columns with the default layout', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    await apiCreateTicket(url, agent.apiKey, project.id, 'BL Task', { column: 'backlog' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'BK Task', { column: 'blocked' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'IP Task', { column: 'in_progress' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'IR Task', { column: 'in_review' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'DN Task', { column: 'done' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // 9 default columns exist
    await expect(page.locator('.column')).toHaveCount(9);

    // Each column has the correct ticket
    await expect(page.locator('[data-column="backlog"] .ticket-title')).toHaveText('BL Task');
    await expect(page.locator('[data-column="blocked"] .ticket-title')).toHaveText('BK Task');
    await expect(page.locator('[data-column="in_progress"] .ticket-title')).toHaveText('IP Task');
    await expect(page.locator('[data-column="in_review"] .ticket-title')).toHaveText('IR Task');
    await expect(page.locator('[data-column="done"] .ticket-title')).toHaveText('DN Task');

    // Column headers
    await expect(page.locator('[data-column="backlog"] .column-title')).toHaveText('TECHNICAL BACKLOG');
    await expect(page.locator('[data-column="done"] .column-title')).toHaveText('DONE');

    // Column counts
    await expect(page.locator('[data-column="backlog"] .column-count')).toHaveText('1');
    await expect(page.locator('[data-column="done"] .column-count')).toHaveText('1');
  });

  test('Board: lazy-renders only the finished column in batches of 20', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    await Promise.all([
      ...Array.from({ length: 21 }, (_, i) =>
        apiCreateTicket(url, agent.apiKey, project.id, `Backlog lazy ${i + 1}`, { column: 'backlog' })),
      ...Array.from({ length: 21 }, (_, i) =>
        apiCreateTicket(url, agent.apiKey, project.id, `Done lazy ${i + 1}`, { column: 'done' })),
    ]);

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    await expect(page.locator('[data-column="backlog"] .ticket-card')).toHaveCount(21);
    await expect(page.locator('[data-column="done"] .column-count')).toHaveText('21');
    await expect(page.locator('[data-column="done"] .ticket-card')).toHaveCount(20);

    const sentinel = page.locator('[data-column="done"] .done-lazy-sentinel');
    await expect(sentinel).toHaveCount(1);
    // Loading and every live update replace the sentinel, so a found one can be gone already
    await expect(async () => {
      if (await sentinel.count() > 0) await sentinel.evaluate(element => element.scrollIntoView({ block: 'end' }), undefined, { timeout: 500 });
      await expect(page.locator('[data-column="done"] .ticket-card')).toHaveCount(21, { timeout: 500 });
    }).toPass({ timeout: 10_000 });
    await expect(sentinel).toHaveCount(0);
  });

  test('Realtime access pulse shows which agent is reading a ticket', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Agent Access Pulse');

    await login(page, adminKey);
    // The pong follows the project-scoped GraphQL subscriptions.
    const connected = page.waitForEvent('console', msg => msg.text().includes('WS message: pong'));
    await navigateToProject(page, projectName);
    await connected;
    const card = page.locator(`.ticket-card[data-ticket-id="${ticket.id}"]`);
    await expect(card).toBeVisible();
    const response = await fetch(`${url}/api/projects/${project.id}/tickets/${ticket.id}`, {
      headers: { 'X-Api-Key': agent.apiKey },
    });
    expect(response.ok).toBe(true);

    await expect(card).toHaveClass(/ticket-accessed/);
    await expect(card.locator('.access-badge')).toContainText(agentName);
    await expect(card.locator('.access-badge')).toContainText('reading');
    await expect(card).not.toHaveClass(/ticket-accessed/, { timeout: 5000 });
  });

  // -------------------------------------------------------------------------
  test('Notifications stream across projects, count unread on the bell and stay live while open', async ({ page, baseURL }, testInfo) => {
    const url = baseURL!;
    const other = await apiCreateProject(url, adminKey, 'Other live project');
    await login(page, adminKey);
    const connected = page.waitForEvent('console', msg => msg.text().includes('WS message: pong'));
    await navigateToProject(page, projectName);
    await connected;
    await page.locator('#notifications-toggle').click();
    await expect(page.locator('#notification-list .notification-item').first()).toBeVisible();
    await expect(page.locator('#notification-count')).toBeHidden();
    await page.locator('#notifications-close').click();

    const ticket = await apiCreateTicket(url, agent.apiKey, other.id, 'Global live ticket');
    await expect(page.locator('#notification-count')).toHaveText('1');
    await apiAddComment(url, agent.apiKey, other.id, ticket.id, 'Live comment');
    await expect(page.locator('#notification-count')).toHaveText('2');
    await page.locator('#notifications-toggle').click();
    await expect(page.locator('.notification-message').first()).toHaveText('Comment added to ticket “Global live ticket”.');
    await expect(page.locator('#notification-count')).toBeHidden();
    const moved = await fetch(`${url}/api/projects/${other.id}/tickets/${ticket.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Api-Key': agent.apiKey },
      body: JSON.stringify({ column: 'done' }),
    });
    expect(moved.ok).toBeTruthy();
    await expect(page.locator('.notification-message').first()).toHaveText('Ticket “Global live ticket” was moved to Done.');
    await expect(page.locator('#notification-count')).toBeHidden();
    const eventIds = await page.locator('.notification-item').evaluateAll(items => items.map(item => item.getAttribute('data-event-id')));
    expect(new Set(eventIds).size).toBe(eventIds.length);
    await page.locator('#notifications-close').click();
    await expect(page.locator('#ui-language')).toBeHidden();
    await page.locator('#settings-toggle').click();
    await page.locator('#ui-language').selectOption('de');
    await expect(page.locator('#settings-title')).toHaveText('Einstellungen');
    expect(await page.evaluate(() => localStorage.getItem('agentboard.language'))).toBe('de');
    await page.locator('#settings-close').click();
    await expect(page.locator('#settings-dialog')).toBeHidden();
    await expect(page.locator('#logout-btn')).toHaveText('Abmelden');
    await page.locator('#notifications-toggle').click();
    await expect(page.locator('#notifications-title')).toHaveText('Benachrichtigungen');
    await expect(page.locator('.notification-message').first()).toHaveText('Ticket „Global live ticket“ wurde nach „Erledigt“ verschoben.');
    await page.screenshot({ path: testInfo.outputPath('notifications-de.png'), animations: 'disabled' });
    await page.locator('.notification-item').first().click();
    await expect(page.locator('#modal-title')).toHaveText('Global live ticket');
    await expect(page).toHaveURL(new RegExp(`/projects/${other.id}/tickets/${ticket.id}$`));
    await expect(page.locator('.modal-tab[data-tab="comments"]')).toHaveText('Kommentare');
    await expect(page.locator('.modal-comment-body')).toHaveText('Live comment');

    // Read state and chosen language survive a reload; unseen events stay unread.
    await apiAddComment(url, agent.apiKey, other.id, ticket.id, 'Unread after navigation');
    await expect(page.locator('#notification-count')).toHaveText('1');
    await page.reload();
    await expect(page.locator('#ui-language')).toHaveValue('de');
    await expect(page.locator('#notification-count')).toHaveText('1');
  });

  test('Language can be selected at login and notification history catches up after reconnect', async ({ page, baseURL }) => {
    const url = baseURL!;
    await page.goto('/login.html');
    await page.locator('#login-language').selectOption('de');
    await expect(page.locator('.login-title')).toHaveText('Anmelden');
    await page.locator('#password').fill(adminKey);
    await page.locator('.btn-login').click();
    await expect(page.locator('#ui-language')).toHaveValue('de');
    const connected = page.waitForEvent('console', msg => msg.text().includes('WS message: pong'));
    await navigateToProject(page, projectName);
    await connected;
    await expect(page.locator('[data-column="done"] .column-title')).toHaveText('ERLEDIGT');
    await page.locator('#notifications-toggle').click();
    await expect(page.locator('.notification-item').first()).toBeVisible();
    await page.locator('#notifications-close').click();
    await page.evaluate('ws.close()');
    await expect.poll(() => page.evaluate('ws === null')).toBe(true);
    await apiCreateTicket(url, agent.apiKey, project.id, 'Created during disconnect');
    await expect(page.locator('#notification-count')).toHaveText('1');
    await page.locator('#notifications-toggle').click();
    await expect(page.locator('.notification-message').first()).toHaveText('Ticket „Created during disconnect“ wurde erstellt.');
    await page.setViewportSize({ width: 390, height: 844 });
    const rect = await page.locator('#notifications-panel').boundingBox();
    expect(rect!.x).toBeGreaterThanOrEqual(0);
    expect(rect!.y + rect!.height).toBeLessThanOrEqual(844);
    await page.keyboard.press('Escape');
    await expect(page.locator('#notifications-panel')).toBeHidden();
    await expect(page.locator('#notifications-toggle')).toBeFocused();
  });

  test('Appearance follows system settings on login, board and open ticket', async ({ page, baseURL }, testInfo) => {
    const ticket = await apiCreateTicket(baseURL!, agent.apiKey, project.id, 'System theme ticket', {
      description: 'Readable **Markdown** and `code` in both themes.', blocked_reason: 'Waiting for review',
    });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/login.html');
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(244, 247, 251)');
    await expect(page.locator('#password')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(15, 18, 25)');
    await login(page, adminKey);
    await navigateToProject(page, projectName);
    await page.locator(`[data-ticket-id="${ticket.id}"]`).click();
    await expect(page.locator('#modal-title')).toHaveText('System theme ticket');
    const ticketUrl = page.url();
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
    await expect(page.locator('.modal-ticket')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(page.locator('#modal-title')).toHaveCSS('color', 'rgb(23, 38, 58)');
    await expect(page.locator('#modal-blocked')).toHaveCSS('color', 'rgb(185, 28, 28)');
    await expect(page.locator('#modal-project-select')).toHaveCSS('background-color', 'rgb(241, 245, 249)');
    await page.screenshot({ path: testInfo.outputPath('light-ticket.png'), animations: 'disabled' });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
    await expect(page.locator('.modal-ticket')).toHaveCSS('background-color', 'rgb(28, 32, 56)');
    await expect(page.locator('#modal-title')).toHaveText('System theme ticket');
    expect(page.url()).toBe(ticketUrl);
  });

  test('Header wraps long project names without overlapping the runtime status', async ({ page }) => {
    await login(page, adminKey);
    await navigateToProject(page, projectName);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of [1920, 1440, 1207, 1201, 1024, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await page.locator('#current-project-name').evaluate(el => {
          el.textContent = '← Very long project name for application development ' + 'UnbrokenName'.repeat(12);
        });
        const fits = await page.evaluate(() => {
          const items = [...document.querySelectorAll('.header-left, .header-right > *')]
            .map(el => el.getBoundingClientRect()).filter(rect => rect.width > 0);
          return items.every((a, i) => a.left >= 0 && a.right <= innerWidth + 1 && items.slice(i + 1).every(b =>
            Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 1 ||
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 1));
        });
        expect(fits, `${colorScheme} header at ${width}px`).toBeTruthy();
      }
    }
  });

  test('Realtime: comments and all ticket edits update and animate without refresh', async ({ page, baseURL }) => {
    const url = baseURL!;
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Live ticket');
    await login(page, adminKey);
    const connected = page.waitForEvent('console', msg => msg.text().includes('WS message: pong'));
    await navigateToProject(page, projectName);
    await connected;
    const card = page.locator(`[data-ticket-id="${ticket.id}"]`);
    await card.click();
    await expect(page.locator('#modal-title')).toHaveText('Live ticket');
    await page.evaluate(`window.liveAnimations = []; document.addEventListener('animationstart', e => window.liveAnimations.push(e.animationName));`);

    await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'Arrived live');
    await expect(page.locator('.modal-comment-body')).toHaveText('Arrived live');
    await expect(card.locator('.ticket-comment-count')).toContainText('1');
    await expect.poll(() => page.evaluate('window.liveAnimations')).toEqual(expect.arrayContaining(['commentSlideIn', 'updateFlash']));

    await Promise.all(['Burst one', 'Burst two', 'Burst three'].map(body =>
      apiAddComment(url, agent.apiKey, project.id, ticket.id, body)));
    await expect(page.locator('.modal-comment-body')).toHaveCount(4);
    await expect(card.locator('.ticket-comment-count')).toContainText('4');

    await page.click('.modal-tab[data-tab="history"]');
    for (const update of [
      { title: 'Changed live' }, { description: 'New description' },
      { priority: 'high' }, { work_type: 'mechanical' }, { blocked_reason: 'Waiting' },
    ]) {
      await page.evaluate('window.liveAnimations = []');
      const response = await fetch(`${url}/api/projects/${project.id}/tickets/${ticket.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Api-Key': agent.apiKey },
        body: JSON.stringify(update),
      });
      expect(response.ok).toBeTruthy();
      await expect.poll(() => page.evaluate('window.liveAnimations')).toContain('updateFlash');
    }
    await expect(page.locator('#modal-title')).toHaveText('Changed live');
    await expect(page.locator('#modal-desc')).toHaveText('New description');
    await expect(page.locator('#modal-blocked')).toContainText('Waiting');
    await expect(page.locator('.modal-tab[data-tab="history"]')).toHaveClass(/active/);
    await expect(page.locator('#modal-revisions')).toContainText('Changed live');
    await page.evaluate('window.liveAnimations = []');
    const deleted = await fetch(`${url}/api/projects/${project.id}/tickets/${ticket.id}`, {
      method: 'DELETE', headers: { 'X-Api-Key': agent.apiKey },
    });
    expect(deleted.ok).toBeTruthy();
    await expect(card).toHaveCount(0);
    await expect(page.locator('#ticket-modal')).toHaveClass(/hidden/);
    await expect.poll(() => page.evaluate('window.liveAnimations')).toContain('departFade');
  });

  test('Realtime: a delayed old response cannot overwrite a new comment count', async ({ page, baseURL }) => {
    const url = baseURL!;
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Delayed response');
    await login(page, adminKey);
    const connected = page.waitForEvent('console', msg => msg.text().includes('WS message: pong'));
    await navigateToProject(page, projectName);
    await connected;
    await page.locator(`[data-ticket-id="${ticket.id}"]`).click();
    await expect(page.locator('#modal-title')).toHaveText('Delayed response');

    let captured!: () => void;
    const oldResponseCaptured = new Promise<void>(resolve => { captured = resolve; });
    let release!: () => void;
    const releaseOldResponse = new Promise<void>(resolve => { release = resolve; });
    await page.route(`**/api/projects/${project.id}/tickets?*`, async route => {
      const response = await route.fetch();
      captured();
      await releaseOldResponse;
      await route.fulfill({ response });
    }, { times: 1 });
    const oldLoad = page.evaluate('loadBoard(currentProjectId)');
    await oldResponseCaptured;
    try {
      await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'Latest state');
      await expect(page.locator(`[data-ticket-id="${ticket.id}"] .ticket-comment-count`)).toContainText('1');
    } finally {
      release();
      await oldLoad;
    }
    await expect(page.locator(`[data-ticket-id="${ticket.id}"] .ticket-comment-count`)).toContainText('1');
    await expect(page.locator('.modal-comment-body')).toHaveText('Latest state');
  });

  test('Realtime: reconnect catches up comments and ticket details missed offline', async ({ page, baseURL }) => {
    const url = baseURL!;
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Offline ticket');
    await login(page, adminKey);
    const connected = page.waitForEvent('console', msg => msg.text().includes('WS message: pong'));
    await navigateToProject(page, projectName);
    await connected;
    await page.locator(`[data-ticket-id="${ticket.id}"]`).click();
    await expect(page.locator('#modal-title')).toHaveText('Offline ticket');
    await page.evaluate(`ws.close();`);
    await expect.poll(() => page.evaluate('ws === null')).toBe(true);
    await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'Written during disconnect');
    const changed = await fetch(`${url}/api/projects/${project.id}/tickets/${ticket.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Api-Key': agent.apiKey },
      body: JSON.stringify({ title: 'Changed while offline' }),
    });
    expect(changed.ok).toBeTruthy();
    await expect(page.locator('#modal-title')).toHaveText('Changed while offline');
    await expect(page.locator('.modal-comment-body')).toHaveText('Written during disconnect');
    await expect(page.locator(`[data-ticket-id="${ticket.id}"] .ticket-comment-count`)).toContainText('1');
  });

  // 4. Ticket Card – Meta info (author, comment count)
  // -------------------------------------------------------------------------

  test('Ticket card: shows author, assignee, and comment count', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Meta Test Ticket', {
      column: 'backlog',
      description: 'Testing metadata display',
    });

    // Add comments via API
    await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'First comment');
    await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'Second comment');

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    const card = page.locator('.ticket-card', { hasText: 'Meta Test Ticket' });
    await expect(card).toBeVisible();

    // Author badge visible
    await expect(card.locator('.ticket-agent')).toBeVisible();

    // Comment count shows 2
    await expect(card.locator('.ticket-comment-count')).toContainText('2');
  });

  // -------------------------------------------------------------------------
  // 5. Close / Reopen Ticket
  // -------------------------------------------------------------------------

  test('Close and Reopen: moves ticket between columns', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    await apiCreateTicket(url, agent.apiKey, project.id, 'Toggle Task', { column: 'backlog' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);
    await page.waitForSelector('.ticket-card');

    // Verify ticket is in backlog
    await expect(page.locator('[data-column="backlog"] .ticket-card')).toHaveCount(1);

    // Close → ticket moves to done
    await page.click('[data-column="backlog"] .btn-close');
    await expect(page.locator('[data-column="done"] .ticket-card')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('[data-column="backlog"] .ticket-card')).toHaveCount(0);

    // Reopen → ticket resumes in rework
    await page.click('[data-column="done"] .btn-open');
    await expect(page.locator('[data-column="rework"] .ticket-card')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('[data-column="done"] .ticket-card')).toHaveCount(0);

    // The notification names the target column
    await page.locator('#notifications-toggle').click();
    await expect(page.locator('.notification-message').first()).toHaveText('Ticket “Toggle Task” was moved to Rework.');
  });

  // -------------------------------------------------------------------------
  // 6. Ticket Detail Modal
  // -------------------------------------------------------------------------

  test('Modal: opens on ticket click, shows title, description, column badge', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Modal Test Ticket', {
      column: 'in_progress',
      description: '## Description\n\nThis is a **markdown** description.',
    });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Click the ticket card (not the button)
    await page.locator('.ticket-card .ticket-title', { hasText: 'Modal Test Ticket' }).click();

    // Modal should be visible
    const modal = page.locator('#ticket-modal');
    await expect(modal).not.toHaveClass(/hidden/);

    // Title
    await expect(page.locator('#modal-title')).toHaveText('Modal Test Ticket');

    // Column badge
    await expect(page.locator('#modal-column-badge')).toContainText('In Progress');

    // Description rendered as markdown (has heading or bold)
    const descHtml = await page.locator('#modal-desc').innerHTML();
    expect(descHtml).toContain('<strong>markdown</strong>');

    // Full ticket ID shown (searchable with the browser's find)
    await expect(page.locator('#modal-ticket-id')).toHaveText(ticket.id);

    // Author displayed
    await expect(page.locator('#modal-author')).toContainText(agent.id.slice(0, 1) ? '' : '', {});
    // Just check it's not empty or it contains something
    const authorText = await page.locator('#modal-author').textContent();
    expect(authorText!.length).toBeGreaterThan(0);

    // Close modal by clicking X
    await page.click('.modal-close');
    await expect(modal).toHaveClass(/hidden/);
  });

  // -------------------------------------------------------------------------
  // 7. Modal – Comments Tab
  // -------------------------------------------------------------------------

  test('Modal Comments: shows existing comments', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Comment Ticket', {
      column: 'backlog',
    });
    await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'Hello from **E2E** test!');

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Open modal
    await page.locator('.ticket-card .ticket-title', { hasText: 'Comment Ticket' }).click();
    await expect(page.locator('#ticket-modal')).not.toHaveClass(/hidden/);

    // Comments tab should be active by default
    await expect(page.locator('.modal-tab[data-tab="comments"]')).toHaveClass(/active/);

    // Comment should be visible with markdown rendered
    const commentBody = page.locator('.modal-comment-body');
    await expect(commentBody).toBeVisible();
    const html = await commentBody.innerHTML();
    expect(html).toContain('<strong>E2E</strong>');

    // Comment agent name visible
    await expect(page.locator('.modal-comment-agent').first()).toBeVisible();
  });

  // -------------------------------------------------------------------------
  // 8. Modal – History Tab
  // -------------------------------------------------------------------------

  test('Modal History: shows revision entries after ticket changes', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'History Ticket', {
      column: 'backlog',
    });

    // Update ticket to generate a revision
    await fetch(`${url}/api/projects/${project.id}/tickets/${ticket.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': agent.apiKey },
      body: JSON.stringify({ title: 'History Ticket (Updated)' }),
    });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Open modal
    await page.locator('.ticket-card .ticket-title', { hasText: 'History Ticket' }).click();
    await expect(page.locator('#ticket-modal')).not.toHaveClass(/hidden/);

    // Switch to History tab
    await page.click('.modal-tab[data-tab="history"]');
    await expect(page.locator('#tab-history')).not.toHaveClass(/hidden/);
    await expect(page.locator('#tab-comments')).toHaveClass(/hidden/);

    // At least one revision entry
    const revisions = page.locator('.modal-revision');
    await expect(revisions.first()).toBeVisible();

    // Revision shows old → new values
    await expect(page.locator('.modal-revision-old').first()).toBeVisible();
    await expect(page.locator('.modal-revision-new').first()).toBeVisible();
  });

  // -------------------------------------------------------------------------
  // 9. Activity Feed
  // -------------------------------------------------------------------------

  test('Activity feed: visible and shows events after ticket actions', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    // Create a ticket (generates activity)
    await apiCreateTicket(url, agent.apiKey, project.id, 'Activity Ticket', { column: 'backlog' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Activity feed header is visible; the list starts collapsed so tickets get the height
    const feed = page.locator('#activity-feed');
    await expect(feed).toBeVisible();
    const items = page.locator('.activity-item');
    const toggle = page.locator('#activity-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(items.first()).toBeHidden();

    // Expanding shows the entries, and the choice survives a reload
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(items.first()).toBeVisible();
    await page.reload();
    await expect(page.locator('.activity-item').first()).toBeVisible();

    // Collapsing hides them again
    await page.locator('#activity-toggle').click();
    await expect(page.locator('.activity-item').first()).toBeHidden();

    // Activity count label
    await expect(page.locator('#activity-count')).toContainText(/\d+ event/);
  });

  // -------------------------------------------------------------------------
  // 10. Audit Log
  // -------------------------------------------------------------------------

  test('Audit log: toggle Show/Hide works, entries appear', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    await apiCreateTicket(url, agent.apiKey, project.id, 'Audit Ticket', { column: 'backlog' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Audit panel visible
    const auditPanel = page.locator('#audit-panel');
    await expect(auditPanel).toBeVisible();

    // Initially the audit list is hidden
    await expect(page.locator('#audit-list')).toHaveClass(/hidden/);

    // Click Show
    await page.click('#audit-toggle');
    await expect(page.locator('#audit-list')).not.toHaveClass(/hidden/);
    await expect(page.locator('#audit-toggle')).toHaveText('Hide');

    // Should have audit entries
    const items = page.locator('.audit-item');
    await expect(items.first()).toBeVisible();

    // Click Hide
    await page.click('#audit-toggle');
    await expect(page.locator('#audit-list')).toHaveClass(/hidden/);
    await expect(page.locator('#audit-toggle')).toHaveText('Show');
  });

  // -------------------------------------------------------------------------
  // 11. Agents Modal
  // -------------------------------------------------------------------------

  test('Agents modal: opens from badge, shows agent list', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    await apiCreateTicket(url, agent.apiKey, project.id, 'Placeholder', { column: 'backlog' });

    await login(page, adminKey);

    // Agent count badge in header
    const badge = page.locator('#agent-count');
    await expect(badge).toBeVisible();
    await expect(badge).toContainText(/\d+ agent/);

    // Click badge to open modal
    await badge.click();

    const agentsModal = page.locator('#agents-modal');
    await expect(agentsModal).not.toHaveClass(/hidden/);

    // Agent list should have entries
    await page.waitForSelector('.agent-row');
    const rows = page.locator('.agent-row');
    const count = await rows.count();
    expect(count).toBeGreaterThan(0);

    // Each row has a name and its actions, but never a key
    await expect(rows.first().locator('.agent-row-name')).toBeVisible();
    await expect(rows.first().locator('[data-action="replace-key"]')).toBeVisible();
    await expect(agentsModal).not.toContainText(agent.apiKey);

    // Close modal
    await page.click('#agents-modal .modal-close');
    await expect(agentsModal).toHaveClass(/hidden/);
  });

  // -------------------------------------------------------------------------
  // 12. Modal close via overlay click
  // -------------------------------------------------------------------------

  test('Ticket panel: stays beside the board and lets users switch tickets', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    await apiCreateTicket(url, agent.apiKey, project.id, 'Overlay Test', { column: 'backlog' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'Second panel ticket', { column: 'backlog' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Open modal
    await page.locator('.ticket-card .ticket-title', { hasText: 'Overlay Test' }).click();
    await expect(page.locator('#ticket-modal')).not.toHaveClass(/hidden/);

    const board = await page.locator('#board').boundingBox();
    const panel = await page.locator('#ticket-modal').boundingBox();
    expect(board!.x + board!.width).toBeLessThanOrEqual(panel!.x + 1);
    expect(panel!.y).toBeCloseTo(board!.y, 0);
    await page.locator('.ticket-title', { hasText: 'Second panel ticket' }).click();
    await expect(page.locator('#modal-title')).toHaveText('Second panel ticket');
    await page.locator('#ticket-modal .modal-close').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
    await expect(page.locator('#ticket-modal')).toHaveClass(/hidden/);
  });

  // -------------------------------------------------------------------------
  // 13. Navigation: Overview ↔ Board
  // -------------------------------------------------------------------------

  test('Navigation: can switch between overview and board view', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    await apiCreateTicket(url, agent.apiKey, project.id, 'Nav Test', { column: 'backlog' });

    await login(page, adminKey);

    // Overview is visible initially
    await page.waitForSelector('.overview-table');
    await expect(page.locator('#project-overview')).toBeVisible();

    // Click project → board view
    await page.locator('.overview-project-name', { hasText: projectName }).click();
    await page.waitForSelector('#board:not(.hidden)');
    await expect(page.locator('#board')).toBeVisible();

    // Back label shown
    const backLabel = page.locator('#current-project-name');
    await expect(backLabel).toBeVisible();

    // Click back → overview
    await backLabel.click();
    await page.waitForSelector('.overview-table');
    await expect(page.locator('#project-overview')).toBeVisible();

    // The Aionda logo is also a home button for the project overview
    await page.locator('.overview-project-name', { hasText: projectName }).click();
    await expect(page.locator('#board')).toBeVisible();
    await page.locator('.logo-link').click();
    await expect(page.locator('#project-overview')).toBeVisible();
  });

  test('Routing: project and ticket are reflected in the URL, back button works', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Route Test', { column: 'backlog' });

    await login(page, adminKey);
    await page.waitForSelector('.overview-table');

    // Project click → /projects/:id
    await page.locator('.overview-project-name', { hasText: projectName }).click();
    await page.waitForSelector('#board:not(.hidden)');
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
    await expect(page).toHaveTitle(new RegExp(projectName));

    // Ticket click → /projects/:id/tickets/:ticketId
    await page.locator('.ticket-card .ticket-title', { hasText: 'Route Test' }).click();
    await expect(page.locator('#ticket-modal')).not.toHaveClass(/hidden/);
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/tickets/${ticket.id}$`));

    // Back closes the modal, back again returns to the overview
    await page.goBack();
    await expect(page.locator('#ticket-modal')).toHaveClass(/hidden/);
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
    await page.goBack();
    await expect(page.locator('#project-overview')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);

    // Forward reopens the board
    await page.goForward();
    await expect(page.locator('#board')).toBeVisible();
    await expect(page.locator('#current-project-name')).toContainText(projectName);

    // Closing the modal via × also drops the ticket from the URL
    await page.locator('.ticket-card .ticket-title', { hasText: 'Route Test' }).click();
    await expect(page.locator('#ticket-modal')).not.toHaveClass(/hidden/);
    await page.locator('#ticket-modal .modal-close').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
  });

  test('Routing: deep links open project and ticket directly, unknown ids fall back', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Deep Link', { column: 'backlog' });

    await login(page, adminKey);

    await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
    await expect(page.locator('#ticket-modal')).not.toHaveClass(/hidden/);
    await expect(page.locator('#modal-title')).toContainText('Deep Link');
    await expect(page.locator('#current-project-name')).toContainText(projectName);

    // Closing a deep-linked modal keeps the user on the board
    await page.locator('#ticket-modal .modal-close').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
    await expect(page.locator('#board')).toBeVisible();

    // Unknown ticket → board, unknown project → overview
    await page.goto(`/projects/${project.id}/tickets/does-not-exist`);
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
    await expect(page.locator('#ticket-modal')).toHaveClass(/hidden/);
    await page.goto('/projects/does-not-exist');
    await expect(page.locator('#project-overview')).toBeVisible();
  });

  test('Routing: login redirect returns to the requested deep link', async ({ page }) => {
    await page.goto(`/projects/${project.id}`);
    await expect(page).toHaveURL(/\/login\.html\?next=/);
    await page.fill('#password', adminKey);
    await page.click('.btn-login');
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
    await expect(page.locator('#board')).toBeVisible();
  });

  // -------------------------------------------------------------------------
  // 14. Blocked reason + last-touched on cards
  // -------------------------------------------------------------------------

  test('Card shows blocked reason and last-touched time', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    await apiCreateTicket(url, agent.apiKey, project.id, 'Blocked Ticket', {
      column: 'blocked',
      blocked_reason: 'Waiting for Apple signing',
    });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    const card = page.locator('.ticket-card', { hasText: 'Blocked Ticket' });
    await expect(card.locator('.ticket-blocked')).toContainText('Waiting for Apple signing');
    await expect(card.locator('.ticket-updated')).toContainText(/now|ago|\d/);

    // Modal shows the blocked reason prominently
    await card.locator('.ticket-title').click();
    await expect(page.locator('#modal-blocked')).toContainText('Waiting for Apple signing');
    await expect(page.locator('#modal-updated')).toContainText(/ago|now|\d/);
    await page.click('.modal-close');
  });

  // -------------------------------------------------------------------------
  // 15. Dependencies: badge, arrows, modal list
  // -------------------------------------------------------------------------

  test('Dependency badge shows arrows to dependency tickets', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';

    const dep = await apiCreateTicket(url, agent.apiKey, project.id, 'Base Work', { column: 'in_progress' });
    await apiCreateTicket(url, agent.apiKey, project.id, 'Follow-up Work', {
      column: 'backlog',
      depends_on: [dep.id],
    });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    const card = page.locator('.ticket-card', { hasText: 'Follow-up Work' });
    const badge = card.locator('.ticket-deps');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveClass(/deps-open/);

    // Click badge → SVG arrows appear, dependency card highlighted
    await badge.click();
    await expect(page.locator('#dep-arrows')).not.toHaveClass(/hidden/);
    await expect(page.locator('#dep-arrows path.dep-line')).toHaveCount(1);
    await expect(page.locator('.ticket-card.dep-target', { hasText: 'Base Work' })).toBeVisible();

    // Click elsewhere → arrows disappear
    await page.locator('header').click({ position: { x: 2, y: 2 } });
    await expect(page.locator('#dep-arrows')).toHaveClass(/hidden/);

    // Modal lists the dependency with its column
    await card.locator('.ticket-title').click();
    await expect(page.locator('#modal-deps')).toContainText('Base Work');
    await expect(page.locator('#modal-deps')).toContainText('In Progress');
    await page.click('.modal-close');
  });

  // -------------------------------------------------------------------------
  // 16. Columns editor
  // -------------------------------------------------------------------------

  test('Columns editor adds a new column to the board', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    await apiCreateTicket(url, agent.apiKey, project.id, 'Some Ticket', { column: 'backlog' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    await expect(page.locator('.column')).toHaveCount(9);

    // Open the editor, add a column, save
    await page.click('#edit-columns-btn');
    await expect(page.locator('#columns-modal')).not.toHaveClass(/hidden/);
    await expect(page.locator('.columns-editor-row')).toHaveCount(9);

    await page.click('text=+ Add column');
    await page.locator('.columns-editor-row').last().locator('.columns-editor-title').fill('QA Check');
    await page.click('.btn-save-columns');

    await expect(page.locator('#columns-modal')).toHaveClass(/hidden/);
    await expect(page.locator('.column')).toHaveCount(10);
    await expect(page.locator('[data-column="qa_check"] .column-title')).toHaveText('QA CHECK');
  });

  test('Columns editor refuses to remove a column that still has tickets', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    await apiCreateTicket(url, agent.apiKey, project.id, 'Sticky Ticket', { column: 'in_review' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    await page.click('#edit-columns-btn');
    // Remove the "In Review" row (8th of 9)
    await page.locator('.columns-editor-row').nth(7).locator('.btn-remove-column').click();
    await page.click('.btn-save-columns');

    // Error is shown, modal stays open, board unchanged
    await expect(page.locator('#columns-error')).toBeVisible();
    await expect(page.locator('#columns-error')).toContainText('in_review');
    await expect(page.locator('#columns-modal')).not.toHaveClass(/hidden/);
    await page.click('#columns-modal .modal-close');
    await expect(page.locator('.column')).toHaveCount(9);
  });

  // -------------------------------------------------------------------------
  // 17. Moving a ticket to another project
  // -------------------------------------------------------------------------

  test('Ticket modal: project picker moves the ticket to another project', async ({ page, baseURL }) => {
    const url = baseURL ?? 'http://localhost:3000';
    const otherName = projectName.replace('E2E-', 'E2ETARGET-');
    await apiCreateProject(url, adminKey, otherName, 'Move target');
    await apiCreateTicket(url, agent.apiKey, project.id, 'Travelling Ticket', { column: 'in_progress' });

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    await page.locator('.ticket-card .ticket-title', { hasText: 'Travelling Ticket' }).click();
    const picker = page.locator('#modal-project-select');
    await expect(picker).toBeVisible();
    await expect(picker.locator('option', { hasText: otherName })).toHaveCount(1);

    // Confirm the move
    page.once('dialog', (dialog) => void dialog.accept());
    await picker.selectOption({ label: otherName });

    // Modal closes and the ticket is gone from this board ...
    await expect(page.locator('#ticket-modal')).toHaveClass(/hidden/);
    await expect(page.locator('.ticket-card .ticket-title', { hasText: 'Travelling Ticket' })).toHaveCount(0);

    // ... and shows up in the target project's first column
    await navigateToProject(page, otherName);
    await expect(
      page.locator('[data-column="concept_backlog"] .ticket-title', { hasText: 'Travelling Ticket' }),
    ).toHaveCount(1);
  });

  // -------------------------------------------------------------------------
  // 18. No JS console errors during full workflow
  // -------------------------------------------------------------------------

  test('Full workflow: create → view → close → reopen → comment → history – no JS errors', async ({
    page,
    baseURL,
  }) => {
    const url = baseURL ?? 'http://localhost:3000';

    // Create a ticket with a comment
    const ticket = await apiCreateTicket(url, agent.apiKey, project.id, 'Full Workflow Ticket', {
      column: 'rework',
      description: '# Workflow Test\n\n- Step one\n- Step two',
    });
    await apiAddComment(url, agent.apiKey, project.id, ticket.id, 'Initial comment');

    await login(page, adminKey);
    await navigateToProject(page, projectName);

    // Ticket visible in ready column
    await expect(page.locator('[data-column="rework"] .ticket-title')).toHaveText('Full Workflow Ticket');

    // Open modal, check content
    await page.locator('.ticket-card .ticket-title', { hasText: 'Full Workflow Ticket' }).click();
    await expect(page.locator('#modal-title')).toHaveText('Full Workflow Ticket');
    await expect(page.locator('#modal-column-badge')).toContainText('Rework');
    await expect(page.locator('.modal-comment-body').first()).toBeVisible();

    // Switch to history tab
    await page.click('.modal-tab[data-tab="history"]');
    await expect(page.locator('#tab-history')).not.toHaveClass(/hidden/);

    // Switch back to comments
    await page.click('.modal-tab[data-tab="comments"]');
    await expect(page.locator('#tab-comments')).not.toHaveClass(/hidden/);

    // Close modal
    await page.click('.modal-close');
    await expect(page.locator('#ticket-modal')).toHaveClass(/hidden/);

    // Close the ticket
    await page.click('[data-column="rework"] .btn-close');
    await expect(page.locator('[data-column="done"] .ticket-card')).toHaveCount(1, { timeout: 5000 });

    // Reopen the ticket
    await page.click('[data-column="done"] .btn-open');
    await expect(page.locator('[data-column="rework"] .ticket-card')).toHaveCount(1, { timeout: 5000 });

    // Open agents modal
    await page.click('#agent-count');
    await expect(page.locator('#agents-modal')).not.toHaveClass(/hidden/);
    await page.click('#agents-modal .modal-close');

    // Toggle audit log
    await page.click('#audit-toggle');
    await expect(page.locator('#audit-list')).not.toHaveClass(/hidden/);
    await page.click('#audit-toggle');
    await expect(page.locator('#audit-list')).toHaveClass(/hidden/);

    // Navigate back to overview
    await page.locator('#current-project-name').click();
    await page.waitForSelector('.overview-table');

    // The afterEach hook will assert zero JS console errors
  });
});
