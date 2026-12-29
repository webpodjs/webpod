// Which of three ways a child process of a host node runs (design §8):
//   node  another host node (the file is node, or a script whose shebang names node)
// wasi an executable with a wasm build of the same version, on 's WASI runner
//   guest everything else: the guest runs it (the agent's spawn), stdio / exit / signals passed through
// Shared by the page Workers (fs: the 9P mount table) and the vm spike (fs: node:fs).
//   route({ file, args, env, cwd }, { fs, execPath, wasm, wasi?, substitute?, shell? }) -> { kind: "node" | "wasi" | "guest" | "answer", argv, file, wasm?, module?, env?, memoryMB?, what?, reason?, stdout? }
// wasi: the light WASI runner is there (wasi-worker.js): an executable wasm module, or a tool launcher with its
//         marker (wasiLauncher: resolveTool's plan), is kind "wasi" with module (the .wasm's path), argv (the
// program's), env (the child's with the command's own) and memoryMB, what (a manifest's memory)
//   answer: nothing to run, the process prints stdout (and stderr) and exits 0 (or code): an executable substitute asked
//         only its --version, npm's node-gyp rebuild of a "gypfile": false package, landlock-run's --probe
//   landlock: [{ rules, launcher }] the rules a host child runs under (landlock-run's command: landlock.js), more than
//         one layer for landlock-run of landlock-run
// node: also sqlite3's install script, as a host node script that puts the placeholder its loader finds; and
// sh -c of a script of host-sh.js's subset, its runner (shell: the child has no fds but 0 to 2, which
//         the runner's commands get)
//   fs: { kind(path) -> "file" | "dir" | null (follows links, needs x for file), head(path, n) -> Uint8Array | null,
//         text(path) -> string | null, realpath(path) -> string | null, size(path) -> number | null }
//   wasm: has(name) for the wasm builds the page can run ("esbuild-wasip1@0.25.12")
//   substitute: ({ pkg, version, bin }) -> { dir } | { reason }: an executable of substitutes.js's EXEC table, made
//         available (fetched into the cache); its bin is then run as a host node script
//   listed: (script) -> reason | null: a node script of the fallback tables ({ "guest": [pattern] }, listedIn) runs in
//         the guest, as the shim does for the processes the guest starts (docs/design/agent-protocol.md "Host mode")
import { SHELL_EVAL, shellCommands, shellPlan } from "./host-sh.js";
import { WSH_EVAL } from "./wsh.js";
import { PLACEHOLDER, dropEnv, execSubstitute, isPlaceholder } from "./substitutes.js";
import { executable, landlockRun } from "./landlock.js";
import { readMarker, resolveTool } from "./tools/resolve.js";

// 's platform-binary table: the x86-64 Linux executable -> the same version's wasm build. The version
// comes from the package that ships the binary (esbuild/bin/esbuild is a hard link to the platform
// package's binary after esbuild's postinstall, so both carry the version).
export const WASI_TABLE = [
  { test: /(?:^|\/)(?:@esbuild\/linux-x64|esbuild)\/bin\/esbuild$/, pkg: (p) => p.replace(/\/bin\/esbuild$/, "/package.json"), name: "esbuild-wasip1" },
];

// Sandbox runners a program looks for only to probe them (DeepSeek Harness's local sandbox spawns bwrap before its
// Landlock launcher): in a pod without its guest (a host-only one, or one before attachGuest), one the host has not got
// is not found at once, without a needsguest, which a page may answer with the guest's boot.
export const PROBED_ONLY = new Set(["bwrap", "firejail", "nsjail", "sandbox-exec"]);
export const probedOnly = (file, reason) => reason === "not found on the host" && PROBED_ONLY.has(String(file).split("/").pop());

export const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 10, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22 };
const SHELLS = new Set(["sh", "bash", "dash", "ash"]);
// The node options host mode runs with, the shim's (crates/webpod-agent/src/shim.rs plan(), and the SDK's route.ts for
// pod.spawn): an allowlist. Any other option (--inspect, -i, --check, ...) runs the process in the
// guest, correct if slower, instead of being ignored on the host. With a value (`--opt v` or `--opt=v`), without, or
// `--opt=v` only (V8 tuning the host ignores).
export const NODE_OPTIONS_WITH_VALUE = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--experimental-loader", "--loader", "--input-type", "-C", "--conditions", "--title", "--disable-warning", "--unhandled-rejections", "--dns-result-order", "--experimental-default-type", "--redirect-warnings", "--env-file", "--env-file-if-exists",
  // node:test's runner (--test) and its children (the options it passes on), watch mode (--watch)
  "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard", "--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches", "--test-coverage-functions", "--test-coverage-lines", "--experimental-test-isolation", "--test-isolation", "--watch-path", "--watch-kill-signal"]);
