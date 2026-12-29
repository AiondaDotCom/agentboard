import { test, expect, type APIRequestContext, type Page } from './test.js';
import { ADMIN_KEY } from './admin-key.js';

const admin = { 'X-Admin-Key': ADMIN_KEY };
const uid = (): string => `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;

/** With a single project the start page is its board. Two of them make it the overview. */
async function showOverview(request: APIRequestContext): Promise<void> {
  for (const number of [1, 2]) expect((await request.post('/api/projects', { headers: admin, data: { name: `Overview ${String(number)} ${uid()}` } })).status()).toBe(201);
}

async function login(page: Page, key = ADMIN_KEY): Promise<void> {
  await page.goto('/login.html');
  await page.locator('#password').fill(key);
  await page.locator('.btn-login').click();
  await expect(page.locator('#loading-screen')).toBeHidden();
  // A single project opens directly, several show the overview
  await expect(page.locator('#board, #project-overview').filter({ visible: true })).toHaveCount(1);
}

test('a person adds, removes and reactivates an agent; each key is shown once', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page);
  await page.locator('#agent-count').click();
  const name = `Agent <b>${uid()}</b>`;
  await page.locator('#new-agent-name').fill(name);
  await page.locator('#new-agent-form button').click();
  const shown = page.locator('#new-agent-key-value');
  await expect(shown).toHaveText(/^ab-/);
  const first = await shown.textContent() ?? '';
  const works = async (key: string): Promise<number> => (await request.get('/api/projects', { headers: { 'X-Api-Key': key } })).status();
  expect(await works(first)).toBe(200);

  await page.locator('#agents-modal .modal-close').click();
  await expect(shown).toHaveText('');
  await page.locator('#agent-count').click();
  await expect(page.locator('#new-agent-key')).toBeHidden();

  // The same name again is refused with an explanation
  await page.locator('#new-agent-name').fill(name);
  await page.locator('#new-agent-form button').click();
  await expect(page.locator('#agents-error')).toBeVisible();

  const row = page.locator('.agent-row', { hasText: name });
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await row.locator('[data-action="remove"]').click();
  await expect(row.locator('[data-action="reactivate"]')).toBeVisible();
  expect(await works(first)).toBe(401);

  await row.locator('[data-action="reactivate"]').click();
  await expect(shown).toHaveText(/^ab-/);
  expect(await works(await shown.textContent() ?? '')).toBe(200);
  expect(await works(first)).toBe(401);
  expect(errors).toEqual([]);
});

test('deleted tickets and projects can be viewed, restored and removed for good', async ({ page, request }) => {
  await showOverview(request);
  const name = `Trash ${uid()}`;
  const project = await (await request.post('/api/projects', { headers: admin, data: { name } })).json() as { id: string };
  const agent = await (await request.post('/api/agents', { headers: admin, data: { name: `trash-${uid()}` } })).json() as { apiKey: string };
  const headers = { 'X-Api-Key': agent.apiKey };
  const url = `/api/projects/${project.id}/tickets`;
  const ticket = await (await request.post(url, { headers, data: { title: 'Deleted ticket', description: '**Text** <img src=x onerror="window.pwned=1">' } })).json() as { id: string };
  await request.post(`${url}/${ticket.id}/comments`, { headers, data: { body: 'A comment' } });
  const remove = async (): Promise<void> => { expect((await request.delete(`${url}/${ticket.id}`, { headers })).status()).toBe(204); };
  await remove();

  await login(page);
  await page.goto(`/projects/${project.id}`);
  await page.locator('#show-trash').click();
  const row = page.locator('.trash-row', { hasText: ticket.id });
  await row.locator('[data-action="view"]').click();
  await expect(row.locator('.trash-content')).toContainText('A comment');
  await expect(row.locator('.trash-content strong').first()).toHaveText('Text');
  await row.locator('[data-action="restore"]').click();
  await expect(row).toHaveCount(0);
  await page.locator('#trash-modal .modal-close').click();
  await expect(page.locator('.ticket-card', { hasText: 'Deleted ticket' })).toBeVisible();

  await remove();
  await page.locator('#show-trash').click();
  await row.locator('[data-action="purge"]').click();
  await page.locator('#purge-admin-key').fill('wrong key');
  await page.locator('#purge-form [type="submit"]').click();
  await expect(page.locator('#purge-error')).toBeVisible();
  await page.locator('#purge-admin-key').fill(ADMIN_KEY);
  await page.locator('#purge-form [type="submit"]').click();
  await expect(page.locator('#purge-dialog')).toBeHidden();
  await expect(row).toHaveCount(0);
  await page.locator('#trash-modal .modal-close').click();

  expect((await request.delete(`/api/projects/${project.id}`, { headers })).status()).toBe(204);
  await page.goto('/');
  await page.locator('#show-trash').click();
  const projectRow = page.locator('.trash-row', { hasText: project.id });
  await projectRow.locator('[data-action="restore"]').click();
  await expect(projectRow).toHaveCount(0);
  await page.locator('#trash-modal .modal-close').click();
  await expect(page.locator(`tr[data-project-id="${project.id}"]`)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
});

test('signing out in one tab sends the other tab to the login page', async ({ page, context, request }) => {
  await showOverview(request);
  await login(page);
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.locator('#project-overview')).toBeVisible();
  await expect(other.locator('#loading-screen')).toBeHidden();
  await page.locator('#logout-btn').click();
  await expect(other).toHaveURL(/login\.html/);
});

test('the admin key dialog explains why a key from the environment cannot be changed here', async ({ page }) => {
  await login(page);
  await page.locator('#settings-toggle').click();
  await page.locator('#change-admin-key').click();
  await expect(page.locator('#admin-key-new')).toHaveText(/^admin-[0-9a-f]{64}$/);
  await page.locator('#admin-key-current').fill(ADMIN_KEY);
  await page.locator('#admin-key-form input[required][type="checkbox"]').check();
  await page.locator('#admin-key-form [type="submit"]').click();
  await expect(page.locator('#admin-key-error')).toContainText('ADMIN_API_KEY');
  await page.keyboard.press('Escape');
  await expect(page.locator('#admin-key-new')).toHaveText('');
});

test('the arrow of a dropdown keeps its distance to the edge, also under the mouse', async ({ page }, info) => {
  const check = async (selector: string): Promise<void> => {
    const field = page.locator(selector);
    for (const act of [(): Promise<void> => page.mouse.move(0, 0), (): Promise<void> => field.hover(), (): Promise<void> => field.focus()]) {
      await act();
      await expect(field).toHaveCSS('background-image', /svg/);
      await expect(field).toHaveCSS('background-position', /calc\(100% - 14px\) 50%|right 14px/);
      await expect(field).toHaveCSS('padding-right', '36px');
    }
  };
  await page.goto('/login.html');
  await check('#login-language');
  await login(page);
  await page.locator('#settings-toggle').click();
  await check('#ui-language');
  await check('#ui-theme');
  await page.locator('#ui-language').hover();
  await page.locator('#settings-dialog').screenshot({ path: info.outputPath('settings.png') });
});

test('a project says in the chosen language that it is not encrypted, and can be renamed', async ({ page, request }, info) => {
  await showOverview(request);
  await page.addInitScript(() => { localStorage.setItem('agentboard.language', 'de'); });
  const name = `Tag ${uid()}`;
  const { id } = await (await request.post('/api/projects', { headers: admin, data: { name, description: 'About' } })).json() as { id: string };
  await login(page);
  const row = page.locator(`#overview-tbody tr[data-project-id="${id}"]`);
  await expect(row.locator('.overview-project-name')).toHaveText(`${name} Unverschlüsselt`);
  await page.screenshot({ path: info.outputPath('overview.png') });
  await row.click();
  await expect(page.locator('.board-project-title')).toHaveText(name);
  await expect(page.locator('.board-project-heading .encryption-tag')).toHaveText('Unverschlüsselt');
  await page.locator('.board-project-rename').click();
  await expect(page.locator('#rename-name')).toHaveValue(name);
  await page.locator('#rename-name').fill(`${name} <b>neu</b>`);
  await page.screenshot({ path: info.outputPath('rename.png') });
  await page.locator('#rename-form [type=submit]').click();
  await expect(page.locator('#rename-dialog')).toBeHidden();
  await expect(page.locator('.board-project-title')).toHaveText(`${name} <b>neu</b>`);
  await expect(page.locator('#current-project-name')).toContainText('<b>neu</b>');
  await page.screenshot({ path: info.outputPath('board.png') });
  expect(await (await request.get(`/api/projects/${id}`, { headers: admin })).json()).toMatchObject({ name: `${name} <b>neu</b>` });
});

