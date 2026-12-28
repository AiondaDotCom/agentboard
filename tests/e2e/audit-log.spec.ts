import { test, expect } from '@playwright/test';
import Database from 'better-sqlite3';
import path from 'node:path';

function adminKey(): string {
  const db = new Database(path.resolve(process.env['DB_PATH'] ?? 'agentboard-e2e.db'), { readonly: true });
  const { value } = db.prepare("SELECT value FROM settings WHERE key = 'admin_api_key'").get() as { value: string };
  db.close();
  return value;
}

for (const width of [390, 1280]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`audit rows line up with a short, a long and no agent name (${String(width)}px, ${colorScheme})`, async ({ page, request }, testInfo) => {
      const key = adminKey();
      const admin = { 'X-Admin-Key': key };
      // Agent names are unique, a taken one gets no key
      const run = String(Date.now());
      const name = `Audit ${run}`;
      const SHORT = `Max ${run.slice(-4)}`;
      const LONG = `Claude Opus Prüfung der Spaltenanweisungen für iPhone und iPad ${run}`;
      const { id } = await (await request.post('/api/projects', { headers: admin, data: { name } })).json() as { id: string };
      const columns = [{ id: 'todo', title: 'To do' }, { id: 'done', title: 'Done' }];
      const agentIds: string[] = [];
      for (const agentName of [SHORT, LONG, null]) {
        let headers: Record<string, string> = admin;
        if (agentName !== null) {
          const agent = await (await request.post('/api/agents', { headers: admin, data: { name: agentName } })).json() as { id: string; apiKey: string };
          agentIds.push(agent.id);
          headers = { 'X-Api-Key': agent.apiKey };
        }
        expect((await request.put(`/api/projects/${id}/columns`, { headers, data: { columns } })).status()).toBe(200);
      }

      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      await page.addInitScript(() => { localStorage.setItem('agentboard.language', 'en'); });
      await page.request.post('/api/auth/login', { data: { key } });
      await page.goto(`/projects/${id}`);
      await expect(page.locator('.column')).toHaveCount(2);
      await page.locator('#audit-toggle').click();
      const rows = page.locator('.audit-item', { hasText: `project '${name}'` }).filter({ has: page.locator('.audit-method.UPDATE') });
      await expect(rows).toHaveCount(3);
      await page.waitForLoadState('networkidle');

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
      for (const agentId of agentIds) await request.delete(`/api/agents/${agentId}`, { headers: admin });
    });
  }
}
