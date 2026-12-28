import type { BackendSpawnRequest } from "../types.js";

/**
 * The node options host mode runs with: the shim's allowlist (crates/webpod-agent/src/shim.rs plan()), as
 * host-exec's spawn-route.js has it for a host process's children, and the inspector's (below). Any other option (--check, ...)
 * runs the process in the guest instead of being ignored on the host. With a value (`--opt v` or
 * `--opt=v`), without, or `--opt=v` only.
 */
const WITH_VALUE = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--experimental-loader", "--loader", "--input-type", "-C", "--conditions", "--title", "--disable-warning", "--unhandled-rejections", "--dns-result-order", "--experimental-default-type", "--redirect-warnings", "--env-file", "--env-file-if-exists",
  // node:test's runner (--test) and what it passes on to its children; watch mode (--watch)
  "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard", "--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches", "--test-coverage-functions", "--test-coverage-lines", "--experimental-test-isolation", "--test-isolation", "--watch-path", "--watch-kill-signal"]);
const FLAGS = new Set(["--enable-source-maps", "--no-warnings", "--trace-warnings", "--no-deprecation", "--trace-deprecation", "--throw-deprecation", "--pending-deprecation", "--trace-uncaught", "--preserve-symlinks", "--preserve-symlinks-main", "--experimental-require-module", "--no-experimental-require-module", "--require-module", "--no-require-module", "--experimental-detect-module", "--no-experimental-detect-module", "--experimental-import-meta-resolve", "--experimental-stream-iter", "--experimental-vm-modules", "--no-maglev", "--no-sparkplug",
  "--test", "--test-only", "--test-force-exit", "--test-update-snapshots", "--experimental-test-coverage", "--experimental-test-snapshots", "--experimental-test-module-mocks", "--watch", "--watch-preserve-output"]);
const WITH_EQUALS = new Set(["--invocation-count-for-turbofan", "--invocation-count-for-osr", "--max-old-space-size", "--max-semi-space-size", "--stack-size"]);
/**
 * The inspector's options, which host mode runs with too (the host inspector, docs/design/host-inspector.md) unless
 * WEBPOD_INSPECT=guest: flags or --opt=v, and options with a value. As host-exec's spawn-route.js has them.
 */
const INSPECT_FLAGS = new Set(["--inspect", "--inspect-brk", "--inspect-wait", "--experimental-network-inspection"]);
const INSPECT_WITH_VALUE = new Set(["--inspect-port", "--debug-port", "--inspect-publish-uid"]);
/** Options that print and exit (host-exec's boot prints them as node does), on the command line only (not NODE_OPTIONS). */
const INFO = new Set(["-v", "--version", "-h", "--help", "--completion-bash"]);

/** NODE_OPTIONS' words as node splits them: at spaces, a double-quoted part one word, a backslash in it escaping the next character. */
function nodeOptionsWords(text: string): string[] {
  const words: string[] = [];
  let quoted = false;
  let fresh = true;
  for (let i = 0; i < text.length; i++) {
    let c = text[i]!;
    if (c === "\\" && quoted && i + 1 < text.length) c = text[++i]!;
    else if (c === " " && !quoted) {
      fresh = true;
      continue;
    } else if (c === '"') {
      quoted = !quoted;
      continue;
    }
    if (fresh) {
      words.push(c);
      fresh = false;
    } else words[words.length - 1] += c;
  }
  return words;
}

/**
 * The option of argv (node's own, before the script) or NODE_OPTIONS that sends node to the guest, as the reason. In
 * argv a word that is no option is the script. In NODE_OPTIONS node stops at one and ignores the rest; this passes over
 * it and checks the rest, so that in doubt the process runs in the guest.
 */
function guestNodeOption(args: string[], nodeOptions: string | undefined, inspect = true): string | null {
  const check = (opts: string[], inEnv: boolean): string | null => {
    for (let i = 0; i < opts.length; i++) {
      const a = opts[i]!;
      if (inEnv && (!a.startsWith("-") || a === "-")) continue;
      if (a === "--" || !a.startsWith("-") || a === "-") return null;
      const eq = a.indexOf("=");
      let name = eq > 0 ? a.slice(0, eq) : a;
      if (name === "-pe") name = "-e";
      if (WITH_VALUE.has(name) || (inspect && INSPECT_WITH_VALUE.has(name))) {
        if (eq < 0) i++;
        continue;
      }
      if (inspect && INSPECT_FLAGS.has(name)) continue;
      if (eq < 0 ? FLAGS.has(name) || (!inEnv && INFO.has(name)) : WITH_EQUALS.has(name)) continue;
      return `node option ${name}${inEnv ? " (NODE_OPTIONS)" : ""}`;
    }
    return null;
  };
  return (nodeOptions ? check(nodeOptionsWords(nodeOptions), true) : null) ?? check(args, false);
}