test('the login page says which key it wants and what to do without it', async ({ page }, info) => {
  await page.goto('/login.html');
  for (const [language, words] of [['en', 'not the password that protects'], ['de', 'nicht das Passwort']] as const) {
    await page.locator('#login-language').selectOption(language);
    await page.locator('.key-help').evaluate((details) => { (details as HTMLDetailsElement).open = true; });
    await expect(page.locator('.key-help')).toContainText('npm run keys -- reset admin');
    await expect(page.locator('.key-help')).toContainText(words);
    for (const [width, colorScheme] of [[390, 'light'], [1280, 'dark']] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`login-${language}-${String(width)}.png`) });
    }
  }
});

for (const [colorScheme, width] of [['light', 390], ['dark', 390], ['light', 1280], ['dark', 1280]] as const) {
  test(`dialogs fit the window: ${colorScheme}, ${String(width)} px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme });
    await login(page);
    const check = async (selector: string, name: string): Promise<void> => {
      await expect(page.locator(selector)).toBeVisible();
      const overflow = await page.locator(selector).evaluate((el) => {
        const { left, right } = el.getBoundingClientRect();
        return el.scrollWidth > el.clientWidth + 1 || left < 0 || right > innerWidth;
      });
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
      expect(overflow).toBe(false);
    };
    await page.locator('#agent-count').click();
    await page.locator('#new-agent-name').fill(`Size ${uid()}`);
    await page.locator('#new-agent-form button').click();
    await expect(page.locator('#new-agent-key')).toBeVisible();
    await check('#agents-modal .modal', 'agents');
    await page.locator('#agents-modal .modal-close').click();
    await page.locator('#show-trash').click();
    await check('#trash-modal .modal', 'trash');
    await page.locator('#trash-modal .modal-close').click();
    await page.locator('#settings-toggle').click();
    await page.locator('#change-admin-key').click();
    await check('#admin-key-dialog', 'admin-key');
  });
}
