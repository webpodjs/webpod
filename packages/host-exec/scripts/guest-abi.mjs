#!/usr/bin/env node
// Writes src/guest-abi.js: what a prebuilt addon can link against in the guest's node (src/guest-elf.js), from
// the image's own files, whose sha256s and versions go in its header:
//   node scripts/guest-abi.mjs <image> <root>
// <image>: the image's name and source (images/node-fast/source: node:22-alpine@sha256:...); <root>: its root file
// system (docker create <source> and docker export; or those files of its layers, from the registry), of which it reads
//   /lib/ld-musl-x86_64.so.1   musl's exports (its version: the loader run as a program prints it)
//   /usr/local/bin/node        node's N-API exports, its version and process.versions.napi (run by that loader)
//   /usr/lib/libgcc_s.so.1     the newest GCC_ version it defines
//   /usr/lib/libstdc++.so.6    its version (6.0.<n>): Alpine's has no version tags, so GLIBCXX_ and CXXABI_ are bounded
//                              by those of a libstdc++ of an older or the same minor that has them (LIBSTDCXX=<path>, a
//                              glibc distribution's; default /usr/lib/x86_64-linux-gnu/libstdc++.so.6)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { elfDynamic } from "../src/guest-elf.js";

const [image, root] = process.argv.slice(2);
if (!root) throw new Error("usage: guest-abi.mjs <image> <root>");
const file = (p) => realpathSync(join(root, p));
const bytes = (p) => new Uint8Array(readFileSync(p));
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const dyn = (p) => elfDynamic(bytes(p), true) ?? (() => { throw new Error(p + ": not an x86-64 ELF with section headers"); })();
const exported = (p) => [...new Set(dyn(p).syms.filter((s) => s.shndx !== 0 && s.bind !== 0 && s.name).map((s) => s.name))].sort();
// The version names a library defines (SHT_GNU_verdef).
const verdefs = (p) => {
  const b = bytes(p), v = new DataView(b.buffer), u64 = (o) => Number(v.getBigUint64(o, true));
  const shoff = u64(40), shentsize = v.getUint16(58, true), sec = [];
  for (let i = 0; i < v.getUint16(60, true); i++) { const o = shoff + i * shentsize; sec.push({ type: v.getUint32(o + 4, true), off: u64(o + 24), link: v.getUint32(o + 40, true), info: v.getUint32(o + 44, true) }); }
  const d = sec.find((s) => s.type === 0x6ffffffd), out = [];
  if (!d) return out;
  const str = (at) => { let e = sec[d.link].off + at; while (b[e]) e++; return new TextDecoder().decode(b.subarray(sec[d.link].off + at, e)); };
  for (let o = d.off, n = 0; n < d.info; n++) {
    out.push(str(v.getUint32(o + v.getUint32(o + 12, true), true)));
    const next = v.getUint32(o + 16, true);
    if (!next) break;
    o += next;
  }
  return out;
};
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0; };
const newest = (names, family) => names.map((n) => new RegExp("^" + family + "_([\\d.]+)$").exec(n)?.[1]).filter(Boolean).map((x) => x.split(".").map(Number)).sort(cmp).at(-1);
const run = (p, args) => { try { return execFileSync(p, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { return String(e.stdout ?? "") + String(e.stderr ?? ""); } };

const musl = file("lib/ld-musl-x86_64.so.1"), node = file("usr/local/bin/node"), libgcc = file("usr/lib/libgcc_s.so.1"), libstdcxx = file("usr/lib/libstdc++.so.6");
const bound = realpathSync(process.env.LIBSTDCXX ?? "/usr/lib/x86_64-linux-gnu/libstdc++.so.6");
const minor = (p) => Number(/\.so\.6\.0\.(\d+)$/.exec(p)?.[1] ?? NaN);
if (!(minor(bound) <= minor(libstdcxx))) throw new Error(bound + " is newer than the image's " + basename(libstdcxx) + ": give LIBSTDCXX=<a libstdc++.so.6.0.<n> with n <= " + minor(libstdcxx) + ">");
const muslVersion = /Version (\S+)/.exec(run(musl, []))?.[1];
// The image's node, on its own loader and libraries.
const [nodeVersion, napiVersion] = run(musl, ["--library-path", join(root, "usr/lib") + ":" + join(root, "lib"), node, "-p", "process.version + ' ' + process.versions.napi"]).trim().split(" ");
if (!muslVersion || !/^v\d/.test(nodeVersion ?? "") || !/^\d+$/.test(napiVersion ?? "")) throw new Error("cannot run " + musl + " (" + muslVersion + ") and " + node + " with it (" + nodeVersion + ")");
const libc = exported(musl), napi = exported(node).filter((n) => /^(?:napi|node_api)_/.test(n));
const cxx = { GLIBCXX: newest(verdefs(bound), "GLIBCXX"), CXXABI: newest(verdefs(bound), "CXXABI"), GCC: newest(verdefs(libgcc), "GCC") };
const wrap = (text, indent = "// ", width = 114) => text.split(" ").reduce((ls, w) => (ls.at(-1).length + w.length + 1 > width ? ls.push(w) : (ls[ls.length - 1] += (ls.at(-1) ? " " : "") + w), ls), [""]).map((l) => indent + l);
const list = (names) => wrap(names.join(" "), "", 104).map((l) => "      " + JSON.stringify(l) + ",").join("\n");
const inputs = [
  ["ld-musl-x86_64.so.1", musl, "musl " + muslVersion],
  ["node", node, "node " + nodeVersion + ", N-API " + napiVersion],
  ["libgcc_s.so.1", libgcc, "GCC_" + cxx.GCC.join(".")],
  [basename(libstdcxx), libstdcxx, "GLIBCXX_ and CXXABI_ of " + basename(bound) + " (sha256 " + sha(bound) + "): " + cxx.GLIBCXX.join(".") + ", " + cxx.CXXABI.join(".")],
];
writeFileSync(new URL("../src/guest-abi.js", import.meta.url), [
  ...wrap("Generated by scripts/guest-abi.mjs from the files of " + image + ":"),
  ...inputs.flatMap(([name, p, what]) => wrap(name + " (sha256 " + sha(p) + "): " + what, "//   ")),
  "// It goes with that image: run the script again for another one (docs/host-exec.md, \"Package adjustments\").",
  "/** What a prebuilt addon can link against in the guest's node (guest-elf.js): built on its first call. */",
  "export function guestAbi() {",
  "  return {",
  "    // musl's exports (" + libc.length + ")",
  "    libc: [",
  list(libc),
  "    ],",
  "    // node's N-API (" + napi.length + ") and the newest version of it node takes",
  "    napi: [",
  list(napi),
  "    ],",
  "    napiVersion: " + napiVersion + ",",
  "    // the newest versions of libstdc++ (GLIBCXX, CXXABI) and libgcc_s (GCC) a symbol may need",
  "    cxx: { GLIBCXX: [" + cxx.GLIBCXX.join(", ") + "], CXXABI: [" + cxx.CXXABI.join(", ") + "], GCC: [" + cxx.GCC.join(", ") + "] },",
  "  };",
  "}",
  "",
].join("\n"));
console.log("guest-abi.js: " + libc.length + " libc, " + napi.length + " napi (version " + napiVersion + "), " + JSON.stringify(cxx) + ", musl " + muslVersion + ", node " + nodeVersion);