/** npm's commands that print a path or a setting, the same on the host with its global switch (npm root -g); and config's. */
const NPM_PRINTS = new Set(["root", "prefix", "bin", "get", "help"]);
const NPM_CONFIG_PRINTS = new Set([undefined, "get", "list", "ls"]);

/** An npm setting from the environment (npm_config_<key>, in any case, as npm reads it). */
function npmEnv(env: Record<string, string | undefined> | undefined, key: string): string | undefined {
  for (const [k, v] of Object.entries(env ?? {})) if (k.toLowerCase() === `npm_config_${key}` && v) return v;
  return undefined;
}

/**
 * Why a package manager's command on its global packages runs in the guest, else null: npm's with its global
 * switch (-g, --global, --location=global, npm_config_global, npm_config_location), but those that only print a path or
 * a setting (a global one's set writes the global npmrc, /usr/local/etc/npmrc), and npm link (its global folder,
 * without -g too); yarn 1's global (but its bin and dir), link and unlink, and global of corepack's yarn (yarn 1's when
 * corepack picks one; berry has no global).
 * Their folders are the guest's /usr/local, which host processes see as the image's, read-only: an install there failed
 * with EROFS once npm had written its cache (too late to run it again in the guest), and what the guest installed there
 * is not in it. `script` is what node runs (npm's bin/npm-cli.js, yarn 1's bin/yarn.js), `args` its arguments; the
 * command is their first word that is no option.
 */
export function globalCommand(script: string, args: string[], env: Record<string, string | undefined> | undefined): string | null {
  const words = args.filter((a) => !a.startsWith("-"));
  if (/\/npm\/bin\/npm-cli\.js$/.test(script)) {
    if (words[0] === "link" || words[0] === "ln") return "npm link: the global packages are the guest's (/usr/local)";
    let global = /^true$/i.test(npmEnv(env, "global") ?? "") || npmEnv(env, "location") === "global";
    for (let i = 0; i < args.length && args[i] !== "--"; i++) {
      const a = args[i]!;
      if (a === "-g" || a === "--global" || a === "--global=true") global = true;
      else if (a === "--no-global" || a === "--global=false") global = false;
      else if (a === "--location" || a.startsWith("--location=")) global = (a === "--location" ? args[i + 1] : a.slice(11)) === "global";
    }
    const prints = NPM_PRINTS.has(words[0] ?? "") || ((words[0] === "config" || words[0] === "c") && NPM_CONFIG_PRINTS.has(words[1]));
    return global && !prints ? "npm -g: the global packages are the guest's (/usr/local)" : null;
  }
  const yarn1 = /\/bin\/yarn(?:\.js|pkg)$/.test(script);
  if (yarn1 || /\/corepack\/dist\/yarn(?:pkg)?\.js$/.test(script)) {
    if (words[0] === "global" && words[1] !== "bin" && words[1] !== "dir") return "yarn global: the global packages are the guest's (/usr/local)";
    if (yarn1 && (words[0] === "link" || words[0] === "unlink")) return "yarn link: the links are the guest's (/usr/local/share/.config/yarn/link)";
  }
  return null;
}

/**
 * A host route; `tool`: the wpm launcher it runs (`argv` runs it as the node script it is), whose program the controller
 * starts on host-exec's WASI runner where it can (HostExecController._toolPlan).
 */
export type TopRoute = { runner: "host"; argv: string[]; cwd: string; tool?: string } | { runner: "guest"; reason: string };

/**
 * wpm's launchers the controller knows (HostExecController's tool index), for pod.spawn of a tool's command: what the
 * directories of PATH have, read ahead, since a spawn is routed at once.
 */
export interface ToolIndex {
  /** Directories of PATH in the workspace or a share -> the commands with a launcher there (wpm's, by its marker). */
  launchers: Record<string, string[]>;
  /**
   * The other directories of PATH (the guest's) -> those of the launchers' commands they have, which come first there. A
   * directory not listed is not known (the guest not up yet): a command PATH reaches it before a launcher runs in the
   * guest, as before.
   */
  guest: Record<string, string[]>;
}

