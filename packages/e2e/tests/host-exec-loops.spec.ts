import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

// host-exec's cases of a thousand processes in a row (loop: wasi-loop-wasix and wasi-loop-preview1, whose 9P
// sessions and rings each process releases) through the SDK, as host-exec.spec.ts runs the others
// (fixtures/sdk-host-exec, &loops=1): a spec of their own, with a time of their own (about two minutes in Chromium on
// four cores), so that host-exec.spec.ts keeps its room.
const built = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
type Case = { name: string; code?: number; stdout?: string; loop?: boolean; notIn?: string[] };
type Result = { name: string; code: number | null; signal: string | null; stdout: string; stderr: string; runner: string; ms: number };

test('hostExec runs a thousand short processes in a row through the SDK, a WASIX program and a preview1 one', async ({ page, browserName }) => {
  test.skip(!built, 'packages/host-exec/dist is not built');
  test.setTimeout(20 * 60_000);
  await page.goto('/sdk-host-exec/index.html?loops=1');
  const r = await page.evaluate(() => (window as unknown as { __hostExec: Promise<Record<string, any>> }).__hostExec);
  expect(r.error).toBeUndefined();
  const { cases } = (await import('../../host-exec/test/cases.js')) as { cases: Case[] };
  const loops = cases.filter((x) => x.loop && !(x.notIn ?? []).includes(browserName));
  expect(loops.length).toBeGreaterThan(0);
  const failures: string[] = [];
  for (const c of loops) {
    const x = (r.results as Result[]).find((y) => y.name === c.name);
    if (!x) {
      failures.push(`${c.name}: no result`);
      continue;
    }
    if (x.runner !== 'host') failures.push(`${c.name}: runner ${x.runner}`);
    if (x.code !== (c.code ?? 0)) failures.push(`${c.name}: exit ${x.code} (${x.signal}), expected ${c.code ?? 0}: ${x.stderr.slice(0, 300)}`);
    if (c.stdout !== undefined && x.stdout !== c.stdout) failures.push(`${c.name}: stdout ${JSON.stringify(x.stdout)}, expected ${JSON.stringify(c.stdout)}`);
    if ((c.code ?? 0) === 0 && x.stderr !== '') failures.push(`${c.name}: stderr ${JSON.stringify(x.stderr.slice(0, 300))}`);
  }
  expect(failures).toEqual([]);
  console.log(`[${browserName}] ${(r.results as Result[]).map((x) => x.name + ' ' + x.ms + ' ms').join(', ')}`);
});
