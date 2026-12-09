// What crosses to the execution origin at boot: BootOptions as structured-clone data. Functions
// cannot cross origins; the few callbacks the frame may need (logs, console, relay tokens) become
// messages, every other function is refused with a hint.
import { WebPodError } from "../errors.js";
import type { BootOptions } from "../types.js";
import { type DeviceWorkerOptions, type NetWorkerOptions, fsWorker, netWorker } from "../host/devices.js";
import type { EngineOptions } from "../host/backend.js";

/** `engine.fs` as data: the arguments of `fsWorker(url, init, options)`, created where the pod runs. */
export interface FsWorkerSpec {
  url: string;
  init: Record<string, unknown>;
  options?: Pick<DeviceWorkerOptions, "timeoutMs" | "onLog">;
}

/** `engine.net` as data: the arguments of `netWorker(url, options)`, created where the pod runs. */
export interface NetWorkerSpec {
  url: string;
  options?: Omit<NetWorkerOptions, "createWorker" | "onMessage" | "network">;
}

/** Callbacks that work in execution-origin mode (they run in the app's page). */
export const CALLBACKS = ["engine.onLog", "engine.onConsole", "engine.fs.options.onLog", "engine.net.options.onLog", "network.relay.getToken", "hostExec.onLog"] as const;
export type CallbackPath = (typeof CALLBACKS)[number];

export const HINTS: Record<string, string> = {
  "engine.fs": "pass engine.fs as { url, init, options } (the arguments of fsWorker()); the FS Worker is created in the execution origin, url relative to its page",
  "engine.net": "pass engine.net as { url, options } (the arguments of netWorker()); the net Worker is created in the execution origin, url relative to its page",
  "engine.prepared": "PodHost.prepare runs in the app's page; leave engine.prepared out (the frame prepares the engine itself, engine.prepare)",
  "engine.blocks": "extra block devices need Workers of the execution origin; not supported there yet",
  "engine.mounts": "page-side file systems cannot serve the guest from another origin; not supported there",
  "engine.createWorkspaceFs": "the workspace's page side runs in the execution origin; leave it out",
  backend: "a custom backend runs in the app's page: boot without executionOrigin",
  "hostExec.createWorker": "host Workers are created in the execution origin; leave it out",
  "hostExec.preflight": "the execution origin checks itself; leave it out",
  "hostExec.tree": "pass hostExec.tree as a URL (relative to the execution origin's page) or an ArrayBuffer; a SharedArrayBuffer cannot cross origins",
  "hostExec.sources": "host Workers there may not fetch (CSP connect-src 'none'): the frame fetches node-lib.json and its chunks for them; leave hostExec.sources out or give its URL",
};

/**
 * `hostExec` where the pod runs, in the execution origin's frame (`page`: its URL). The Worker defaults to the
 * origin's own, `../host-exec/worker.js` from exec-frame.html (webpodexec.top's and the vite plugin's dist-exec/
 * layout; npm's tree is then its tree.bin, the controller's default). Its Workers may not fetch (connect-src
 * 'none'): node-lib.json and its chunks come from this page.
 */
export function frameHostExec(hostExec: NonNullable<BootOptions["hostExec"]>, page: string): NonNullable<BootOptions["hostExec"]> {
  if (hostExec.node !== true) return hostExec;
  const workerUrl = hostExec.workerUrl ?? new URL("../host-exec/worker.js", page).href;
  let sources = hostExec.sources;
  if (sources === undefined) {
    try {
      sources = new URL("node-lib.json", new URL(workerUrl, page)).href;
    } catch {
      // a bad workerUrl fails the Workers' boot
    }
  }
  return { ...hostExec, workerUrl, ...(sources !== undefined ? { sources } : {}) };
}

const isSpec = (v: unknown): v is { url: string } => typeof v === "object" && v !== null && typeof (v as { url?: unknown }).url === "string" && !("worker" in v) && !("attach" in v);

