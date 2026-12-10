# Resume loop

One pod booted from its image's boot snapshot again and again, in each browser's persistent profile: a pre-root boot snapshot (0.5 on) resumes on every boot, the first on the snapshot's data disk and the others on the pod's own. Each boot's time, how it booted, and whether its engine had to be started again.

Why it exists: with Firefox's Remote Agent attached (WebDriver BiDi automation: Puppeteer, Playwright's `moz-firefox` channel), up to one engine start in two stops before the engine reports its channels. A Worker's `new Worker()` sometimes blocks, and the engine makes its threads that way. Firefox 153 to 162 do it alike; without automation they do not, nor does Playwright's own Firefox, which Playwright drives through Juggler. The SDK starts a fresh engine after 8 s (it logs `the engine reported no channels 8 s after it was ready ...: starting a fresh one`); before that, the boot waited 60 s and booted cold. This loop checks that such boots still resume, in the stock Firefox over BiDi, where the stall happens. `--strict` fails on every engine started again, which there measures the automation, not the SDK.

## Stage a release

As for the upgrade check (`../upgrade-check/README.md`): `stage.sh` unpacks a release's assets.

```sh
gh release download v0.5.0-rc.1 --repo webpodjs/webpod -D /tmp/rel
gh release download v0.5.0-rc.1 --repo webpodjs/webpod-images -D /tmp/rel
sh packages/e2e/scripts/upgrade-check/stage.sh /tmp/rel /tmp/staged
```

## Run

```sh
cd packages/e2e && node scripts/resume-loop/run.mjs --rel /tmp/staged --firefox "$(command -v firefox)"
```

Options:

- `--boots 10` (the default): boots per browser.
- `--browsers chromium,moz-firefox` (the default): also `firefox` (Playwright's) and `webkit`.
- `--firefox <binary>` (or `FIREFOX_BIN`): the stock Firefox for `moz-firefox`.
- `--image base` (the default): the staged image whose boot snapshot the pod resumes; it needs `boot/`.
- `--strict`: a boot whose engine had to be started again fails too. Use it to tell whether a browser still has the problem.
- `--slow-ms 30000` (the default): a boot slower than this fails.
- `--out <file.json>`: every boot's record.

It exits 1 if a boot failed, did not resume, booted cold after all, or took longer than `--slow-ms`. The page is the upgrade check's `upgrade.html`, served on `http://localhost:4174` (`PORT`).
