import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import Database from 'better-sqlite3';
import path from 'node:path';

const HTML = '<img src="x" onerror="window.pwned=1"><b>bold</b>\n</textarea><script>window.pwned=1</script>';
const COLUMNS = [
  { id: 'todo', title: 'To do', instruction: HTML },
  { id: 'doing', title: 'Doing', instruction: 'Stored text' },
  { id: 'end', title: 'End' },
];

interface Project { id: string; columns: { id: string; title: string; instruction?: string }[] }

function adminKey(): string {
  const db = new Database(path.resolve(process.env['DB_PATH'] ?? 'agentboard-e2e.db'), { readonly: true });
  const { value } = db.prepare("SELECT value FROM settings WHERE key = 'admin_api_key'").get() as { value: string };
  db.close();
  return value;
}

async function openBoard(page: Page, request: APIRequestContext, columns?: Project['columns'], language = 'en'): Promise<Project> {
  const key = adminKey();
  const data = { name: `Instructions ${String(Date.now())}`, columns };
  const project = await (await request.post('/api/projects', { headers: { 'X-Admin-Key': key }, data })).json() as Project;
  await page.addInitScript((value) => { localStorage.setItem('agentboard.language', value); }, language);
  await page.request.post('/api/auth/login', { data: { key } });
  await page.goto(`/projects/${project.id}`);
  await expect(page.locator('.column')).toHaveCount(project.columns.length);
  return project;
}

/** Reads the columns with the signed-in session, as the server stores them. */
async function storedColumns(page: Page, project: Project): Promise<Project['columns']> {
  return (await (await page.request.get(`/api/projects/${project.id}`)).json() as Project).columns;
}

test('an instruction is shown as text, never as HTML, in the dialog and the editor', async ({ page, request }) => {
  await openBoard(page, request, COLUMNS);
  await expect(page.locator('[data-column="end"] .column-info')).toHaveCount(0);

  await page.locator('[data-column="todo"] .column-info').click();
  await expect(page.locator('#instruction-text')).toHaveText(HTML);
  expect(await page.locator('#instruction-text').evaluate((el) => el.childElementCount)).toBe(0);
  await page.locator('[data-action="close-instruction"]').click();

  await page.locator('#edit-columns-btn').click();
  await expect(page.locator('.columns-editor-row textarea').first()).toHaveValue(HTML);
  await expect(page.locator('.columns-editor-row img, .columns-editor-row script')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
});

test('the dialog works with keyboard and has an accessible name', async ({ page, request }) => {
  await openBoard(page, request, COLUMNS);
  const button = page.getByRole('button', { name: 'Instruction for AI agents: Doing' });
  await button.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Instruction for AI agents Doing' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription('Stored text');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
});

test('the editor changes, deletes and adds instructions and keeps untouched ones', async ({ page, request }) => {
  const project = await openBoard(page, request, COLUMNS);
  await page.locator('#edit-columns-btn').click();

  // An agent changes a text while the editor is open: it must survive the save.
  await page.request.put(`/api/projects/${project.id}/columns`, {
    data: { columns: COLUMNS.map((c) => (c.id === 'doing' ? { ...c, instruction: 'Changed by an agent' } : c)) },
  });
  const field = (name: string): ReturnType<Page['locator']> =>
    page.getByRole('group', { name, exact: true }).getByLabel('Instruction for AI agents');
  await field('To do').fill('');
  await field('End').fill('First line\nSecond line');
  await page.locator('[data-action="add-column"]').click();
  await page.locator('.columns-editor-title').last().fill('Archive');
  await page.locator('.columns-editor-row textarea').last().fill('Leave it.');
  await page.locator('[data-action="save-columns"]').click();
  await expect(page.locator('#columns-modal')).toBeHidden();

  expect(await storedColumns(page, project)).toEqual([
    { id: 'todo', title: 'To do' },
    { id: 'doing', title: 'Doing', instruction: 'Changed by an agent' },
    { id: 'end', title: 'End', instruction: 'First line\nSecond line' },
    { id: 'archive', title: 'Archive', instruction: 'Leave it.' },
  ]);
  await expect(page.locator('[data-column="todo"] .column-info')).toHaveCount(0);
  await page.locator('[data-column="end"] .column-info').click();
  await expect(page.locator('#instruction-text')).toHaveText('First line\nSecond line');
});

test('default titles and instructions are translated, saving them unchanged stores nothing new', async ({ page, request }) => {
  const project = await openBoard(page, request, undefined, 'de');
  await expect(page.locator('.column-title')).toHaveText([
    'FACHLICHES BACKLOG', 'FACHLICHE PRÜFUNG', 'FACHLICHE NACHARBEIT', 'TECHNISCHES BACKLOG', 'BLOCKIERT', 'IN ARBEIT', 'NACHARBEIT', 'IN PRÜFUNG', 'ERLEDIGT',
  ]);
  await page.getByRole('button', { name: 'Anweisung für KI-Agenten: Fachliches Backlog' }).click();
  await expect(page.locator('#instruction-text')).toContainText('Ablauf klären, bevor Code entsteht.');
  await page.keyboard.press('Escape');

  await page.locator('#edit-columns-btn').click();
  await expect(page.locator('.columns-editor-title').first()).toHaveValue('Fachliches Backlog');
  await expect(page.locator('.columns-editor-row textarea').first()).toHaveValue(/Ablauf klären/);
  await page.locator('[data-action="save-columns"]').click();
  await expect(page.locator('#columns-modal')).toBeHidden();
  expect(await storedColumns(page, project)).toEqual(project.columns);
});
