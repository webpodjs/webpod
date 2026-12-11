#!/usr/bin/env node
// Upgrade check: pods of the old release opened by the new one, and again by the old one (a rollback), on one
// origin and one browser profile. README.md says how to stage the two releases (stage.sh) and what it checks.
//   node run.mjs --old <staged dir> --new <staged dir> [--out <dir>] [--browsers chromium,firefox,webkit]
//                [--no-npm] [--mx-data <bytes>]
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticHandler } from "../../lib/static.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i < 0 ? dflt : args[i + 1]; };
const REL = { old: opt("old"), new: opt("new") };
if (!REL.old || !REL.new) { console.error("usage: node run.mjs --old <staged dir> --new <staged dir> [--out <dir>] [--browsers ...] [--no-npm] [--mx-data <bytes>]"); process.exit(2); }
for (const k of Object.keys(REL)) REL[k] = resolve(REL[k]);
const OUT = resolve(opt("out", "upgrade-results"));
const BROWSERS = opt("browsers", "chromium,firefox,webkit").split(",");
const NPM = !args.includes("--no-npm");
const MX_DATA = Number(opt("mx-data", 2 ** 31));
const PORT = Number(process.env.PORT ?? 4173);

// What the two releases have in common decides what is expected: a snapshot binds its image (disk snapshots) and its
// engine build (memory snapshots).
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const engineId = (d) => { const m = json(join(d, "engine/engine-manifest.json")); return `${m.build?.commit}+${m.build?.wasm}`; };
const imageId = (d, n) => (existsSync(join(d, `images/${n}/boot/boot.json`)) ? json(join(d, `images/${n}/boot/boot.json`)).binding.image : null);
const SAME_ENGINE = engineId(REL.old) === engineId(REL.new);
const SAME_IMAGE = { base: imageId(REL.old, "base") === imageId(REL.new, "base"), "node-fast": imageId(REL.old, "node-fast") === imageId(REL.new, "node-fast") };
const NODE_FAST = existsSync(join(REL.old, "images/node-fast/root.erofs")) && existsSync(join(REL.new, "images/node-fast/root.erofs"));
// A boot snapshot taken before the data disk (boot.json point "pre-root", 0.5 on) resumes on a pod's later boots too,
// on its own disk; an older one on its first boot only.
const preRoot = (d, n) => existsSync(join(d, `images/${n}/boot/boot.json`)) && json(join(d, `images/${n}/boot/boot.json`)).point === "pre-root";
const LATER = Object.fromEntries(Object.entries(REL).map(([r, d]) => [r, Object.fromEntries(["base", "node-fast"].map((n) => [n, preRoot(d, n) ? "snapshot" : "cold"]))]));
// Whether the old release reads packs (0.3.1 on: its FS Worker knows init.workspace.packs): a pod the new one packed
// opens there; one before refuses it (the guard, EIO). The new one packs by default in Safari, iOS and Firefox.
const OLD_READS_PACKS = readFileSync(join(REL.old, "fs-worker/worker.js"), "utf8").includes("packsMode");
console.log(`old ${REL.old}, new ${REL.new}: same engine ${SAME_ENGINE}, same base image ${SAME_IMAGE.base}, node-fast ${NODE_FAST ? "same image " + SAME_IMAGE["node-fast"] : "not staged in both"}, the old release reads packs ${OLD_READS_PACKS}, later boots from the boot snapshots: ${JSON.stringify(LATER)}`);

async function serve() {
  const prefixes = {};
  for (const [r, d] of Object.entries(REL)) for (const p of ["sdk", "engine", "fs-worker", "net-worker", "host-exec", "images"]) prefixes[`/${r}/${p}`] = join(d, p);
  const handler = createStaticHandler({ roots: [join(here, "fixtures")], sdkDist: join(REL.new, "sdk"), prefixes });
  const servers = [];
  for (const addr of ["127.0.0.1", "::1"]) {
    const s = createServer(handler);
    await new Promise((res, rej) => s.once("error", rej).listen(PORT, addr, res)).catch((e) => { if (addr === "127.0.0.1") throw e; });
    servers.push(s);
  }
  return () => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
}

