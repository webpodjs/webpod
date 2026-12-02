// @parcel/watcher (its binding): subscribe to a tree, change it (create, update, delete, a new directory); a snapshot,
// then getEventsSince after more changes; tailwind's cli --watch rebuilding on a change. What happened goes to dist/.
const watcher = require("@parcel/watcher"), fs = require("fs"), path = require("path"), { spawn } = require("child_process");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = [];
(async () => {
  const root = path.resolve("tree");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root + "/ignored", { recursive: true });
  fs.mkdirSync(root + "/skip", { recursive: true });
  fs.writeFileSync(root + "/a.txt", "a");
  const seen = [];
  const sub = await watcher.subscribe(root, (err, events) => { if (err) seen.push("error " + err.message); for (const e of events) seen.push(e.type + " " + path.relative(root, e.path)); }, { ignore: ["ignored", "**/*.log", "*.tmp", "skip/**"] });
  await sleep(100);
  fs.writeFileSync(root + "/b.txt", "b");
  fs.appendFileSync(root + "/a.txt", "more");
  fs.writeFileSync(root + "/x.log", "log");
  fs.writeFileSync(root + "/ignored/c.txt", "c");
  // globs match the path relative to the tree, whole
  fs.writeFileSync(root + "/y.tmp", "y");
  fs.writeFileSync(root + "/skip/z.txt", "z");
  fs.mkdirSync(root + "/sub");
  await sleep(150);
  fs.writeFileSync(root + "/sub/d.txt", "d");
  fs.writeFileSync(root + "/tmp.txt", "t");
  fs.rmSync(root + "/tmp.txt");
  await sleep(300);
  fs.rmSync(root + "/b.txt");
  await sleep(300);
  await sub.unsubscribe();
  out.push("subscribe:", ...[...new Set(seen)].sort());
  await watcher.writeSnapshot(root, "snapshot.txt", { ignore: ["ignored"] });
  fs.writeFileSync(root + "/e.txt", "e");
  await sleep(20);
  fs.writeFileSync(root + "/a.txt", "changed and longer");
  fs.rmSync(root + "/sub/d.txt");
  out.push("getEventsSince:", ...(await watcher.getEventsSince(root, "snapshot.txt", { ignore: ["ignored"] })).map((e) => e.type + " " + path.relative(root, e.path)).sort());
  // tailwind --watch: a class added to the page shows up in the CSS.
  fs.rmSync("dist", { recursive: true, force: true });
  const tw = spawn(process.execPath, ["node_modules/@tailwindcss/cli/dist/index.mjs", "-i", "src/in.css", "-o", "dist/out.css", "--watch"], { stdio: ["pipe", "pipe", "pipe"] });
  let log = "";
  tw.stderr.on("data", (d) => (log += d));
  // (Up to 2 minutes: regular node in the pod's guest takes a while to start tailwind.)
  const until = async (f) => { for (let i = 0; i < 2400 && !f(); i++) await sleep(50); return f(); };
  await until(() => /Done/.test(log));
  const before = fs.readFileSync("dist/out.css", "utf8").includes(".underline");
  fs.writeFileSync("src/index.html", '<div class="flex underline"></div>\n');
  const rebuilt = await until(() => fs.readFileSync("dist/out.css", "utf8").includes(".underline"));
  tw.kill();
  fs.writeFileSync("src/index.html", '<div class="flex"></div>\n');
  out.push("tailwind --watch: underline before " + before + ", after the change " + rebuilt);
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
  console.log(out.join("\n"));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