/** Splits options for the execution origin: structured-clone data, and the callbacks left here. */
export function splitBootOptions(options: BootOptions, origin: string): { spec: Record<string, unknown>; callbacks: Partial<Record<CallbackPath, (...a: never[]) => unknown>> } {
  const where = `in execution-origin mode (the pod runs in ${origin}, functions and Workers cannot be passed there)`;
  const engine = options.engine as Record<string, unknown> | undefined;
  for (const key of ["backend"] as const) if (options[key] !== undefined) throw new WebPodError("UNSUPPORTED", `${key} ${where}: ${HINTS[key]}`);
  for (const key of ["fs", "net"]) {
    const v = engine?.[key];
    if (v !== undefined && !isSpec(v)) throw new WebPodError("UNSUPPORTED", `engine.${key} is a Worker or a function ${where}: ${HINTS[`engine.${key}`]}`);
  }
  for (const key of ["prepared", "blocks", "mounts"]) {
    if (engine?.[key] !== undefined) throw new WebPodError("UNSUPPORTED", `engine.${key} ${where}: ${HINTS[`engine.${key}`]}`);
  }
  const trees = options.hostExec?.tree;
  if (typeof SharedArrayBuffer === "function" && (Array.isArray(trees) ? trees : [trees]).some((t) => t instanceof SharedArrayBuffer)) throw new WebPodError("UNSUPPORTED", `hostExec.tree ${where}: ${HINTS["hostExec.tree"]}`);
  if (options.hostExec?.sources === false) throw new WebPodError("UNSUPPORTED", `hostExec.sources: false ${where}: ${HINTS["hostExec.sources"]}`);
  const callbacks: Partial<Record<CallbackPath, (...a: never[]) => unknown>> = {};
  const walk = (value: unknown, path: string, seen: Set<unknown>): unknown => {
    if (typeof value === "function") {
      if ((CALLBACKS as readonly string[]).includes(path)) {
        callbacks[path as CallbackPath] = value as (...a: never[]) => unknown;
        return undefined;
      }
      throw new WebPodError("UNSUPPORTED", `${path} is a function ${where}: ${HINTS[path] ?? `leave it out; only ${CALLBACKS.join(", ")} are forwarded`}`);
    }
    if (typeof value !== "object" || value === null || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) return value;
    if (seen.has(value)) throw new WebPodError("EINVAL", `${path}: circular`);
    // The objects on the way from the root: one given twice (the same options for both Workers) is no cycle.
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}[${i}]`, seen));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const w = walk(v, path ? `${path}.${k}` : k, seen);
        if (w !== undefined) out[k] = w;
      }
      return out;
    } finally {
      seen.delete(value);
    }
  };
  const { executionOrigin: _url, ...rest } = options;
  return { spec: walk(rest, "", new Set()) as Record<string, unknown>, callbacks };
}

/**
 * `engine.fs` / `engine.net` given as specs (FsWorkerSpec, NetWorkerSpec) become what
 * createEngineBackend takes: an fsWorker factory and a netWorker attachment. Others pass through.
 */
export function engineFromSpecs(engine: EngineOptions | ExecutionEngineOptions, fsInit?: Record<string, unknown>): EngineOptions {
  const { fs, net } = engine as { fs?: unknown; net?: unknown };
  const out = { ...engine } as EngineOptions;
  if (isSpec(fs)) {
    const s = fs as FsWorkerSpec;
    // (fsInit: what the boot adds to its init: an ephemeral pod's ephemeral)
    out.fs = () => fsWorker(s.url, { ...s.init, ...fsInit }, s.options ?? {});
  }
  if (isSpec(net)) {
    const s = net as NetWorkerSpec;
    out.net = netWorker(s.url, s.options ?? {});
  }
  return out;
}

/** EngineOptions as data, for `Pod.boot({ executionOrigin, engine })` (top-level boots take them too). */
export type ExecutionEngineOptions = Omit<EngineOptions, "fs" | "net" | "createWorker" | "loadManifest" | "createPumpWorker" | "createWorkspaceFs" | "prepared" | "blocks" | "mounts"> & {
  fs?: FsWorkerSpec;
  net?: NetWorkerSpec;
};
