import { test, expect } from './fixtures';

//: the pod goes on after its guest agent restarts (stage with scripts/stage-pod.sh, an engine with this
// tree's agent, WEBPOD_E2E_POD=1; skipped when the engine's agent has no `rejoin`, as before: a restart then ends
// the pod by design). WEBPOD_E2E_RESTARTS: how many kills while the agent streams output (default 20).
const enabled = !!process.env.WEBPOD_E2E_POD;
test.describe.configure({ mode: 'serial' });

const MODES = [
  { exec: false, title: '', query: '' },
  { exec: true, title: ' [execution origin]', query: 'exec=1&' },
];

for (const m of MODES) {
  test('the pod goes on after its guest agent is killed, also in the middle of a frame' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(1_200_000);
    const n = Number(process.env.WEBPOD_E2E_RESTARTS ?? 20);
    await page.goto(`/pod-agent-restart/index.html?${m.query}pod=e2e-restart-${browserName}-${Date.now()}&net=1&n=${n}`);
    const r = await page.evaluate(() => (window as unknown as { __agentRestart: Promise<Record<string, any>> }).__agentRestart);
    test.skip(!!r.skip, r.skip);
    console.log(browserName, m.title, JSON.stringify({ event: r.event, echoMs: r.echoMs, resyncs: r.resyncs, cut: r.cut, stress: r.stress }));
    expect(r.error, r.log).toBeUndefined();
    // The running command and the kill itself ended with the agent; the pod goes on.
    expect(r.running).toEqual({ error: 'AGENT_RESTARTED' });
    expect(r.event.session).toBe(2);
    expect(r.event.final).toBe(false);
    expect(r.event.ended).toBeGreaterThanOrEqual(1);
    expect(r.echo).toBe('ok\n');
    expect(r.echoMs).toBeLessThan(3000);
    // What the last agent ran is gone (the next agent process ended its process groups).
    expect(r.bg).toBe('gone');
    // The pod CA is installed again: new processes get its variables.
    expect(r.sslCertFile).not.toBe('');
    // The guest watch goes on after an overflow (what changed meanwhile was not seen).
    expect(r.seen[0]).toBe('overflow /tmp/w');
    expect(r.seen).toContain('create /tmp/w/after');
    expect(r.stress).toHaveLength(n);
    for (const s of r.stress) {
      expect(s.status).toBe('AGENT_RESTARTED');
      expect(s.read).toMatch(/ reads, then AGENT_RESTARTED$/);
      expect(s.ok).toBe(true);
    }
    expect(r.events).toEqual(Array.from({ length: n + 1 }, (_, i) => [i + 2, false]));
  });
}
