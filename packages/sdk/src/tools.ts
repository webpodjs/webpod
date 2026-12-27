import { WebPodError } from "./errors.js";
import type { ExecResult, SpawnOptions } from "./types.js";

/** Where the node images carry wpm (and a host-only pod's tree: the controller's). */
export const WPM = "/usr/local/lib/node_modules/@webpodjs/wpm/bin/wpm.cjs";

/**
 * A host-only pod's default tools (HostExecOptions.defaultTools, docs/design/host-terminal.md 5.2): uutils coreutils,
 * busybox's applets (grep, sed, awk, find, xargs, diff, tar, ...), their commands after the others on PATH (the host
 * shell's builtins in /usr/bin come first), as in the images; ripgrep and jq, whose packages' commands come first (their
 * install keeps them there: a first rg finds its launcher where it was).
 */
const COREUTILS = ["coreutils","b2sum","base32","base64","basename","basenc","cat","cksum","comm","cp","csplit","cut","date","dd","dir","dircolors","dirname","echo","expand","expr","factor","false","fmt","fold","head","join","link","ln","ls","md5sum","mkdir","mktemp","mv","nl","numfmt","od","paste","pathchk","pr","printenv","printf","ptx","pwd","readlink","realpath","rm","rmdir","seq","sha1sum","sha224sum","sha256sum","sha384sum","sha512sum","shred","shuf","sleep","sort","split","sum","tac","tail","tee","test","touch","tr","true","truncate","tsort","unexpand","uniq","unlink","vdir","wc","yes"];
const BUSYBOX = ["awk", "bunzip2", "bzcat", "bzip2", "cmp", "diff", "egrep", "fgrep", "find", "grep", "gunzip", "gzip", "hexdump", "less", "patch", "sed", "strings", "tar", "unzip", "vi", "xargs", "xxd", "zcat"];
export const DEFAULT_TOOLS: ToolLock[] = [
  { name: "@webpodjs/tool-coreutils", version: "0.13.0-wp.1", integrity: "sha512-Ja0mpblCou+Z/EhUm77DNcIYq1sJ7otrAUBwkz0tXOuWTqbWQT4ch5WhoP4ltQhNB+Jw6OsLU2DJXf9Ry8/mjA==", commands: COREUTILS, low: COREUTILS },
  { name: "@webpodjs/tool-busybox", version: "1.37.0-wp.2", integrity: "sha512-hLX379SqDyXiR98KjLeeViRm61iu1QqE/K0AkKTJhfuND8l5132939IB7hQ/vh0R0vDaq/gcQnvXf4bWpW0tWQ==", commands: BUSYBOX, low: BUSYBOX },
  { name: "@webpodjs/tool-ripgrep", version: "16.0.0-wp.1", integrity: "sha512-nXmNcGsKyd3EnIWw1p+3LmryadtLv6rGGDrLQPe1T+4DFHLsVqFdFI1wtEzN1CpZ/rbIiWm3h1u/y/c70/kEaw==", commands: ["rg"] },
  { name: "@webpodjs/tool-jq", version: "1.8.2-wp.1", integrity: "sha512-fv1jyeS0H+fuMM+An6QWiz5U1j3EDKPz1VNgR7W3ZRWaMZ49DJq+TeFyxhAXJom712clKL+kKYdS1oYb2pVbKQ==", commands: ["jq"] },
];

/** A tool package of a pod (`wpm list`). */
export interface ToolPackage {
  name: string;
  version: string;
  integrity: string;
  /** `wasip1`, `wasix-lite` or `node` (null: not downloaded yet). */
  abi: string | null;
  commands: string[];
  /** Those of its commands after the image's own programs on `PATH` (`$HOME/.webpod/bin-low`). */
  low?: string[];
  /** Whether one of its commands runs this version by default. */
  default: boolean;
  /** Bytes unpacked (0: not downloaded yet). */
  size: number;
  license?: string;
  source?: string;
  /** Registered with its integrity (`register`, an image's build.json `tools`), downloaded on first use. */
  lazy?: string;
}

/** A tool package pinned by version and integrity: an image's build.json `tools`, `BootOptions.tools`. */
export interface ToolLock {
  name: string;
  version: string;
  integrity: string;
  commands: string[];
  /**
   * Those of `commands` that come after the image's own programs on `PATH` (`$HOME/.webpod/bin-low`: the
   * manifest's `"shadow": false`, coreutils' `ls` and `cat`); `wpm install --json` prints them. Without it
   * `register` puts every command before them.
   */
  low?: string[];
}