// 8 MiB, the same each time (xorshift32)
const BIG = (() => { const b = new Uint8Array(8 << 20); let x = 2463534242; for (let i = 0; i < b.length; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b[i] = x & 255; } return b; })();
const BIG_SHA = createHash("sha256").update(BIG).digest("hex");

const params = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== false).map(([k, v]) => k + "=" + encodeURIComponent(v === true ? "1" : v)).join("&");
async function boot(page, o) { await page.goto(`http://localhost:${PORT}/upgrade.html?` + params(o)); return page.evaluate(() => window.__ready); }
const sh = (page, cmd) => page.evaluate((c) => window.__sh(c), cmd);
const podExec = (page, cmd, a, o) => page.evaluate(([c, a, o]) => window.__pod.exec(c, a, o).then((r) => ({ code: r.exitCode ?? r.code, out: r.stdout + r.stderr })), [cmd, a, o ?? {}]);
const dispose = (page) => page.evaluate(() => window.__pod?.dispose()).then(() => "ok", (e) => "dispose: " + e.message);
const logOf = (page) => page.evaluate(() => window.__log()).catch(() => "");
const booted = (from) => (x) => (x.error ? x.error : x.bootedFrom === from || `booted from ${x.bootedFrom}, not ${from}`);
const is = (want) => (v) => v === want || `got ${JSON.stringify(v)}`;
/**
 * A pod of the old release on the new one, a later boot: its store has not the new release's boot snapshot, so it
 * boots cold, and one taken before the data disk (pre-root) is fetched in the background for its next boot; resolves
 * once the log says so (bounded).
 */
const fetchedForNext = async (page) => {
  for (let i = 0; i < 240; i++) {
    const m = /boot snapshot \S+: (fetched for the next boot \([\d.]+ MB\)|not fetched for the next boot[^\n]*)/.exec(await logOf(page));
    if (m) return m[1];
    await new Promise((r) => setTimeout(r, 500));
  }
  return "no \"fetched for the next boot\" in the log after 120 s";
};
const has = (want) => (v) => (typeof v === "string" ? v : JSON.stringify(v)).includes(want) || `no ${JSON.stringify(want)} in ${JSON.stringify(v).slice(0, 300)}`;

const VERIFY_U1 = "cat /workspace/a/page.txt; echo; cat /workspace/a/b/c/deep.txt; echo; sha256sum /workspace/big.bin | cut -c1-64; cat /workspace/g/guest.txt; readlink /workspace/g/link; cat /workspace/g/link; echo; cat /var/lib/upg/d.txt; cat /var/lib/upg/d2.txt 2>/dev/null || echo no-d2; cat /root/h.txt";
const u1Expect = (phase) => ["page A", "deep A", BIG_SHA, "guest-A", ...(phase === "C" ? ["guest-B"] : []), "../a/page.txt", "page A", "data-A", phase === "C" ? "data-B" : "no-d2", "home-A", ""].join("\n");
// a snapshot restored on the release that did not take it: as it was, or refused when its image is another
const restored = (want, same) => (x) => (same ? (x.error ? x.error : x.read === want || `read ${JSON.stringify(x.read)}`) : /taken on another image/.test(x.error ?? "") || `not refused: ${JSON.stringify(x).slice(0, 300)}`);
const resumed = (same) => (x) => (x.error ? x.error : same ? x.bootedFrom === "snapshot" || `not resumed: ${x.notResumed}` : (x.bootedFrom === "cold" && /does not match this machine: engine/.test(x.notResumed ?? "")) || `${JSON.stringify(x).slice(0, 300)}`);

