import { test, expect } from './fixtures';
import { BASE, EXEC } from './env';

// A built-in image by name (BootOptions.image) with no FS Worker of the app's: the execution origin's frame
// resolves it to its own copy (images/<name>/ next to sdk/, as webpodexec.top serves them), with its engine,
// FS and net Workers and the image's boot snapshot, as the Vite plugin's bootPod does with the app's copies.
// The fixture's execution origin serves the staged dir (scripts/stage-pod.sh): images/base; images/node-fast
// when staged next to it.
const enabled = !!process.env.WEBPOD_E2E_POD;
test.describe.configure({ mode: 'serial' });

test('Pod.boot({ image }) in an execution origin: the image is its copy there', async ({ page }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  await page.goto(`${BASE}/exec-security/blank.html`);
  const r = await page.evaluate(async (exec) => {
    const { Pod } = await import('/sdk/index.js');
    const out: Record<string, unknown> = {};
    try {
      const pod = await Pod.boot({ image: 'base', executionOrigin: `${exec}/sdk/exec-frame.html`, ephemeral: true });
      out.release = (await pod.exec('cat', ['/etc/alpine-release'])).code;
      out.root = (await pod.exec('sh', ['-c', 'mount | grep -c " on / type overlay"'])).stdout.trim();
      await pod.fs.writeFile('/workspace/a.txt', 'hi');
      out.workspace = (await pod.exec('cat', ['/workspace/a.txt'])).stdout;
      await pod.dispose();
    } catch (e) {
      out.error = (e as Error).message;
    }
    // An image the execution origin does not serve: ENOENT, before anything boots.
    out.missing = await Pod.boot({ image: 'python', executionOrigin: `${exec}/sdk/exec-frame.html` }).then(() => 'booted', (e) => (e as Error).message);
    return out;
  }, EXEC);
  expect(r.error).toBeUndefined();
  expect(r.release).toBe(0);
  expect(r.root).toBe('1');
  expect(r.workspace).toBe('hi');
  expect(r.missing).toMatch(/^ENOENT: image python: .*\/images\/python\/build\.json: HTTP 404/);
});

test('bare Pod.boot({ image: "node-fast" }): node and git of the image, in the default execution origin', async ({ page, request }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!(await request.get(`${EXEC}/images/node-fast/build.json`)).ok(), 'no node-fast image staged at images/node-fast (webpod-images)');
  test.setTimeout(300_000);
  await page.goto(`${BASE}/exec-security/blank.html`);
  const r = await page.evaluate(async (exec) => {
    const { Pod } = await import('/sdk/index.js');
    Pod.defaultExecutionOrigin = `${exec}/sdk/exec-frame.html`;
    const out: Record<string, unknown> = {};
    try {
      const pod = await Pod.boot({ image: 'node-fast', ephemeral: true });
      out.node = await pod.exec('node', ['-e', 'console.log(process.version.startsWith("v"))']);
      out.git = await pod.exec('git', ['--version']);
      await pod.dispose();
    } catch (e) {
      out.error = (e as Error).message;
    }
    return out;
  }, EXEC);
  expect(r.error).toBeUndefined();
  expect(r.node).toMatchObject({ code: 0, stdout: 'true\n' });
  expect(r.git).toMatchObject({ code: 0 });
  expect((r.git as { stdout: string }).stdout).toMatch(/^git version /);
});
