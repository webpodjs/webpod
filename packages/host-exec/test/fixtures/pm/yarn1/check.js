// yarn 1 (classic) as in a pod: an install says nothing of the network or of its cache folder, whose cache is
// writable and has the packages; the packages load.
const { spawnSync } = require("child_process"), fs = require("fs");
const yarn = (...a) => spawnSync(process.execPath, [".yarn1/bin/yarn.js", ...a], { encoding: "utf8" });
const r = yarn("install", "--frozen-lockfile", "--non-interactive", "--no-progress");
const said = (re) => re.test(r.stdout + r.stderr);
console.log("install", r.status, "no internet:", said(/internet connection/), "cache folder:", said(/cache folder/));
const dir = yarn("cache", "dir").stdout.trim();
let writable = false;
try { fs.accessSync(dir, fs.constants.W_OK); writable = true; } catch {}
console.log("cache writable", writable, "has packages", fs.readdirSync(dir).some((n) => n.startsWith("npm-is-number-7.0.0")));
console.log(require("is-number")(5), require("left-pad")("x", 3));