async function phase(label, ctx, b, rec, ephemeral) {
  const rel = label === "B" ? "new" : "old", other = label === "B" ? "old" : "new";
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const check = async (name, fn, expect = () => true, p = page) => {
    let value, pass;
    try {
      value = await fn();
      const e = expect(value);
      pass = e === true;
      if (!pass) value = { value, why: e };
    } catch (e) {
      pass = false;
      value = { error: String(e?.message ?? e).slice(0, 600), log: (await logOf(p)).slice(-1500) };
    }
    rec.push({ phase: label, rel, step: name, pass, value });
    console.log(`${pass ? "ok  " : "FAIL"} ${b} ${label} ${name}` + (pass ? "" : " " + JSON.stringify(value).slice(0, 400)));
  };
  if (ephemeral) {
    // IndexedDB (no OPFS here): only the snapshot store persists.
    await check("e: boot", () => boot(page, { rel, pod: "e", restore: label === "A" ? undefined : "e1" }), (x) => x.error ?? true);
    if (label === "A") {
      await check("e: write", () => sh(page, "echo e-A > /root/e.txt; sync; cat /root/e.txt"), is("e-A\n"));
      await check("e: snapshots.take e1", () => page.evaluate(() => window.__pod.snapshots.take("e1").then((i) => i.name)), is("e1"));
    } else await check("e: read (restored e1)", () => sh(page, "cat /root/e.txt"), is("e-A\n"));
    await check("e: dispose", () => dispose(page), is("ok"));
    return;
  }
  // b: the base image's boot snapshot (a pod's first boot; its later ones with a pre-root snapshot). In B the pod's
  // store has the old release's only: cold, and the new one's fetched for the next boot, which resumes from it. In C
  // (back to the old release) it has the new one's, keyed by its URL and boot.json: cold again, as u2's, nf's and nf2's.
  await check("b: boot", () => boot(page, { rel, pod: "b", boot: true, net: true }), booted(label === "A" ? "snapshot" : label === "B" ? "cold" : "cold"));
  if (label === "A") await check("b: write", () => sh(page, "echo b-A > /root/b.txt && echo bws-A > /workspace/b.txt && sync && echo ok"), is("ok\n"));
  await check("b: read", () => sh(page, "cat /root/b.txt /workspace/b.txt"), is("b-A\nbws-A\n"));
  if (label === "B" && LATER.new.base === "snapshot") await check("b: the new release's boot snapshot fetched for the next boot", () => fetchedForNext(page), (x) => x.startsWith("fetched for the next boot") || x);
  await check("b: dispose", () => dispose(page), is("ok"));
  if (label === "B" && LATER.new.base === "snapshot") {
    await check("b: boot again (from the store)", () => boot(page, { rel, pod: "b", boot: true, net: true }), booted("snapshot"));
    await check("b: read again", () => sh(page, "cat /root/b.txt /workspace/b.txt"), is("b-A\nbws-A\n"));
    await check("b: dispose again", () => dispose(page), is("ok"));
  }
  // u1: host mode, the workspace and the data disk with everything on them
  await check("u1: boot", () => boot(page, { rel, pod: "u1", net: true, host: true }), booted("cold"));
  if (label === "A") {
    await check("u1: page writes", async () => {
      await page.evaluate(async () => { const fs = window.__pod.fs; await fs.mkdir("/workspace/a/b/c", { recursive: true }); await fs.writeFile("/workspace/a/page.txt", "page A"); await fs.writeFile("/workspace/a/b/c/deep.txt", "deep A"); window.__big = []; });
      for (let i = 0; i < BIG.length; i += 1 << 20) await page.evaluate((c) => window.__big.push(Uint8Array.from(atob(c), (ch) => ch.charCodeAt(0))), Buffer.from(BIG.subarray(i, i + (1 << 20))).toString("base64"));
      return page.evaluate(async () => { const all = new Uint8Array(window.__big.reduce((a, b) => a + b.length, 0)); let o = 0; for (const b of window.__big) { all.set(b, o); o += b.length; } await window.__pod.fs.writeFile("/workspace/big.bin", all); return "ok"; });
    }, is("ok"));
    await check("u1: guest writes", () => sh(page, "mkdir -p /workspace/g /var/lib/upg && echo guest-A > /workspace/g/guest.txt && ln -s ../a/page.txt /workspace/g/link && echo data-A > /var/lib/upg/d.txt && echo home-A > /root/h.txt && sync && echo ok"), is("ok\n"));
    if (NPM) await check("u1: npm install (host)", async () => { await page.evaluate(() => window.__pod.fs.mkdir("/workspace/proj", { recursive: true }).then(() => window.__pod.fs.writeFile("/workspace/proj/package.json", JSON.stringify({ name: "proj", version: "1.0.0" })))); return podExec(page, "npm", ["install", "is-number@7.0.0", "--no-audit", "--no-fund"], { cwd: "/workspace/proj" }); }, (x) => x.code === 0 || x.out);
  }
  await check("u1: files", () => sh(page, VERIFY_U1), is(u1Expect(label)));
  if (NPM) {
    await check("u1: node require (host)", () => podExec(page, "node", ["-e", "console.log(require('/workspace/proj/node_modules/is-number')(5))"]), (x) => x.out === "true\n" || x.out);
    await check("u1: npm ls (host)", () => podExec(page, "npm", ["ls"], { cwd: "/workspace/proj" }), (x) => x.out.includes("is-number@7.0.0") || x.out);
  }
  await check("u1: AsyncLocalStorage across await (host; recorded)", () => podExec(page, "node", ["-e", "const { AsyncLocalStorage } = require('async_hooks'); const a = new AsyncLocalStorage(); a.run(7, async () => { await null; await new Promise((r) => setTimeout(r, 1)); console.log(a.getStore()); })"]).then((x) => x.out.trim()));
  if (label === "B") await check("u1: B writes", () => sh(page, "echo guest-B >> /workspace/g/guest.txt && echo data-B > /var/lib/upg/d2.txt && sync && echo ok"), is("ok\n"));
  await check("u1: dispose", () => dispose(page), is("ok"));
  // m: a memory snapshot of the old release; s: a disk snapshot of it
  if (label === "A") {
    await check("m: boot", () => boot(page, { rel, pod: "m" }), booted("cold"));
    await check("m: write", () => sh(page, "echo m-A > /root/m.txt && sync && echo ok"), is("ok\n"));
    await check("m: snapshotMemory m1", () => page.evaluate(() => window.__pod.backend.snapshotMemory("m1").then((i) => i.name)), is("m1"));
    await check("m: write after", () => sh(page, "echo m-after > /root/m.txt && sync && echo ok"), is("ok\n"));
    await check("m: dispose", () => dispose(page), is("ok"));
    await check("s: boot", () => boot(page, { rel, pod: "s" }), booted("cold"));
    await check("s: write", () => sh(page, "echo s-A > /root/s.txt && echo ws-A > /workspace/s.txt && sync && echo ok"), is("ok\n"));
    await check("s: snapshots.take s1", () => page.evaluate(() => window.__pod.snapshots.take("s1").then((i) => i.name)), is("s1"));
    await check("s: write after", () => sh(page, "echo s-after > /root/s.txt && echo ws-after > /workspace/s.txt && sync && echo ok"), is("ok\n"));
    await check("s: dispose", () => dispose(page), is("ok"));
  } else {
    const same = label === "C" || SAME_ENGINE;
    await check(`m: resume m1 (old's memory snapshot; ${same ? "resumes" : "cold boot"})`, async () => { const x = await boot(page, { rel, pod: "m", restore: "m1", mem: "m1" }); const log = await logOf(page); return { ...x, log: undefined, notResumed: (/snapshot m1 not resumed[^\n]*/.exec(log) ?? [])[0] ?? null }; }, resumed(same));
    await check("m: read", () => sh(page, "cat /root/m.txt"), is("m-A\n"));
    await check("m: dispose", () => dispose(page), is("ok"));
    const sameImg = label === "C" || SAME_IMAGE.base;
    await check(`s: restore s1 (old's disk snapshot; ${sameImg ? "restores" : "refused"})`, async () => { const x = await boot(page, { rel, pod: "s", restore: "s1" }); return { error: x.error, read: x.error ? null : await sh(page, "cat /root/s.txt /workspace/s.txt") }; }, restored("s-A\nws-A\n", sameImg));
    await check("s: dispose", () => dispose(page), is("ok"));
    // u2: a pod the new release made, from its boot snapshot
    await check("u2: boot", () => boot(page, { rel, pod: "u2", boot: true, net: true }), booted(label === "B" ? "snapshot" : "cold"));
    if (label === "B") await check("u2: write", () => sh(page, "echo u2-B > /root/u2.txt && echo u2ws-B > /workspace/u2.txt && sync && echo ok"), is("ok\n"));
    await check("u2: read", () => sh(page, "cat /root/u2.txt /workspace/u2.txt"), is("u2-B\nu2ws-B\n"));
    await check("u2: dispose", () => dispose(page), is("ok"));
  }
  if (NODE_FAST) {
    // nf: node-fast, host mode (its host shares), as webpodexec.top's fast mode
    // (in B: cold, the new release's boot snapshot fetched for the next boot, as b's)
    await check("nf: boot", () => boot(page, { rel, pod: "nf", image: "node-fast", boot: true, host: true, net: true }), booted(label === "A" ? "snapshot" : label === "B" ? "cold" : "cold"));
    if (label === "A") await check("nf: writes", () => sh(page, "mkdir -p /var/lib/upg /root/.cache/webpod && echo nf-A > /workspace/nf.txt && echo nfd-A > /var/lib/upg/nf.txt && echo nfh-A > /root/nf.txt && printf '{\"guest\":[\"upgrade-check/bin/x.js\"]}\\n' > /root/.cache/webpod/host-exec-fallback.json && sync && echo ok"), is("ok\n"));
    // (B's nfd-B is gone in C when B's restore of nfs1 restored: the same node-fast image in both)
    await check("nf: files", () => sh(page, "cat /workspace/nf.txt /var/lib/upg/nf.txt /root/nf.txt /root/.cache/webpod/host-exec-fallback.json; cat /var/lib/upg/nf2.txt 2>/dev/null || echo no-nf2"), is(`nf-A\nnfd-A\nnfh-A\n{"guest":["upgrade-check/bin/x.js"]}\n${label === "C" && !SAME_IMAGE["node-fast"] ? "nfd-B" : "no-nf2"}\n`));
    await check("nf: node from the guest shell (recorded)", () => sh(page, "node -p 'process.versions.node' 2>&1; echo PATH=$PATH; command -v wpm || echo no-wpm"));
    if (label === "A") await check("nf: snapshots.take nfs1", () => page.evaluate(() => window.__pod.snapshots.take("nfs1").then((i) => i.name)), is("nfs1"));
    if (label === "B") await check("nf: B writes", () => sh(page, "echo nfd-B > /var/lib/upg/nf2.txt && sync && echo ok"), is("ok\n"));
    if (label === "B" && LATER.new["node-fast"] === "snapshot") await check("nf: the new release's boot snapshot fetched for the next boot", () => fetchedForNext(page), (x) => x.startsWith("fetched for the next boot") || x);
    await check("nf: dispose", () => dispose(page), is("ok"));
    if (label === "B" && LATER.new["node-fast"] === "snapshot") {
      await check("nf: boot again (from the store)", () => boot(page, { rel, pod: "nf", image: "node-fast", boot: true, host: true, net: true }), booted("snapshot"));
      await check("nf: files again", () => sh(page, "cat /workspace/nf.txt /var/lib/upg/nf.txt /var/lib/upg/nf2.txt"), is("nf-A\nnfd-A\nnfd-B\n"));
      await check("nf: dispose again", () => dispose(page), is("ok"));
    }
    if (label === "B") {
      await check(`nf: restore nfs1 (old's; ${SAME_IMAGE["node-fast"] ? "restores" : "refused"})`, async () => { const x = await boot(page, { rel, pod: "nf", image: "node-fast", host: true, net: true, restore: "nfs1" }); return { error: x.error, read: x.error ? null : await sh(page, "cat /workspace/nf.txt") }; }, restored("nf-A\n", SAME_IMAGE["node-fast"]));
      await check("nf: dispose 2", () => dispose(page), is("ok"));
    }
    if (label !== "A") {
      await check("nf2: boot", () => boot(page, { rel, pod: "nf2", image: "node-fast", boot: true, host: true, net: true }), booted(label === "B" ? "snapshot" : "cold"));
      if (label === "B") await check("nf2: write", () => sh(page, "echo nf2-B > /root/nf2.txt && sync && echo ok"), is("ok\n"));
      await check("nf2: read", () => sh(page, "cat /root/nf2.txt"), is("nf2-B\n"));
      await check("nf2: dispose", () => dispose(page), is("ok"));
    }
  }
  // pk, pk2 (docs/design/workspace-packs.md): pods the new release packs small files of (workspace.packs: true, in
  // every browser). An old release without packs refuses pk (the guard: EIO, nothing changed), which the new one opens
  // again with every file; one with packs opens it; pk2 went back with packs: false first, and the old one opens it.
  const PK = "mkdir -p /workspace/pk && cd /workspace/pk && for i in $(seq 1 20); do yes \"pk $i\" | head -c 40000 > f$i; done && sync && echo ok";
  const PK_SUM = "cd /workspace/pk && cat f* | sha256sum | cut -c1-64";
  const pkSum = createHash("sha256").update(Buffer.concat(Array.from({ length: 20 }, (_, k) => k + 1).sort((a, b) => String(a).localeCompare(String(b))).map((i) => Buffer.from(`pk ${i}\n`.repeat(40000).slice(0, 40000))))).digest("hex") + "\n";
  if (label === "B") {
    for (const pod of ["pk", "pk2"]) {
      await check(`${pod}: boot (packs)`, () => boot(page, { rel, pod, packs: true }), booted("cold"));
      await check(`${pod}: guest writes 20 files of 40000 bytes`, () => sh(page, PK), is("ok\n"));
      await check(`${pod}: files`, () => sh(page, PK_SUM), is(pkSum));
      await check(`${pod}: dispose`, () => dispose(page), is("ok"));
    }
    await check("pk2: boot (packs: false: back to the old format)", () => boot(page, { rel, pod: "pk2", packs: "0" }), booted("cold"));
    await check("pk2: files after", () => sh(page, PK_SUM), is(pkSum));
    await check("pk2: dispose after", () => dispose(page), is("ok"));
  } else if (label === "C") {
    const refused = !OLD_READS_PACKS;
    await check(`pk: boot (${refused ? "refused: the guard, EIO" : "the old release reads packs: every file"})`, async () => { const x = await boot(page, { rel, pod: "pk" }); return { error: x.error ?? null, read: x.error ? null : await sh(page, PK_SUM) }; }, (x) => (refused ? /EIO/.test(x.error ?? "") || `not refused: ${JSON.stringify(x).slice(0, 300)}` : x.read === pkSum || JSON.stringify(x).slice(0, 300)));
    await check("pk: dispose", () => dispose(page), (x) => x === "ok" || refused);
    await check("pk: the new release opens it again, every file", async () => { const x = await boot(page, { rel: "new", pod: "pk", packs: true }); return x.error ?? (await sh(page, PK_SUM)); }, is(pkSum));
    await check("pk: dispose (new)", () => dispose(page), is("ok"));
    await check("pk2: boot (after packs: false), every file", async () => { const x = await boot(page, { rel, pod: "pk2" }); return x.error ?? (await sh(page, PK_SUM)); }, is(pkSum));
    await check("pk2: dispose", () => dispose(page), is("ok"));
  }
  // r: snapshots the new release takes, opened by the old one (a rollback)
  if (label === "B") {
    await check("r: boot", () => boot(page, { rel, pod: "r" }), booted("cold"));
    await check("r: write, snapshots.take rs1, snapshotMemory rm1", async () => { await sh(page, "echo r-B > /root/r.txt && echo rws-B > /workspace/r.txt && sync"); await page.evaluate(() => window.__pod.snapshots.take("rs1")); await page.evaluate(() => window.__pod.backend.snapshotMemory("rm1")); return sh(page, "echo r-after > /root/r.txt && echo rws-after > /workspace/r.txt && sync && echo ok"); }, is("ok\n"));
    await check("r: dispose", () => dispose(page), is("ok"));
  } else if (label === "C") {
    await check(`r: restore rs1 (new's disk snapshot; ${SAME_IMAGE.base ? "restores" : "refused"})`, async () => { const x = await boot(page, { rel, pod: "r", restore: "rs1" }); return { error: x.error, read: x.error ? null : await sh(page, "cat /root/r.txt /workspace/r.txt") }; }, restored("r-B\nrws-B\n", SAME_IMAGE.base));
    await check("r: dispose", () => dispose(page), is("ok"));
    await check(`r: resume rm1 (new's memory snapshot; ${SAME_ENGINE ? "resumes" : "cold boot"})`, async () => { const x = await boot(page, { rel, pod: "r", restore: "rm1", mem: "rm1" }); const log = await logOf(page); return { ...x, log: undefined, notResumed: (/snapshot rm1 not resumed[^\n]*/.exec(log) ?? [])[0] ?? null }; }, resumed(SAME_ENGINE));
    await check("r: read", () => sh(page, "cat /root/r.txt /workspace/r.txt"), is("r-B\nrws-B\n"));
    await check("r: dispose 2", () => dispose(page), is("ok"));
  }
  // mx: one pod in two tabs on the two releases at once (a deploy while a tab stays open), each holding it in turn
  if (label === "B") {
    for (const [first, second] of [["old", "new"], ["new", "old"]]) {
      const pod = `mx-${first}`, n = `mx ${first} holds, ${second} joins`;
      const p1 = await ctx.newPage(), p2 = await ctx.newPage();
      await check(`${n}: holder boots`, async () => { const x = await boot(p1, { rel: first, pod, data: MX_DATA }); if (!x.error) await p1.evaluate(() => window.__pod.fs.writeFile("/workspace/h.txt", "holder")); return x; }, booted("cold"), p1);
      await check(`${n}: second tab boots`, () => boot(p2, { rel: second, pod, conflict: "ephemeral", data: MX_DATA }), (x) => (x.error ? x.error : (x.storage?.data === "locked" && x.storage?.workspace === "shared") || JSON.stringify(x.storage)), p2);
      await check(`${n}: both read and write the workspace`, async () => { const a = await p2.evaluate(async () => { await window.__pod.fs.writeFile("/workspace/s.txt", "second"); return window.__sh("cat /workspace/h.txt /workspace/s.txt"); }); const b = await p1.evaluate(() => window.__sh("cat /workspace/s.txt")); return a + "|" + b; }, is("holdersecond|second"), p2);
      await check(`${n}: holder closes, the second takes over`, async () => { await dispose(p1); await p1.close(); await new Promise((r) => setTimeout(r, 3000)); return p2.evaluate(async () => { await window.__pod.fs.writeFile("/workspace/after.txt", "after"); return window.__sh("cat /workspace/after.txt"); }); }, is("after"), p2);
      await check(`${n}: second disposes`, async () => { const x = await dispose(p2); await p2.close(); return x; }, is("ok"), p2);
      const p3 = await ctx.newPage();
      await check(`${n}: alone again, every file`, async () => { const x = await boot(p3, { rel: second, pod, data: MX_DATA }); if (x.error) return x.error; const f = await sh(p3, "cat /workspace/h.txt /workspace/s.txt /workspace/after.txt"); await dispose(p3); return f; }, is("holdersecondafter"), p3);
      await p3.close();
    }
    // mx-pk: the new release holds a pod with packs, the old one joins (served by it), then takes it over when the
    // holder goes: the store has the guard, which an old release without packs refuses (EIO); nothing is lost.
    const n = "mx-pk new holds (packs), old joins", refused = !OLD_READS_PACKS;
    const p1 = await ctx.newPage(), p2 = await ctx.newPage();
    await check(`${n}: holder boots, its guest writes`, async () => { const x = await boot(p1, { rel: "new", pod: "mx-pk", data: MX_DATA, packs: true }); return x.error ?? (await sh(p1, PK)); }, is("ok\n"), p1);
    await check(`${n}: the old tab boots, served by the holder`, async () => { const x = await boot(p2, { rel: "old", pod: "mx-pk", conflict: "ephemeral", data: MX_DATA }); return x.error ?? (await sh(p2, PK_SUM)); }, is(pkSum), p2);
    await check(`${n}: holder closes; the old tab's takeover (recorded: ${refused ? "refused" : "takes it"})`, async () => {
      await dispose(p1);
      await p1.close();
      await new Promise((r) => setTimeout(r, 8000));
      return Promise.race([p2.evaluate(() => window.__pod.fs.readFile("/workspace/pk/f1").then((d) => "read " + d.length, (e) => "error: " + e.message)), new Promise((r) => setTimeout(() => r("no answer in 20 s"), 20000))]);
    }, () => true, p2);
    await check(`${n}: the old tab disposes`, async () => { const x = await Promise.race([dispose(p2), new Promise((r) => setTimeout(() => r("no answer"), 20000))]); await p2.close(); return x; }, () => true, p2);
    const p3 = await ctx.newPage();
    await check(`${n}: the new release alone again, every file`, async () => { const x = await boot(p3, { rel: "new", pod: "mx-pk", data: MX_DATA, packs: true }); if (x.error) return x.error; const f = await sh(p3, PK_SUM); await dispose(p3); return f; }, is(pkSum), p3);
    await p3.close();
  }
}

