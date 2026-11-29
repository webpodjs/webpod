import { mkdir, writeFile } from 'node:fs/promises';
import type { Page, TestInfo } from '@playwright/test';

export type Check = Record<string, any>;
export type EgressRun = { context: string; userAgent: string; crossOriginIsolated: boolean; checks: Record<string, Check> };
export const CONTEXTS = ['window', 'worker'] as const;

/** Runs fixtures/egress.html for one context and records the raw result. */
export async function runEgress(page: Page, testInfo: TestInfo, context: (typeof CONTEXTS)[number], only: string[]): Promise<Record<string, Check>> {
  await page.goto(`/egress.html?context=${context}&only=${only.join(',')}`);
  const result = await page.evaluate(() => (window as unknown as { __webpodEgress: Promise<Record<string, EgressRun>> }).__webpodEgress);
  const run = result[context];
  const label = testInfo.project.name + (process.env.WEBPOD_PROBE_SUFFIX ?? '');
  const dir = 'test-results/egress';
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/${label}-${context}-${testInfo.titlePath.at(-1)!.replace(/\W+/g, '_')}.json`, JSON.stringify({ browser: label, ...run }, null, 2));
  await testInfo.attach(`egress-${context}.json`, { body: JSON.stringify(run, null, 2), contentType: 'application/json' });
  for (const [name, check] of Object.entries(run.checks)) {
    if (check.error) throw new Error(`${name} (${context}): ${check.error.name}: ${check.error.message}`);
  }
  return run.checks;
}
