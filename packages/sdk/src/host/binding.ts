// The binding of memory snapshots (docs/design/snapshot.md §2, the specification): the machine a
// snapshot may resume on. webpod-build computes the same values (crates/webpod-build/src/binding.rs);
// both are tested against docs/design/snapshot-binding-vectors.json.
import { WebPodError } from "../errors.js";

/** The manifest fields the binding reads (raw or normalized engine-manifest.json). */
export interface BindingManifest {
  engine?: string;
  /** `{ commit, wasm }` or a build id string. */
  build?: unknown;
  /** `{ vmlinux, initramfs }` (sha256 hex each) or a string. */
  kernel?: unknown;
}

/** The boot message fields the binding reads (docs/design/host-engine.md). */
export interface BindingBoot {
  memory?: string | number;
  cpus?: number;
  devices?: readonly { class: string; name?: string; serial?: string; readOnly?: boolean; blockSize?: number; id?: string; mac?: string; mtu?: number }[];
}

/** The guest-visible device layout: one line per device, in table order, no QMP, sizes or rings. */
export function deviceLayout(devices: BindingBoot["devices"] = []): string {
  const lines: string[] = [];
  for (const d of devices) {
    if (d.class === "console") lines.push("console");
    else if (d.class === "agent") lines.push(`agent name=${d.name ?? ""}`);
    else if (d.class === "blk") lines.push(`blk serial=${d.serial ?? ""} ro=${d.readOnly === true ? 1 : 0} bs=${d.blockSize ?? 4096}`);
    else if (d.class === "9p") lines.push(`9p tag=${d.id ?? ""}`);
    else if (d.class === "net") lines.push(`net mac=${d.mac ?? ""} mtu=${d.mtu ?? 65520}`);
  }
  return lines.join("\n");
}

/** Guest RAM in bytes of a boot message's `memory` ("512M", "1G", or a number of MiB), as qemu-args.js reads it. */
export function ramBytes(memory: string | number | undefined = "512M"): number | undefined {
  const m = /^(\d+)([MG]?)$/i.exec(String(memory));
  if (!m) return undefined;
  return Number(m[1]) * (m[2].toUpperCase() === "G" ? 1024 : 1) * 2 ** 20;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function arg(args: readonly string[], flag: string): string {
  const i = args.indexOf(flag);
  if (i < 0 || i + 1 >= args.length) throw new WebPodError("UNSUPPORTED", `engine arguments have no ${flag}`);
  return args[i + 1];
}

/**
 * The binding for booting `boot` on the engine of `manifest`, whose QEMU arguments for it are
 * `args` (its qemu-args.js `buildArgs(boot).args`). `image` is added by the FS Worker. Manifests
 * without build or kernel ids cannot bind snapshots (hashing the files is left to tools).
 */
export async function snapshotBinding(manifest: BindingManifest, boot: BindingBoot, args: readonly string[]): Promise<Record<string, string>> {
  const id = (v: unknown, a: string, b: string, what: string): string => {
    if (typeof v === "string") return v;
    const o = v as Record<string, unknown> | undefined;
    if (typeof o?.[a] === "string" && typeof o?.[b] === "string") return `${o[a]}+${o[b]}`;
    throw new WebPodError("UNSUPPORTED", `engine manifest: ${what} needs ${a} and ${b} (memory snapshots are bound to them)`);
  };
  const ram = ramBytes(boot.memory);
  if (ram === undefined) throw new WebPodError("EINVAL", `bad memory ${boot.memory}`);
  const values: Record<string, string> = {
    engine: `${manifest.engine ?? "qemu-wasm"}@${id(manifest.build, "commit", "wasm", "build")}`,
    machine: arg(args, "-machine"),
    cpus: String(boot.cpus ?? 1),
    ram: String(ram),
    devices: await sha256Hex(deviceLayout(boot.devices)),
    kernel: id(manifest.kernel, "vmlinux", "initramfs", "kernel"),
    cmdline: arg(args, "-append").replaceAll(" ", "+"),
  };
  // The CPU model, for engines that pass one (older ones have no -cpu and no such key).
  const cpu = args.indexOf("-cpu");
  if (cpu >= 0 && cpu + 1 < args.length) values.cpu = args[cpu + 1];
  for (const [k, v] of Object.entries(values)) {
    if (v.length === 0 || v.length > 256 || !/^[\x21-\x7e]+$/.test(v)) {
      throw new WebPodError("UNSUPPORTED", `snapshot binding ${k}: ${JSON.stringify(v)} is not 1-256 printable characters`);
    }
  }
  return values;
}