mkdirSync(OUT, { recursive: true });
const close = await serve();
const all = {};
await Promise.all(BROWSERS.map(async (b) => {
  const type = { chromium, firefox, webkit }[b];
  const dir = mkdtempSync(join(tmpdir(), `upgrade-check-${b}-`));
  const ctx = await type.launchPersistentContext(dir, { headless: true, ignoreHTTPSErrors: true });
  const br = b === "webkit" ? await webkit.launch() : null;
  const eph = br ? await br.newContext({ ignoreHTTPSErrors: true }) : null;
  const rec = (all[b] = []);
  for (const label of ["A", "B", "C"]) {
    await phase(label, ctx, b, rec, false);
    if (eph) await phase(label, eph, b, rec, true);
    writeFileSync(join(OUT, b + ".json"), JSON.stringify(rec, null, 1));
  }
  await ctx.close();
  await br?.close();
  rmSync(dir, { recursive: true, force: true });
}));
await close();
// The table: a step per row, a browser per column.
const steps = [];
for (const b of BROWSERS) for (const r of all[b]) { const k = r.phase + " " + r.step; if (!steps.includes(k)) steps.push(k); }
const cell = (b, k) => { const r = all[b].find((x) => x.phase + " " + x.step === k); return r ? (r.pass ? "✓" : "✗") : ""; };
const md = [`old ${REL.old}, new ${REL.new}; same engine: ${SAME_ENGINE}, same base image: ${SAME_IMAGE.base}, node-fast: ${NODE_FAST ? "same image " + SAME_IMAGE["node-fast"] : "not staged"}`, "", `| step | ${BROWSERS.join(" | ")} |`, `|---|${BROWSERS.map(() => "---").join("|")}|`, ...steps.map((k) => `| ${k} | ${BROWSERS.map((b) => cell(b, k)).join(" | ")} |`)].join("\n");
writeFileSync(join(OUT, "summary.md"), md + "\n");
const failed = BROWSERS.flatMap((b) => all[b].filter((r) => !r.pass).map((r) => `${b} ${r.phase} ${r.step}`));
console.log(`\n${OUT}/summary.md: ${steps.length} steps × ${BROWSERS.length} browsers, ${failed.length} failed`);
for (const f of failed) console.log("  " + f);
process.exit(failed.length ? 1 : 0);
