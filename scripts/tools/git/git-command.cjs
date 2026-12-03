// A command of this package's git as git's exec path has it natively, a program of its own (libexec/git-core's
// git-upload-pack, git-receive-pack, git-upload-archive: what a local or ssh remote runs by name, through sh): this
// package's wasm, with the argv[0] git finds its prefix from (RUNTIME_PREFIX, as git's own children have it).
"use strict";
const { spawn } = require("child_process");
const path = require("path");

module.exports = (command) => {
  const pkg = path.join(__dirname, "..");
  const child = spawn(path.join(pkg, "bin", "git.wasm"), [command, ...process.argv.slice(2)], { argv0: path.join(pkg, "bin", "git"), stdio: "inherit" });
  child.on("error", (e) => { process.stderr.write("git-" + command + ": " + e.message + "\n"); process.exit(126); });
  child.on("exit", (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code); });
};
