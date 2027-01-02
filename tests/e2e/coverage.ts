import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';

/** Same order as the client: its own pages first, then those of the board. */
const FILES = ['client/public', 'public'];

function fileOf(url: string, source: string): string | undefined {
  const { pathname } = new URL(url);
  for (const directory of FILES) {
    const file = path.posix.join(directory, pathname);
    try {
      if (readFileSync(file, 'utf8') === source) return file;
    } catch { /* not in this directory */ }
  }
  if (pathname.startsWith('/vendor/')) return undefined;
  throw new Error(`Coverage: ${url} is none of our files`);
}

/** Records what runs in every page of this browser, whichever way a test opens it. */
export function recordBrowser(browser: Browser, directory: string): () => Promise<void> {
  const recorded = new Set<Page>();

  const save = async (page: Page): Promise<void> => {
    if (!recorded.delete(page) || page.isClosed()) return;
    // A page that no longer answers must not stop the tests. What ran in it then does not count
    const answer = await Promise.race([page.coverage.stopJSCoverage(), new Promise<undefined>((resolve) => { setTimeout(resolve, 10_000, undefined).unref(); })]).catch(() => undefined);
    if (answer === undefined) { console.warn(`Coverage: no answer from ${page.url()}`); return; }
    const entries = answer.flatMap(({ url, source, functions }) => {
      const file = url.startsWith('http') && source !== undefined ? fileOf(url, source) : undefined;
      return file === undefined ? [] : [{ file, code: source, functions }];
    });
    writeFileSync(path.join(directory, `browser-${randomUUID()}.json`), JSON.stringify(entries));
  };

  const watch = (context: BrowserContext): BrowserContext => {
    const newPage = context.newPage.bind(context);
    const closeContext = context.close.bind(context);
    context.newPage = async (): Promise<Page> => {
      const page = await newPage();
      await page.coverage.startJSCoverage({ resetOnNavigation: false });
      recorded.add(page);
      const closePage = page.close.bind(page);
      page.close = async (options): Promise<void> => { await save(page); await closePage(options); };
      return page;
    };
    context.close = async (options): Promise<void> => {
      for (const page of context.pages()) await save(page);
      await closeContext(options);
    };
    return context;
  };

  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options): Promise<BrowserContext> => watch(await newContext(options));
  return async () => { for (const page of [...recorded]) await save(page); };
}
