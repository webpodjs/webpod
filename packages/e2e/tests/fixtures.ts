import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, type BrowserContext, type Page } from '@playwright/test';

export type Probe = Record<string, unknown> & { sdk: Record<string, boolean> | null };

// Pages run in a persistent profile by default. Playwright's default contexts
// are ephemeral, and WebKit's ephemeral data store rejects OPFS writes
// (UnknownError), like Safari Private Browsing; real users run persistent
// profiles. Tests that want ephemeral behaviour use `ephemeralPage`.
export const test = base.extend<{ ephemeralPage: Page }>({
  context: async ({ playwright, browserName, contextOptions }, use) => {
    const dir = await mkdtemp(join(tmpdir(), `webpod-e2e-${browserName}-`));
    const context: BrowserContext = await playwright[browserName].launchPersistentContext(dir, {
      ...contextOptions,
      headless: true,
    });
    await use(context);
    await context.close();
    await rm(dir, { recursive: true, force: true });
  },
  page: async ({ context }, use) => {
    await use(context.pages()[0] ?? (await context.newPage()));
  },
  ephemeralPage: async ({ browser, contextOptions }, use) => {
    const context = await browser.newContext(contextOptions);
    await use(await context.newPage());
    await context.close();
  },
});

export { expect } from '@playwright/test';

export async function runProbe(page: Page, path: string): Promise<Probe> {
  await page.goto(path);
  return page.evaluate(() => (window as unknown as { __webpodProbe: Promise<Probe> }).__webpodProbe);
}

/** Waits for a value that is only set after one or more reloads (coi-sw). */
export async function waitAcrossReloads<T>(page: Page, fn: () => T, timeoutMs = 15000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await page.waitForFunction(fn, null, { timeout: Math.max(1, deadline - Date.now()) });
      return (await handle.jsonValue()) as T;
    } catch (err) {
      if (Date.now() >= deadline || !/context was destroyed|navigation|Target closed/i.test(String(err))) throw err;
    }
  }
}