export interface RouteContext {
  execPath: string;
  /** Commands the SDK entry starts as host node: name -> argv after execPath (scripts of the image). */
  commands: Record<string, string[]>;
  /** Where host processes may run: the shared workspace's mount point, and the other shares' (`$HOME`, /tmp). */
  workspace: string;
  shares?: string[];
  /** A host-only pod's (no guest): `sh -c` runs on the host too (hostShellRoute). */
  noGuest?: true;
  /** The tool index (toolLauncher) and the PATH of a spawn without one of its own (the controller's env's). */
  tools?: ToolIndex;
  path?: string;
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * The wpm launcher `req.command` names, as the guest's PATH lookup finds it (its own PATH, else ctx.path): a launcher of
 * the index in the first directory that has the command; null when another program comes first, or a directory before
 * it is not known.
 */
export function toolLauncher(req: BackendSpawnRequest, ctx: RouteContext): string | null {
  const index = ctx.tools;
  if (!index) return null;
  if (req.command.includes("/")) {
    const at = req.command.lastIndexOf("/"), dir = req.command.slice(0, at) || "/";
    return req.command.startsWith("/") && index.launchers[dir]?.includes(req.command.slice(at + 1)) ? req.command : null;
  }
  for (const dir of (req.env?.PATH ?? ctx.path ?? "").split(":")) {
    const here = index.launchers[dir];
    if (here) {
      if (here.includes(req.command)) return `${dir}/${req.command}`;
      continue;
    }
    const theirs = index.guest[dir];
    if (!theirs || theirs.includes(req.command)) return null;
  }
  return null;
}

/**
 * Where a process the app starts (`pod.spawn`) runs, once at its start;
 * null when it is not a host program at all (no fallback to report).
 */
export function routeTopLevel(req: BackendSpawnRequest, ctx: RouteContext): TopRoute | null {
  const name = req.command.includes("/") ? (req.command === ctx.execPath ? "node" : null) : req.command;
  const prefix = name === null ? undefined : ctx.commands[name];
  const tool = prefix === undefined ? toolLauncher(req, ctx) : null;
  if (prefix === undefined && !tool) return null;
  const guest = (reason: string): TopRoute => ({ runner: "guest", reason });
  const mode = req.env?.WEBPOD_NODE;
  if (mode === "guest") return guest("WEBPOD_NODE=guest");
  // (a host-only pod's terminals are the host's: docs/design/host-terminal.md)
  if (req.pty && !ctx.noGuest) return guest("pty");
  if (req.user !== undefined) return guest("user");
  const cwd = req.cwd ?? ctx.workspace;
  if (!cwd.startsWith("/") || ![ctx.workspace, ...(ctx.shares ?? [])].some((d) => inside(cwd, d))) return guest(`cwd outside ${ctx.workspace}`);
  // node's own options come before the script (or -e / -p); npm's argv has none of node's, NODE_OPTIONS may.
  const option = guestNodeOption(name === "node" ? req.args : [], req.env?.NODE_OPTIONS, req.env?.WEBPOD_INSPECT !== "guest");
  if (option) return guest(option);
  // (a launcher is a node script: what the guest's node shim would run on the host)
  if (tool) return { runner: "host", argv: [ctx.execPath, tool, ...req.args], cwd, tool };
  const global = prefix!.length > 0 ? globalCommand(prefix![0]!, req.args, req.env) : null;
  if (global) return guest(global);
  return { runner: "host", argv: [ctx.execPath, ...prefix!, ...req.args], cwd };
}

/**
 * What a host-only pod's host processes evaluate for `sh` (host-exec's wsh.js, WSH_EVAL there): the host shell's source
 * its Worker has. sh's arguments come after `--`.
 */
export const WSH_EVAL = 'eval(globalThis[Symbol.for("webpod.host")].wsh)';

const SHELLS = new Set(["sh", "/bin/sh", "/usr/bin/sh", "ash", "/bin/ash", "bash", "/bin/bash", "/usr/bin/bash", "dash", "/bin/dash"]);

/**
 * `sh` in a host-only pod (no guest's sh): the host shell (docs/design/host-terminal.md, section 4), a host node
 * process, with sh's arguments (`-c`, a script, none: interactive on a terminal, `pty`), whose commands that are no host
 * programs are not found (127); null when it is no shell; a reason when it cannot run on the host at all (a user, a cwd
 * outside the mounts).
 */
export function hostShellRoute(req: BackendSpawnRequest, ctx: Omit<RouteContext, "commands">): { argv: string[]; cwd: string; env: Record<string, string> } | { reason: string } | null {
  if (!SHELLS.has(req.command)) return null;
  if (req.user !== undefined) return { reason: "a user" };
  const cwd = req.cwd ?? ctx.workspace;
  if (!cwd.startsWith("/") || ![ctx.workspace, ...(ctx.shares ?? [])].some((d) => inside(cwd, d))) return { reason: `a cwd outside ${ctx.workspace}` };
  // node's own variables are not the shell's: its commands get them back (wsh.js).
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.env ?? {})) env[k.startsWith("NODE_") ? `WEBPOD_SH_${k}` : k] = v;
  return { argv: [ctx.execPath, "-e", WSH_EVAL, "--", ...req.args], cwd, env };
}