export const NODE_OPTIONS_FLAGS = new Set(["--enable-source-maps", "--no-warnings", "--trace-warnings", "--no-deprecation", "--trace-deprecation", "--throw-deprecation", "--pending-deprecation", "--trace-uncaught", "--preserve-symlinks", "--preserve-symlinks-main", "--experimental-require-module", "--no-experimental-require-module", "--require-module", "--no-require-module", "--experimental-detect-module", "--no-experimental-detect-module", "--experimental-import-meta-resolve", "--experimental-stream-iter", "--experimental-vm-modules", "--no-maglev", "--no-sparkplug",
  "--test", "--test-only", "--test-force-exit", "--test-update-snapshots", "--experimental-test-coverage", "--experimental-test-snapshots", "--experimental-test-module-mocks", "--watch", "--watch-preserve-output"]);
export const NODE_OPTIONS_WITH_EQUALS = new Set(["--invocation-count-for-turbofan", "--invocation-count-for-osr", "--max-old-space-size", "--max-semi-space-size", "--stack-size"]);
// node's options at their defaults, as node 24's test runner passes every option's value to its children
// (getOptionsAsFlags): words that change nothing.
const TLS_DEFAULT_CIPHERS = "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA";
export const NODE_DEFAULT_OPTION_WORDS = new Set(["--stack-trace-limit=10", "--report-signal=SIGUSR2", "--secure-heap-min=2", "--secure-heap=0", "--heap-prof-interval=524288", "--cpu-prof-interval=1000", "--trace-event-file-pattern=node_trace.${rotation}.log", "--tls-cipher-list=" + TLS_DEFAULT_CIPHERS, "--experimental-addon-modules", "--use-largepages=off", "--max-http-header-size=16384", "--node-snapshot", "--v8-pool-size=4", "--network-family-autoselection-attempt-timeout=250", "--heapsnapshot-near-heap-limit=0", "--test-random-seed=0"]);
// Options that print and exit (boot.js prints them as node does), on the command line only: NODE_OPTIONS may not have
// them (node says so, in the guest). --v8-options prints the engine's flags: the guest's V8.
export const NODE_INFO_OPTIONS = new Set(["-v", "--version", "-h", "--help", "--completion-bash"]);

/** NODE_OPTIONS' words as node splits them (ParseNodeOptionsEnvVar): at spaces, a double-quoted part one word, a
 * backslash in it escaping the next character. */
export function nodeOptionsWords(text) {
  const words = [];
  let quoted = false, fresh = true;
  for (let i = 0; i < text.length; i++) {
    let c = text[i];
    if (c === "\\" && quoted && i + 1 < text.length) c = text[++i];
    else if (c === " " && !quoted) { fresh = true; continue; }
    else if (c === '"') { quoted = !quoted; continue; }
    if (fresh) { words.push(c); fresh = false; } else words[words.length - 1] += c;
  }
  return words;
}

// The inspector's options, which host mode runs with too (the host inspector: docs/design/host-inspector.md) unless
// WEBPOD_INSPECT=guest: a flag or --opt=v (--inspect[=[host:]port], --inspect-brk, --inspect-wait), or with a value.
// (--experimental-network-inspection: js-debug's launch adds it; the host inspector has no Network domain)
export const NODE_INSPECT_FLAGS = new Set(["--inspect", "--inspect-brk", "--inspect-wait", "--experimental-network-inspection"]);
export const NODE_INSPECT_WITH_VALUE = new Set(["--inspect-port", "--debug-port", "--inspect-publish-uid"]);

/** The node option of argv (after node, up to the script) or of NODE_OPTIONS that host mode does not run with, as the
 * reason the process runs in the guest; null when there is none. In argv a word that is no option is the script. In
 * NODE_OPTIONS node stops at one and ignores the rest; this passes over it and checks the rest, so that in doubt the
 * process runs in the guest. inspect: false, the inspector's options are such options too (WEBPOD_INSPECT=guest). */