/** What a command runs (`wpm which`), for a directory. */
export interface ToolCommand {
  command: string;
  /** Its launcher (`$HOME/.webpod/bin/<command>`): what runs it. `file` is the program the launcher runs, not one to run. */
  launcher: string;
  package: string | null;
  version: string | null;
  abi: string | null;
  file: string | null;
  installed: boolean;
  /** The project's .webpod/tools.json that picks the version. */
  pinnedBy?: string;
}

export interface ToolOptions {
  /** The directory wpm runs in: its .webpod/tools.json (default /workspace). */
  cwd?: string;
  /** `--save`: pin what is installed in the nearest .webpod/tools.json. */
  save?: boolean;
  /** `--force`: take commands another package has. */
  force?: boolean;
}

/**
 * The pod's tool packages (docs/host-exec.md, "Tools (wpm)"): wpm run in the pod, on the host with
 * hostExec, else by the guest's node. Its downloads are the pod's: through the net Worker, under its
 * routes and deny rules; the page sends no request.
 */
export interface PodTools {
  /**
   * Installs packages: specs (`git`, `git@2.52.0-wp.1`, `@scope/name`), or locks, each checked against
   * its integrity (an image's build.json `tools`: what `register` made lazy, downloaded now, for an app
   * that must work offline); none: what the nearest .webpod/tools.json pins.
   */
  install(specs?: string | Array<string | ToolLock>, options?: ToolOptions): Promise<ToolPackage[]>;
  /** Launchers for locked packages, downloaded on their first use (an image's build.json `tools`). */
  register(locks: ToolLock[], options?: Pick<ToolOptions, "force">): Promise<ToolPackage[]>;
  list(): Promise<ToolPackage[]>;
  /** Removes packages (a name, a command, or name@version), with the launchers only they had. */
  remove(names: string | string[]): Promise<string[]>;
  /** What `command` runs in `options.cwd`; null when it is no tool's. */
  which(command: string, options?: Pick<ToolOptions, "cwd">): Promise<ToolCommand | null>;
}

type Exec = (command: string, args: string[], options: SpawnOptions) => Promise<ExecResult>;

export function podTools(exec: Exec): PodTools {
  const wpm = async <T>(op: string, args: string[], cwd = "/workspace"): Promise<T> => {
    const r = await exec("node", [WPM, op, ...args, "--json"], { cwd });
    let out: Record<string, unknown> | null = null;
    try {
      out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
    } catch {
      // not wpm's output
    }
    if (out && typeof out === "object" && op in out && r.code === 0) return out[op] as T;
    const message = (out?.error as { message?: string } | undefined)?.message ?? (r.stderr.trim() || `exit ${r.code}`);
    if (/Cannot find module|MODULE_NOT_FOUND/.test(r.stderr)) throw new WebPodError("UNSUPPORTED", `this pod's image has no wpm (${WPM}): the node and node-fast images carry it`);
    throw new WebPodError("EINVAL", `wpm ${op}: ${message.replace(/^wpm: /, "")}`);
  };
  const flags = (o: ToolOptions = {}) => [...(o.save ? ["--save"] : []), ...(o.force ? ["--force"] : [])];
  const isLock = (x: unknown): x is ToolLock => typeof x === "object" && x !== null && typeof (x as ToolLock).name === "string";
  return {
    async install(specs = [], options = {}) {
      const list = Array.isArray(specs) ? specs : [specs];
      const names = list.filter((s): s is string => typeof s === "string");
      const out: ToolPackage[] = names.length || !list.length ? await wpm("install", [...flags(options), ...names], options.cwd) : [];
      for (const l of list.filter(isLock)) out.push(...(await wpm<ToolPackage[]>("install", [...flags(options), "--integrity", l.integrity, `${l.name}@${l.version}`], options.cwd)));
      return out;
    },
    register: (locks, options = {}) => (locks.length ? wpm("install", [...flags(options), "--lazy", JSON.stringify(locks)]) : Promise.resolve([])),
    list: () => wpm("list", []),
    remove: (names) => wpm("remove", Array.isArray(names) ? names : [names]),
    async which(command, options = {}) {
      try {
        return await wpm<ToolCommand>("which", [command], options.cwd);
      } catch (e) {
        if (e instanceof WebPodError && /no tool command/.test(e.message)) return null;
        throw e;
      }
    },
  };
}
