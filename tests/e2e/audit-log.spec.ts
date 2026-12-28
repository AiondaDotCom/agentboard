import { test, expect, type Page } from './test.js';
import Database from 'better-sqlite3';
import path from 'node:path';

function adminKey(): string {
  const db = new Database(path.resolve(process.env['DB_PATH'] ?? 'agentboard-e2e.db'), { readonly: true });
  const { value } = db.prepare("SELECT value FROM settings WHERE key = 'admin_api_key'").get() as { value: string };
  db.close();
  return value;
}

const SHORT = 'Max';
const LONG = 'Claude Opus Prüfung der Spaltenanweisungen für iPhone und iPad';
const PROJECT = {
  id: 'audit-view', name: 'Audit view', description: '', createdAt: '2026-01-01T00:00:00.000Z',
  columns: [{ id: 'todo', title: 'To do' }, { id: 'done', title: 'Done' }],
};
const AGENTS = [SHORT, LONG].map((name, i) => ({ id: `agent-${String(i)}`, name, createdAt: PROJECT.createdAt }));
// Newest first, each change as its HTTP request and its business entry
const ENTRIES = [null, 'agent-1', 'agent-0'].flatMap((agentId, i) => [
  { method: 'PUT', path: `/api/projects/${PROJECT.id}/columns`, requestBody: '{}' },
  { method: 'UPDATE', path: `project '${PROJECT.name}'`, requestBody: JSON.stringify({ changedInstructions: [{ column: 'todo', oldValue: 'Old text. '.repeat(40), newValue: 'New text.' }].slice(i === 2 ? 0 : 1) }) },
].map((entry) => ({ ...entry, id: `${entry.method}-${String(i)}`, agentId, statusCode: 200, timestamp: new Date().toISOString() })));

/** Fixed answers, so that no other request adds entries to the view. */
async function mockBoard(page: Page): Promise<void> {
  const answers: Record<string, unknown> = {
    '/api/agents': AGENTS,
    '/api/audit': ENTRIES,
    [`/api/projects/${PROJECT.id}`]: PROJECT,
    [`/api/projects/${PROJECT.id}/tickets`]: { data: [], total: 0, page: 1, per_page: 100, total_pages: 0 },
    [`/api/projects/${PROJECT.id}/activity`]: [],
  };
  for (const [pathname, json] of Object.entries(answers)) {
    await page.route((url) => url.pathname === pathname, (route) => route.fulfill({ json }));
  }
  await page.routeWebSocket('**/graphql', () => { /* no live entries */ });
}

for (const width of [390, 1280]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`audit rows line up with a short, a long and no agent name (${String(width)}px, ${colorScheme})`, async ({ page }, testInfo) => {
      await mockBoard(page);
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      await page.addInitScript(() => { localStorage.setItem('agentboard.language', 'en'); });
      await page.request.post('/api/auth/login', { data: { key: adminKey() } });
      await page.goto(`/projects/${PROJECT.id}`);
      await expect(page.locator('.column')).toHaveCount(2);
      await page.locator('#audit-toggle').click();
      const rows = page.locator('.audit-item', { has: page.locator('.audit-method.UPDATE') });
      await expect(rows).toHaveCount(3);

      // Newest first
      const names = rows.locator('.audit-agent');
      await expect(names).toHaveText(['system', LONG, SHORT]);
      expect(await names.evaluateAll((els) => els.map((el) => (el as HTMLElement).title))).toEqual(['system', LONG, SHORT]);

      const boxes = await rows.evaluateAll((els) => els.map((row) => {
        const agent = row.querySelector('.audit-agent')!;
        const [a, p] = [agent.getBoundingClientRect(), row.querySelector('.audit-path')!.getBoundingClientRect()];
        return { nameLeft: a.left, nameRight: a.right, nameHeight: a.height, nameBottom: a.bottom, pathLeft: p.left, pathTop: p.top, cut: agent.scrollWidth > agent.clientWidth };
      }));
      for (const key of ['nameLeft', 'pathLeft', 'nameHeight'] as const) {
        expect(new Set(boxes.map((b) => b[key])).size, key).toBe(1);
      }
      for (const b of boxes) expect(b.nameRight <= b.pathLeft || b.nameBottom <= b.pathTop).toBe(true);
      expect(boxes.map((b) => b.cut)).toEqual([false, true, false]);
      // Status codes of the plain requests share the edge of the names
      const statusLeft = await page.locator('.audit-status').first().evaluate((el) => el.getBoundingClientRect().left);
      expect(statusLeft).toBe(boxes[0]!.nameLeft);

      await rows.first().evaluate((el) => { el.scrollIntoView({ block: 'start' }); window.scrollTo(0, document.body.scrollHeight); });
      await page.screenshot({ path: testInfo.outputPath(`audit-${String(width)}-${colorScheme}.png`) });
    });
  }
}