export function guestNodeOption(args, nodeOptions, inspect = true) {
  const check = (opts, inEnv) => {
    for (let i = 0; i < opts.length; i++) {
      const a = opts[i];
      if (inEnv && (!a.startsWith("-") || a === "-")) continue;
      if (a === "--" || !a.startsWith("-") || a === "-") return null;
      const eq = a.indexOf("=");
      let name = eq > 0 ? a.slice(0, eq) : a;
      if (name === "-pe") name = "-e";
      if (NODE_OPTIONS_WITH_VALUE.has(name) || (inspect && NODE_INSPECT_WITH_VALUE.has(name))) { if (eq < 0) i++; continue; }
      if (inspect && NODE_INSPECT_FLAGS.has(name)) continue;
      if (NODE_DEFAULT_OPTION_WORDS.has(a)) continue;
      if (eq < 0 ? NODE_OPTIONS_FLAGS.has(name) || (!inEnv && NODE_INFO_OPTIONS.has(name)) : NODE_OPTIONS_WITH_EQUALS.has(name)) continue;
      return "node option " + name + (inEnv ? " (NODE_OPTIONS)" : "");
    }
    return null;
  };
  return (nodeOptions ? check(nodeOptionsWords(nodeOptions), true) : null) ?? check(args, false);
}

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const abs = (p, cwd) => (p.startsWith("/") ? p : (cwd.endsWith("/") ? cwd : cwd + "/") + p).replace(/\/\.\//g, "/");

// execvp's lookup: a name with a slash is taken as is, otherwise the first executable file on PATH.
export function which(file, env, cwd, fs) {
  if (file.includes("/")) { const p = abs(file, cwd); return fs.kind(p) === "file" ? p : null; }
  for (const dir of (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":")) {
    const p = abs((dir || ".") + "/" + file, cwd);
    if (fs.kind(p) === "file") return p;
  }
  return null;
}

// `sh -c "<one simple command>"`: words, quotes without expansions; no operators, redirections,
// expansions, globs or assignments. sh would exec that command (dash and bash both do for the last
// command of -c), so running it directly is the same process tree minus one guest sh.
export function simpleCommand(s) {
  const words = [];
  let i = 0, w = null;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === " " || c === "\t") { if (w !== null) { words.push(w); w = null; } continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return null; w = (w ?? "") + s.slice(i + 1, j); i = j; continue; }
    if (c === '"') { const j = s.indexOf('"', i + 1); if (j < 0) return null; const q = s.slice(i + 1, j); if (/[$`\\!]/.test(q)) return null; w = (w ?? "") + q; i = j; continue; }
    if (/[|&;<>()$`\\*?[\]{}~#!\n\r]/.test(c)) return null;
    if (c === "=" && words.length === 0) return null;
    w = (w ?? "") + c;
  }
  if (w !== null) words.push(w);
  return words.length ? words : null;
}

// A shell script that only execs a command of fixed words with its own arguments: yarn berry's PATH wrappers (node,
// yarn, run and its packages' bins: `#!/bin/sh` then `exec "<file>" '<word>'... "$@"`). Its command's words, else null.
// sh would exec that command: run directly, it is the same process tree minus one guest sh.
export function execWrapper(text) {
  const lines = text.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const m = lines.length === 1 && /^exec[ \t]+(.+?)[ \t]+"\$@"$/.exec(lines[0]);
  return m ? simpleCommand(m[1]) : null;
}

const dec = new TextDecoder();
function shebang(head) {
  if (!head || head[0] !== 0x23 || head[1] !== 0x21) return null;
  let line = dec.decode(head.subarray(2)).split("\n")[0].trim();
  if (!line) return null;
  let parts = line.split(/[ \t]+/);
  if (base(parts[0]) === "env") { parts = parts.slice(1); if (parts[0] === "-S") parts = parts.slice(1).join(" ").split(/[ \t]+/); }
  return parts;
}
// The fallback tables' patterns (the shim's, crates/webpod-agent/src/shim.rs): a package name (node_modules/<name>, or
// @scope/name: an @ and one "/") or a file's, else, with a "/", a glob on the script's real path (* within a segment,
// ** across).
export function listedIn(patterns, script) {
  const m = /\/node_modules\/((?:@[^/]+\/)?[^/]+)/g;
  let pkg = null;
  for (let x; (x = m.exec(script)); ) pkg = x[1];
  const file = base(script).replace(/\.[^.]*$/, "");
  for (const p of patterns ?? []) {
    if (typeof p !== "string") continue;
    const name = !p.includes("/") || /^@[^/]+\/[^/]+$/.test(p);
    if (name ? p === pkg || p === file : globMatch(p, script)) return p;
  }
  return null;
}
function globMatch(p, s) {
  if (!p.length) return !s.length;
  if (p.startsWith("**")) { for (let k = 0; k <= s.length; k++) if (globMatch(p.slice(2), s.slice(k))) return true; return false; }
  if (p[0] === "*") { for (let k = 0; k <= s.length && (k === 0 || s[k - 1] !== "/"); k++) if (globMatch(p.slice(1), s.slice(k))) return true; return false; }
  return s[0] === p[0] && globMatch(p.slice(1), s.slice(1));
}

// The script node runs with argv (none for -e, -p, a REPL, stdin).
function scriptOf(argv) {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-e" || a === "-p" || a === "--eval" || a === "--print" || a === "-" || a === "--") return null;
    if (a === "-r" || a === "--require" || a === "--import" || a === "--loader" || a === "--experimental-loader") { i++; continue; }
    if (!a.startsWith("-")) return a;
  }
  return null;
}

const isElf = (h) => h && h[0] === 0x7f && h[1] === 0x45 && h[2] === 0x4c && h[3] === 0x46;
const isWasm = (h) => h && h[0] === 0 && h[1] === 0x61 && h[2] === 0x73 && h[3] === 0x6d;

// A tool launcher (wpm's): a node script whose second line is its marker (tools/resolve.js's readMarker),
//   // webpod:tool <package dir> <command>
// run on the light WASI runner as wpm's runner (tools/run.cjs) would run it through node:wasi: resolveTool's plan (the
// project's pin in .webpod/tools.json, the manifest's command, its argv with argv0, args, ${pkg} / ${cwd} / ${home},
// cwd "argv"; its env, PWD the cwd but with cwd "none"; its memoryMB). Only a command of abi wasip1 whose needs are none
// but stdin, or of abi wasix-lite whose needs are none but stdin, spawn, net and threads (wasix-lite's processes;
//: its sockets;: its threads), which the runner gives; otherwise null, and the launcher runs as the node script it is: its runner then does what the plan says
// (installs a missing package, says the plan's error, runs a node abi's main, falls back to the guest for the arguments
// the manifest sends there or the needs the host has not).
const RUNNER_NEEDS = { wasip1: new Set(["stdin"]), "wasix-lite": new Set(["stdin", "spawn", "net", "threads"]) };
export function wasiLauncher(text, real, { args, env, cwd }, fs) {
  const marker = readMarker(text);
  if (!marker) return null;
  const plan = resolveTool({ launcher: real, args: args.slice(1), env, cwd }, { text: (p) => fs.text(p), exists: (p) => fs.realpath(p) !== null });
  const can = RUNNER_NEEDS[plan.abi];
  if (plan.error || plan.missing || plan.guest || !can) return null;
  if (Object.entries(plan.needs).some(([k, v]) => v && !can.has(k))) return null;
  // (its package not checked at this boot, or its file changed size since: its runner checks it, first. Its runner's
  // WASIX child, WEBPOD_WASIX_RUN, comes after that check: taken even where the runner could not write its mark, as
  // under landlock-run --ro /, whose /tmp is read-only)
  if (plan.check && plan.check.size !== fs.size?.(plan.file) && env.WEBPOD_WASIX_RUN !== "1") return null;
  const what = marker.command + " (" + plan.pkg.name + "@" + plan.pkg.version + ")";
  // (WEBPOD_WASIX_RUN: wpm's runner's, which asked for this route: not the program's)
  const { WEBPOD_WASIX_RUN: _, ...own } = env;
  return { module: plan.file, argv: plan.argv, env: { ...own, ...plan.env }, ...(plan.memoryMB ? { memoryMB: plan.memoryMB, what } : {}) };
}

export function route({ file, args, env, cwd }, { fs, execPath, wasm, wasi, substitute, listed, shell, noGuest }, depth = 0) {
  const guest = (reason) => ({ kind: "guest", file, argv: args, reason });
  if (depth > 4) return guest("nested too deep");
  // The shell itself lives in the guest only: its name is enough. Its arguments after the script are $0, $1...: a simple
  // command has no use for them, "$@" (or exec "$@") is them from $1 on (pnpm's bin/pnpm.mjs runs its native executable
  // as sh -c 'exec "$@"' pnpm <file> <args...>).
  if (SHELLS.has(base(file)) && args.length >= 3 && args[1] === "-c") {
    if (npmGypfileFalse(args[2], env, cwd, fs)) return { kind: "answer", file, argv: args, stdout: "", via: "npm's node-gyp rebuild of a gypfile: false package" };
    if (sqlite3Install(args[2], env, cwd, fs)) return { kind: "node", file: execPath, argv: [execPath, "-e", SQLITE3_PLACEHOLDER], via: "sqlite3's install script, its addon host mode's binding" };
    if (vscodeRipgrepInstall(args[2], env, cwd, fs)) return { kind: "node", file: execPath, argv: [execPath, "-e", VSCODE_RIPGREP_PLACEHOLDER], via: "@vscode/ripgrep's postinstall, its rg @webpodjs/tool-ripgrep's" };
    if (args[2] === PORT_SCAN && env.WEBPOD_COMPAT !== "0") return { kind: "node", file: execPath, argv: [execPath, "-e", PORT_SCAN_EVAL], via: "VS Code's port scan, of host mode's /proc" };
    const words = /^[ \t]*(?:exec[ \t]+)?"\$@"[ \t]*$/.test(args[2]) ? (args.length > 4 ? args.slice(4) : null) : simpleCommand(args[2]);
    const o = { fs, execPath, wasm, wasi, substitute, listed, shell, noGuest };
    const r = words && route({ file: words[0], args: words, env, cwd }, o, depth + 1);
    if (r && r.kind !== "guest") return { ...r, via: "sh -c" };
    // (a builtin as well: echo, cd, ...)
    return hostShell(file, args[2], env, cwd, o, depth) ?? guest(r ? r.reason : "shell script");
  }
  // A pod without a guest: any other sh is the host shell (a script, sh -s, an interactive one).
  if (noGuest && shell && SHELLS.has(base(file))) return wshRoute(execPath, args.slice(1), env, "sh on the host");
  const path = which(file, env, cwd, fs);
  if (!path) return guest("not found on the host");
  const real = fs.realpath(path) ?? path;
  const node = (argv) => {
    // As the shim and pod.spawn (the SDK's route.ts): WEBPOD_NODE=guest in the child's environment.
    if (env.WEBPOD_NODE === "guest") return guest("WEBPOD_NODE=guest");
    const option = guestNodeOption(argv.slice(1), env.NODE_OPTIONS, env.WEBPOD_INSPECT !== "guest");
    if (option) return guest(option);
    const script = listed && scriptOf(argv);
    const hit = script && listed(fs.realpath(abs(script, cwd)) ?? abs(script, cwd));
    return hit ? guest(hit) : { kind: "node", file: execPath, argv: [execPath, ...argv.slice(1)] };
  };
  if (real === execPath || path === execPath) return node(args);
  const head = fs.head(path, 256);
  // A wasm program, run by the light WASI runner; WEBPOD_WASI=0 in the child's environment: not (the guest's).
  const light = wasi && env.WEBPOD_WASI !== "0";
  if (light && isWasm(head)) return { kind: "wasi", file: path, module: real, argv: args, env: { ...env, PWD: cwd } };
  // An executable of substitutes.js's EXEC table: the substitute, once fetched (null: none for it).
  const execSub = () => {
    const sub = substitute && execSubstitute(path, real, fs, args, env);
    if (!sub) return null;
    if (sub.reason) return guest(sub.reason);
    // `--version` alone: the substitute is the same version's build, which prints just that. Nothing to fetch or run
    //.
    if (sub.versionText !== undefined && args.length === 2 && args[1] === "--version") return { kind: "answer", file: path, argv: args, stdout: sub.versionText + "\n", via: sub.pkg + "@" + sub.version };
    // The first of its packages the cache or the registry has (TypeScript 7's: its own, else ours).
    let got, pkg;
    const reasons = [];
    for (pkg of sub.pkgs ?? [sub.pkg]) {
      got = substitute({ ...sub, pkg });
      if (got.dir) break;
      reasons.push(got.reason);
    }
    if (!got.dir) return guest(reasons.join("; "));
    const via = pkg + "@" + sub.version;
    // a wasm program (@webpodjs/tool-ripgrep's rg): on the light WASI runner, as a tool's launcher would run it, else
    // on node:wasi
    if (sub.wasm && light) return { kind: "wasi", file: path, module: got.dir + "/" + sub.wasm, argv: args, env: { ...env, PWD: cwd }, ...(sub.memoryMB ? { memoryMB: sub.memoryMB, what: via } : {}), via };
    if (sub.wasm) return { kind: "node", file: execPath, argv: [execPath, "-e", sub.runner, got.dir + "/" + sub.wasm, ...args.slice(1)], via };
    return { kind: "node", file: execPath, argv: sub.runner ? [execPath, "-e", sub.runner, got.dir, ...args.slice(1)] : [execPath, got.dir + "/" + sub.bin, ...args.slice(1)], ...(sub.dropEnv ? { env: dropEnv(sub.dropEnv, env) } : {}), via };
  };
  // (a placeholder of host mode's for such an executable: vscodeRipgrepInstall's; without the substitute, the script
  // it is)
  const placeholder = isPlaceholder(head) && execSub();
  if (placeholder && placeholder.kind !== "guest") return placeholder;
  const sb = shebang(head);
  if (sb) {
    const text = SHELLS.has(base(sb[0])) && head.length < 256 ? dec.decode(head) : SHELLS.has(base(sb[0])) ? fs.text(path) : null;
    const words = text && text.length < 4096 ? execWrapper(text) : null;
    if (words) {
      const r = route({ file: words[0], args: [...words, ...args.slice(1)], env, cwd }, { fs, execPath, wasm, wasi, substitute, listed, shell }, depth + 1);
      return r.kind === "guest" ? guest(r.reason) : { ...r, via: "exec wrapper" };
    }
    if (noGuest && shell && SHELLS.has(base(sb[0]))) return wshRoute(execPath, [...sb.slice(1), path, ...args.slice(1)], env, "a shell script on the host");
    if (noGuest && shell && base(sb[0]) === "env" && SHELLS.has(base(sb[1] ?? ""))) return wshRoute(execPath, [...sb.slice(2), path, ...args.slice(1)], env, "a shell script on the host");
    if (base(sb[0]) !== "node") return guest("interpreter " + sb[0]);
    const n = node([execPath, ...sb.slice(1), path, ...args.slice(1)]);
    // A tool launcher's program, where node would run the launcher on the host (not WEBPOD_NODE=guest, a fallback
    // table's script, a node option for the guest).
    const own = light && n.kind === "node" ? (head.length < 256 ? dec.decode(head) : fs.text(path)?.slice(0, 4096)) : null;
    const tool = own && wasiLauncher(own, real, { args, env, cwd }, fs);
    return tool ? { kind: "wasi", file: path, ...tool, via: "launcher" } : n;
  }
  if (isElf(head)) {
    // landlock-run (landlock.js): its answer, or its command with one more layer of rules (landlock: the layers, the
    // command's own after this one). A command that runs in the guest: the launcher with it, there.
    const ll = landlockRun(path, real, args, fs, cwd);
    if (ll?.answer) return { kind: "answer", file: path, argv: args, ...ll.answer, via: "landlock-run" };
    if (ll) {
      const r = route({ file: ll.argv[0], args: ll.argv, env, cwd }, { fs, execPath, wasm, wasi, substitute, listed, shell, noGuest }, depth + 1);
      // Its command's file (a landlock-run's after it: that one's), which the new layer must let it execute, as the
      // launcher's execvp: else its failure; landlockExec: for the layers it inherits (the spawning process's).
      const prog = which(ll.argv[0], env, cwd, fs), exe = r.landlockExec ?? (prog && (fs.realpath(prog) ?? prog));
      if (exe && !executable(ll.layer, exe)) return { kind: "answer", file: path, argv: args, code: 125, stdout: "", stderr: "landlock-run: execvp " + ll.argv[0] + ": Permission denied\n", via: "landlock-run" };
      // (and its node there in the guest's: the shim's host process would not be confined)
      return r.kind === "guest" ? { ...guest(r.reason), env: { ...env, WEBPOD_NODE: "guest" } } : { ...r, landlock: [ll.layer, ...(r.landlock ?? [])], ...(exe ? { landlockExec: exe } : {}), via: "landlock-run" };
    }
    const sub = execSub();
    if (sub) return sub;
    for (const t of WASI_TABLE) {
      if (!t.test.test(real) && !t.test.test(path)) continue;
      let version;
      try { version = JSON.parse(fs.text(t.pkg(t.test.test(path) ? path : real)) ?? "null")?.version; } catch {}
      const w = version && t.name + "@" + version;
      if (w && wasm.has(w)) return { kind: "wasi", file: path, wasm: w, argv: args };
      return guest("no wasm build " + (w || t.name));
    }
    return guest("native executable");
  }
  return guest("not a host program");
}

// sh -c of a script of host-sh.js's subset: its runner, a host node process (sh only: the guest's sh is busybox
// ash, whose semantics the runner has). Not when more of its commands run in the guest than on the host: the guest's
// sh, which starts those there, costs less then (a guest process for each from the host, against one for the script
// and a round trip to the host for each node command); an estimate, with this environment and directory (not what the
// script's export or cd make of them: each command is routed as it runs). Not with WEBPOD_HOST_SH=0 or WEBPOD_NODE=guest
// in its environment. In a pod without a guest (noGuest) always the host shell (wsh.js), whose commands that are no
// host programs are not found there. The runner's argv is the script (its source is its Worker's, host-sh.js's SHELL_EVAL), its
// environment the script's but for node's own variables, NODE_<x> as WEBPOD_SH_NODE_<x> (its commands get them back).
function hostShell(file, script, env, cwd, o, depth) {
  // (no guest: the host shell, whose language is all of sh's)
  if (o.noGuest && o.shell) return wshRoute(o.execPath, ["-c", script], env, "sh -c on the host");
  if (!o.shell || base(file) !== "sh" || env.WEBPOD_HOST_SH === "0" || env.WEBPOD_NODE === "guest") return null;
  const plan = shellPlan(script, env, cwd);
  if (!plan) return null;
  let host = 0, inGuest = 0;
  // (an executable with a substitute counted as the host's: where it runs once fetched)
  for (const c of shellCommands(plan)) route({ file: c[0], args: c, env, cwd }, { ...o, substitute: o.substitute && (() => ({ dir: "/" })) }, depth + 1).kind === "guest" ? inGuest++ : host++;
  if (inGuest > host && !o.noGuest) return null;
  const own = {};
  for (const [k, v] of Object.entries(env)) own[k.startsWith("NODE_") ? "WEBPOD_SH_" + k : k] = v;
  return { kind: "node", file: o.execPath, argv: [o.execPath, "-e", SHELL_EVAL, "--", script], env: own, via: "sh -c on the host" };
}

// The host shell (wsh.js) with sh's arguments: a host node process, node's own variables WEBPOD_SH_NODE_<x> for it (its
// commands get them back).
function wshRoute(execPath, shArgs, env, via) {
  const own = {};
  for (const [k, v] of Object.entries(env)) own[k.startsWith("NODE_") ? "WEBPOD_SH_" + k : k] = v;
  return { kind: "node", file: execPath, argv: [execPath, "-e", WSH_EVAL, "--", ...shArgs], env: own, via };
}

// VS Code's extension host maps the ports of /proc/net/tcp to their processes with this pipeline (its
// extHostTunnelService.ts, every 2 s or so): the socket links of /proc/<pid>/fd. Host mode's /proc has the host
// processes' (proc-vfs.js), which the guest's sh would not see, nor a pod without a guest run (no ls or grep there):
// a host node process prints them as `ls -l` would (what VS Code's parse reads: "/proc/<pid>/fd/<n> -> socket:[<inode>]"),
// grep's exit 1 when there is none. WEBPOD_COMPAT=0 in its environment: not.
const PORT_SCAN = "ls -l /proc/[0-9]*/fd/[0-9]* | grep socket:";
const PORT_SCAN_EVAL = "const fs = require(\"fs\"), out = []; for (const pid of fs.readdirSync(\"/proc\").filter((n) => /^\\d+$/.test(n))) { let fds = []; try { fds = fs.readdirSync(\"/proc/\" + pid + \"/fd\"); } catch { continue; } for (const fd of fds) { let t; try { t = fs.readlinkSync(\"/proc/\" + pid + \"/fd/\" + fd); } catch { continue; } if (t.startsWith(\"socket:\")) out.push(\"lrwx------ 1 root root 64 Jan  1 00:00 /proc/\" + pid + \"/fd/\" + fd + \" -> \" + t); } } if (out.length) process.stdout.write(out.join(\"\\n\") + \"\\n\"); else process.exitCode = 1;";

// npm's default install script of a node-gyp package (@npmcli/run-script: a binding.gyp, no install or preinstall
// script) is `node-gyp rebuild`, through sh. npm 10 and 11 leave it out for a package whose package.json says
// "gypfile": false only when its manifest came from the registry; a lockfile's entries do not keep the field, so an
// install from one runs it (better-sqlite3 13, whose builds are in its package). node-gyp then needs Python and make,
// which the guest has not: npm install and npm ci exited 1. That one command of such a package exits 0 here,
// as npm's install without a lockfile skips it (WEBPOD_COMPAT=0 in its environment: not). npm's issue:
// https://github.com/npm/cli/issues/9837.
const NPM_GYP = "node-gyp rebuild";
function npmGypfileFalse(command, env, cwd, fs) {
  if (command !== NPM_GYP || env.npm_lifecycle_event !== "install" || env.npm_lifecycle_script !== NPM_GYP || env.WEBPOD_COMPAT === "0" || !cwd) return false;
  const dir = cwd.replace(/\/$/, "");
  let pkg = null;
  try { pkg = JSON.parse(fs.text(dir + "/package.json") ?? "null"); } catch {}
  return pkg?.gypfile === false && !pkg.scripts?.install && !pkg.scripts?.preinstall && fs.head(dir + "/binding.gyp", 1) !== null;
}

// sqlite3's install script (node-sqlite3 5.x, 6.x): prebuild-install (5.1.7, 6.x) or node-pre-gyp (5.0, 5.1.0 to 5.1.6) download
// its addon from GitHub's releases (no CORS: not from a browser), or node-gyp builds it (the guest has no Python and
// make): npm install failed. What a host process loads for that addon is host mode's binding (impl-node-sqlite3.js),
// for the path the package's loader asks for: the script runs as a host node script that writes a placeholder there
// (bindings' build/Release/node_sqlite3.node, node-pre-gyp's lib/binding/napi-v<n>-<platform>-<libc>-<arch>, as its
// find() says), which regular node cannot load (WEBPOD_NODE=guest: npm rebuild sqlite3 builds the addon in the guest).
// Not with WEBPOD_COMPAT=0 or WEBPOD_NODE=guest in its environment.
const SQLITE3_INSTALL = new Set(["prebuild-install -r napi || node-gyp rebuild", "node-pre-gyp install --fallback-to-build"]);
function sqlite3Install(command, env, cwd, fs) {
  if (!SQLITE3_INSTALL.has(command) || env.npm_lifecycle_event !== "install" || env.WEBPOD_COMPAT === "0" || env.WEBPOD_NODE === "guest" || !cwd) return false;
  let pkg = null;
  try { pkg = JSON.parse(fs.text(cwd.replace(/\/$/, "") + "/package.json") ?? "null"); } catch {}
  return pkg?.name === "sqlite3" && /^[56]\./.test(pkg.version ?? "") && pkg.scripts?.install === command;
}
const SQLITE3_PLACEHOLDER = [
  "const fs = require('fs'), path = require('path');",
  "const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));",
  "const to = pkg.binary && pkg.binary.module_path ? require('@mapbox/node-pre-gyp').find(path.resolve('package.json')) : 'build/Release/node_sqlite3.node';",
  "fs.mkdirSync(path.dirname(to), { recursive: true });",
  "fs.writeFileSync(to, 'webpod: no addon, a placeholder: host processes load host mode\\'s binding of sqlite3 for it; regular node cannot (npm rebuild sqlite3 builds the addon)\\n');",
].join("\n");

// @vscode/ripgrep's postinstall (up to 1.17: node ./lib/postinstall.js; 1.18 on has a platform package and none) downloads
// ripgrep from GitHub's releases (no CORS: not from a browser) into its bin/rg: npm install failed. Host processes run
// @webpodjs/tool-ripgrep's rg for it (substitutes.js EXEC): the script runs as a host node script that writes a
// placeholder there, a shell script that is that substitute on the host (isPlaceholder) and in the guest runs rg from
// PATH (the image's, or a tool package's launcher). Not with WEBPOD_COMPAT=0 or WEBPOD_NODE=guest in its environment.
const VSCODE_RIPGREP_INSTALL = "node ./lib/postinstall.js";
function vscodeRipgrepInstall(command, env, cwd, fs) {
  if (command !== VSCODE_RIPGREP_INSTALL || env.npm_lifecycle_event !== "postinstall" || env.WEBPOD_COMPAT === "0" || env.WEBPOD_NODE === "guest" || !cwd) return false;
  let pkg = null;
  try { pkg = JSON.parse(fs.text(cwd.replace(/\/$/, "") + "/package.json") ?? "null"); } catch {}
  return pkg?.name === "@vscode/ripgrep" && pkg.scripts?.postinstall === command;
}
const VSCODE_RIPGREP_PLACEHOLDER = [
  "const fs = require('fs');",
  "fs.mkdirSync('bin', { recursive: true });",
  "fs.writeFileSync('bin/rg', " + JSON.stringify("#!/bin/sh\n" + PLACEHOLDER + " of ripgrep: host processes run @webpodjs/tool-ripgrep's rg for it, the guest rg from PATH\nexec rg \"$@\"\n") + ", { mode: 0o755 });",
  "fs.chmodSync('bin/rg', 0o755);",
].join("\n");

// The route fs on a VFS of impl-fs.js (MountVfs / P9Vfs).
export function vfsRouteFs(vfs) {
  const S_IFMT = 0o170000, S_IFREG = 0o100000, S_IFDIR = 0o40000;
  const read = (p, n) => { const fd = vfs.open(p, 0, 0); try { const b = new Uint8Array(n); const k = vfs.read(fd, b, 0, n, 0); return b.subarray(0, k); } finally { vfs.close(fd); } };
  return {
    kind: (p) => { try { const st = vfs.stat(p, true); const t = st.mode & S_IFMT; return t === S_IFDIR ? "dir" : t === S_IFREG && st.mode & 0o111 ? "file" : null; } catch { return null; } },
    head: (p, n) => { try { return read(p, n); } catch { return null; } },
    text: (p) => { try { const st = vfs.stat(p, true); return dec.decode(read(p, st.size)); } catch { return null; } },
    realpath: (p) => { try { return vfs.realpath(p); } catch { return null; } },
    size: (p) => { try { return vfs.stat(p, true).size; } catch { return null; } },
  };
}
