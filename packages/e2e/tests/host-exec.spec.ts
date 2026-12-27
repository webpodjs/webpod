import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: the SDK's hostExec controller drives @webpodjs/host-exec's node Worker (fixtures/sdk-host-exec): host-exec's
// cases (packages/host-exec/test/cases.js) through pod.spawn, the pool, cold starts, maxProcesses, routing.
// Needs packages/host-exec/dist (npm run build -w @webpodjs/host-exec; skipped without it) and the SDK's dist.
const built = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
type Case = { name: string; code?: number; stdout?: string; stdoutOr?: string[]; stderr?: RegExp; shim?: unknown; fallback?: unknown; missingAssets?: string[]; notIn?: string[]; podCa?: boolean; loop?: boolean; trees?: unknown; guestPty?: boolean; ipcOut?: unknown[]; internals?: boolean };
type Result = { name: string; code: number | null; signal: string | null; stdout: string; stderr: string; runner: string; ms: number; ipc?: unknown[] };

test('hostExec runs node on the host through the SDK', async ({ page, browserName }) => {
  test.skip(!built, 'packages/host-exec/dist is not built');
  // host-exec's cases one after the other (about 4 minutes in Firefox for 400 of them)
  test.setTimeout(10 * 60_000);
  // WEBPOD_E2E_HOST_EXEC_QUERY: e.g. sources=0 (each Worker fetches node-lib.json), for A/B.
  await page.goto('/sdk-host-exec/index.html?' + (process.env.WEBPOD_E2E_HOST_EXEC_QUERY ?? ''));
  const r = await page.evaluate(() => (window as unknown as { __hostExec: Promise<Record<string, any>> }).__hostExec);
  expect(r.error).toBeUndefined();
  expect(r.status).toEqual({ node: 'on', runners: ['node'] });
  const { cases } = (await import('../../host-exec/test/cases.js')) as { cases: Case[] };
  const failures: string[] = [];
  // As the fixture: the guest shim's cases, the runtime fallbacks and the missing files are the harness's (host-exec's
  // run.mjs), and so are the harness's pod CA (podCa), a case's added trees (trees: a pod of their own there) and its
  // stand-in for a guest's terminal (guestPty), and a case with --expose-internals (internals: pod.spawn's routes run such
  // a node in the guest); the loops have a spec of their own (host-exec-loops.spec.ts); a case's notIn are browsers it
  // does not hold in (run.mjs skips them too).
  for (const c of cases.filter((x) => !x.shim && !x.fallback && !x.missingAssets && !x.podCa && !x.trees && !x.guestPty && !x.internals && !x.loop && !(x.notIn ?? []).includes(browserName))) {
    const x = (r.results as Result[]).find((y) => y.name === c.name);
    if (!x) {
      failures.push(`${c.name}: no result`);
      continue;
    }
    if (x.runner !== 'host') failures.push(`${c.name}: runner ${x.runner}`);
    if (x.code !== (c.code ?? 0)) failures.push(`${c.name}: exit ${x.code} (${x.signal}), expected ${c.code ?? 0}: ${x.stderr.slice(0, 300)}`);
    // os-cpus: the harness's 3 CPUs are min(cores, 3) here (the fixture's maxThreads).
    const stdout = c.name === 'os-cpus' ? c.stdout?.replace(/\b3\b/g, String(Math.min(r.cores, 3))) : c.stdout;
    if (stdout !== undefined && x.stdout !== stdout && !c.stdoutOr?.includes(x.stdout)) failures.push(`${c.name}: stdout ${JSON.stringify(x.stdout)}, expected ${JSON.stringify(stdout)}`);
    if (c.stderr ? !c.stderr.test(x.stderr) : (c.code ?? 0) === 0 && x.stderr !== '') failures.push(`${c.name}: stderr ${JSON.stringify(x.stderr.slice(0, 300))}`);
    if (c.ipcOut !== undefined && JSON.stringify(x.ipc) !== JSON.stringify(c.ipcOut)) failures.push(`${c.name}: ipc ${JSON.stringify(x.ipc)}, expected ${JSON.stringify(c.ipcOut)}`);
  }
  expect(failures).toEqual([]);
  // the only fallback: the --cpu-prof spawn below, routed to the guest at its start
  expect(r.events).toEqual([{ pid: null, argv: ['node', '--cpu-prof', '-e', '0'], reason: 'node option --cpu-prof', rerun: false }]);
  expect(r.npm.code).not.toBe(0); // no npm in the tree here: npm-cli.js is not found, as node reports it
  expect(r.routed).toBe('guest');
  expect(r.limit.out).toEqual(['a\n', 'b\n']);
  expect(r.limit.ms).toBeGreaterThanOrEqual(300);
  console.log(`[${browserName}] host process start (node -e 0, ms): warm ${r.timing.warm.join(' ')}, cold ${r.timing.cold.join(' ')}; cases ${(r.results as Result[]).reduce((t, x) => t + x.ms, 0)} ms`);
});
