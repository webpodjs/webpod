//: ripgrep with wasi-stdin.patch takes fd 0's fdstat for whether to search stdin or the cwd,
// as on Unix: no stdin ("ignore", as /dev/null: a character device) is the cwd, a pipe (a socket) stdin. --max-depth 0:
// the cwd's files are not searched (wasi-libc's cwd is "/" here); its debug line says which it took.
const cp = require("child_process");
const rg = (stdin, input) => {
  const r = cp.spawnSync(process.execPath, ["run.mjs", "rg-stdin.wasm", "--debug", "--max-depth", "0", "piped"], { stdio: [stdin, "pipe", "pipe"], input, encoding: "utf8" });
  const why = (r.stderr.match(/filetype=\d+, and thus concluded that is_stdin_readable=\w+/) ?? ["?"])[0];
  return JSON.stringify(r.stdout) + " [" + r.status + "] " + why;
};
console.log("ignore", rg("ignore"));
console.log("pipe", rg("pipe", "a piped line\nnot this\n"));
console.log("empty pipe", rg("pipe", ""));
const via = cp.spawnSync(process.execPath, ["-e", "const r = require('child_process').spawnSync(process.execPath, ['run.mjs', 'rg-stdin.wasm', '--debug', '--max-depth', '0', 'piped'], { stdio: 'inherit' }); process.exitCode = r.status"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
console.log("inherited ignore", JSON.stringify(via.stdout), "[" + via.status + "]", (via.stderr.match(/filetype=\d+, and thus concluded that is_stdin_readable=\w+/) ?? ["?"])[0]);
