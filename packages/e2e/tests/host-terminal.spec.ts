import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: a host-only pod's terminals (docs/design/host-terminal.md): pod.spawn with pty runs the process on a terminal of the
// page's, its line discipline the SDK's. Needs packages/fs-worker/dist, packages/net-worker/dist and packages/host-exec/dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

test('host-only pod: terminals on the host', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(180_000);
  await page.goto(`/host-terminal/index.html?pod=host-terminal-${browserName}-${Date.now()}`);
  const r = await page.evaluate(() => (window as unknown as { __hostTerminal: Promise<Record<string, any>> }).__hostTerminal);
  expect(r.error, JSON.stringify(r.logs ?? [])).toBeUndefined();
  expect(r.tty).toEqual({ exit: { code: 0, signal: null }, runner: 'host' });
  expect(r.repl.exit).toEqual({ code: 0, signal: null });
  expect(r.cooked.exit).toEqual({ code: 0, signal: null });
  expect(r.cooked.screen).toContain('ab\b \bc\r\n');
  expect(r.interrupt).toEqual({ code: null, signal: 'SIGINT' });
  expect(r.eof).toEqual({ code: 0, signal: null });
  expect(r.nodePty.code, r.nodePty.stderr).toBe(0);
  expect(r.nodePty.stdout).toContain('child true 70');
  expect(r.nodePty.stdout).toMatch(/exit 0 0/);
  expect(r.bashPty.code, r.bashPty.stderr).toBe(0);
  expect(JSON.parse(r.bashPty.stdout)).toEqual({ atPrompt: { group: true, session: true, tty: true, fg: true }, inJob: true, afterJob: true, marks: ['0', '5', '0'], exit: [0, 0] });
  expect(r.shC).toEqual({ code: 4, stdout: '123\n[SUB]\nABC\nhome\n', stderr: '' });
  expect(r.shScript).toEqual({ code: 0, stdout: 'script 1 one\nin f: a b\n', stderr: '' });
  expect(r.jobs, r.shInteractive?.screen).toEqual({ quiet: true, resumed: true, background: true, repl: true });
  expect(r.shInteractive.exit, r.shInteractive.screen).toEqual({ code: 3, signal: null });
});
