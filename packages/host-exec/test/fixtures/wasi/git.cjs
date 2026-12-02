//: git 2.52 (wasm32-wasip1, R3's build with crt-cwd.o: it starts in $PWD) in a fresh repository: init, add,
// commit, status, log, diff, branch, checkout; fixed dates for the same hashes as native's.
const cp = require("child_process"), fs = require("fs");
fs.rmSync("repo", { recursive: true, force: true });
fs.mkdirSync("repo");
const env = { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@x", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", HOME: process.cwd() + "/repo" };
const git = (...a) => { const r = cp.spawnSync(process.execPath, ["../run.mjs", "../git.wasm", ...a], { cwd: "repo", env, encoding: "utf8" }); return (r.stdout + r.stderr).replace(/\s+$/, "") + (r.status ? " [" + r.status + "]" : ""); };
console.log(git("init", "-q", "-b", "main"));
fs.writeFileSync("repo/a.txt", "one\n");
fs.mkdirSync("repo/d");
fs.writeFileSync("repo/d/b.txt", "two\n");
console.log(git("add", "."));
console.log(git("status", "--short"));
console.log(git("commit", "-q", "-m", "first"));
console.log(git("log", "--oneline"));
fs.writeFileSync("repo/a.txt", "one\nmore\n");
console.log(git("diff"));
console.log(git("commit", "-qam", "second"));
console.log(git("branch", "side"));
console.log(git("checkout", "-q", "side"));
console.log(git("rev-parse", "HEAD"), git("branch", "--show-current"));
console.log(git("log", "--format=%H %s"));
console.log(git("fsck"));
// /dev/null as git opens it (a new file's diff against it), through the WASI.
console.log(git("diff", "--no-index", "/dev/null", "d/b.txt"));
console.log(git("cat-file", "-p", "HEAD^{tree}"));
