import type { BackendSpawnRequest } from "../types.js";

/** node options the host cannot honour (design §11.1): such a process runs in the guest. */
const GUEST_OPTIONS = /^--(?:inspect|debug|prof|cpu-prof|heap-prof|build-snapshot|experimental-sea-config|perf-|jitless|interpreted-frames-native-stack)/;

export type TopRoute = { runner: "host"; argv: string[]; cwd: string } | { runner: "guest"; reason: string };

export interface RouteContext {
  execPath: string;
  /** Commands the SDK entry starts as host node: name -> argv after execPath (scripts of the image). */
  commands: Record<string, string[]>;
  /** Where host processes may run: the shared workspace's mount point, and the other shares' (`$HOME`, /tmp). */
  workspace: string;
  shares?: string[];
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * Where a process the app starts (`pod.spawn`) runs, once at its start;
 * null when it is not a host program at all (no fallback to report).
 */
export function routeTopLevel(req: BackendSpawnRequest, ctx: RouteContext): TopRoute | null {
  const name = req.command.includes("/") ? (req.command === ctx.execPath ? "node" : null) : req.command;
  const prefix = name === null ? undefined : ctx.commands[name];
  if (prefix === undefined) return null;
  const guest = (reason: string): TopRoute => ({ runner: "guest", reason });
  const mode = req.env?.WEBPOD_NODE;
  if (mode === "guest") return guest("WEBPOD_NODE=guest");
  if (req.pty) return guest("pty");
  if (req.user !== undefined) return guest("user");
  const cwd = req.cwd ?? ctx.workspace;
  if (!cwd.startsWith("/") || ![ctx.workspace, ...(ctx.shares ?? [])].some((d) => inside(cwd, d))) return guest(`cwd outside ${ctx.workspace}`);
  // node's own options come before the script (or -e / -p); npm's argv has none of node's.
  if (name === "node") {
    for (const a of req.args) {
      if (!a.startsWith("-")) break;
      if (GUEST_OPTIONS.test(a)) return guest(`node option ${a.split("=")[0]}`);
      if (a === "-e" || a === "-p" || a === "--eval" || a === "--print" || a === "-r" || a === "--require" || a === "--") break;
    }
  }
  return { runner: "host", argv: [ctx.execPath, ...prefix, ...req.args], cwd };
}
