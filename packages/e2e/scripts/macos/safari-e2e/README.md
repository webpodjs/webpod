# The e2e specs in Safari and the iOS Simulator

`run.mjs` runs specs of `packages/e2e/tests` unchanged in Safari through `safaridriver`, or with `--ios` in the iOS
Simulator's Safari. Playwright drives only its own WebKit build, so this is what reaches the shipping Safari engine.
`shim.mjs` provides the subset of Playwright Test that the specs use, on WebDriver:

- `test` and `test.skip`;
- `expect` with Playwright's matchers, `expect.poll` and the asymmetric matchers (`expect.any`, `stringMatching`,
  `objectContaining`, ...);
- `page`: `goto`, which waits for the load; `evaluate`, run in the page's background and polled, so that no WebDriver
  request waits for a long one; `waitForFunction`, `waitForTimeout`, `reload`, `frame({ url })`, `click` and `close`;
- `context.newPage()`, a new window of the session;
- `request.get`, on node's fetch.

`hooks.mjs` maps a spec's `./fixtures` and `@playwright/test` imports to the shim.

```sh
cd packages/e2e
export PORT=4801 ECHO_PORT=4802 TLS_PORT=4803 PROXY_PORT=4804 PREVIEW_PORT=4805 EXEC_PORT=4806   # ports of your own
node server.mjs &                          # with WEBPOD_E2E_ROOTS for the specs that boot a guest (scripts/stage-pod.sh)
safaridriver -p 4807 &
WEBDRIVER=http://127.0.0.1:4807 SIM=<udid> WEBPOD_E2E_POD=1 \
  node --import ./scripts/macos/safari-e2e/register.mjs scripts/macos/safari-e2e/run.mjs --ios tests/host-only.spec.ts tests/attach-guest.spec.ts
```

- Boot the simulator first: `xcrun simctl boot <udid>`. In the simulator, `localhost` is the Mac.
- On the Mac, Safari needs Develop > Allow Remote Automation, and someone at the Mac to accept the first session.
- safaridriver allows one session at a time. A run that is killed leaves its session open ("already paired with
  another WebDriver session"); restart safaridriver.
- `TRACE_EVAL=1` prints, as they happen, the spawns, shell commands and fetches of a long evaluate's pod
  (`window.__pod` and `window.__sh` of the pod-live fixture), which shows where a run hangs.
- Not available here: `context.setOffline`, `addInitScript`, `locator`, `waitForEvent` and `page.on`, so the specs
  that use them fail. There is also no resolver rule or proxy for `echo.webpod.test`, so the egress specs fail.
- The specs assume Playwright's WebKit where they name WebKit's limits: its cross-origin storage quota, and the
  3000 JIT modules of a desktop (an iPhone has 1000).
- Hold the Mac's lock while a browser or the simulator runs (`../mac-lock.sh`).
