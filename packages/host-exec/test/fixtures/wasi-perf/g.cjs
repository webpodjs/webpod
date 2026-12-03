//: git (wasm, R3's build: it starts in $PWD) in repo/, fixed identity and dates.
const cp = require("child_process"), path = require("path");
const env = { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@x", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", HOME: path.resolve("repo") };
const t0 = Date.now();
const r = cp.spawnSync(process.execPath, [path.resolve("run.mjs"), path.resolve("git.wasm"), ...process.argv.slice(2)], { cwd: "repo", env, encoding: "utf8" });
process.stdout.write(r.stdout.split("\n").slice(0, 5).join("\n") + "\n");
process.stderr.write(r.stderr + "git " + process.argv.slice(2).join(" ") + ": " + (Date.now() - t0) + " ms\n");
process.exitCode = r.status;
