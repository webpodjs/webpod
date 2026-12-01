// zlib 1.3.1's inflate (with its crc32) and SHA-512's compression function as wasm32, for impl-zlib.js and
// impl-crypto.js. Built with
// clang --target=wasm32 (wasm-ld) from wasm/ and zlib's release tarball (sha256-pinned, cached as Node's source is:
// $WEBPOD_CACHE_DIR/zlib-src/1.3.1, by default ~/.cache/webpod), the results cached by a hash of their inputs. Without
// clang's wasm32 target or the tarball the build goes on without them (the JS codecs), with a warning.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./node-source.mjs";

const here = new URL("..", import.meta.url).pathname;
const ZLIB = { version: "1.3.1", url: "https://zlib.net/fossils/zlib-1.3.1.tar.gz", sha256: "9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23" };
const CFLAGS = ["--target=wasm32", "-O3", "-nostdlib", "-ffreestanding", "-fno-builtin", "-I" + join(here, "wasm/include")];
const exports = (...names) => ["-Wl,--no-entry", ...names.map((n) => "-Wl,--export=" + n)];
const ZLIB_FILES = ["inflate.c", "inftrees.c", "inffast.c", "adler32.c", "crc32.c"];

async function zlibSource() {
  if (process.env.ZLIB_SRC) return process.env.ZLIB_SRC;
  const dir = join(cacheDir(), "zlib-src", ZLIB.version);
  if (existsSync(join(dir, ".complete"))) return dir;
  const res = await fetch(ZLIB.url);
  if (!res.ok) throw new Error(ZLIB.url + ": HTTP " + res.status);
  const data = Buffer.from(await res.arrayBuffer());
  const sum = createHash("sha256").update(data).digest("hex");
  if (sum !== ZLIB.sha256) throw new Error(ZLIB.url + ": sha256 " + sum + ", expected " + ZLIB.sha256);
  const tmp = dir + ".tmp";
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, "src.tar.gz"), data);
  execFileSync("tar", ["-xzf", join(tmp, "src.tar.gz"), "-C", tmp, "--strip-components=1"]);
  rmSync(join(tmp, "src.tar.gz"));
  writeFileSync(join(tmp, ".complete"), ZLIB.sha256 + "\n");
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return dir;
}

/** { zlib, sha512 } (wasm bytes), or { reason } when they cannot be built here. */
export async function wasmCodecs() {
  const clang = process.env.WEBPOD_CLANG || "clang";
  let zsrc;
  try { zsrc = await zlibSource(); } catch (e) { return { reason: "zlib's source: " + (e?.cause?.code ?? e?.message ?? e) }; }
  const inputs = createHash("sha256");
  const files = (d) => readdirSync(join(here, d)).sort().flatMap((n) => (statSync(join(here, d, n)).isDirectory() ? files(d + "/" + n) : [d + "/" + n]));
  for (const f of files("wasm")) inputs.update(f + "\0" + readFileSync(join(here, f)));
  inputs.update(ZLIB.sha256 + CFLAGS.join(" ") + clang);
  const out = join(cacheDir(), "host-exec-wasm", inputs.digest("hex").slice(0, 16));
  const zlibOut = join(out, "zlib-inflate.wasm"), shaOut = join(out, "sha512.wasm");
  if (!existsSync(zlibOut) || !existsSync(shaOut)) {
    mkdirSync(out, { recursive: true });
    try {
      execFileSync(clang, [...CFLAGS, "-DSTDC", "-DHAVE_MEMCPY", "-I" + zsrc, ...exports("inflateInit2_", "inflate", "inflateEnd", "inflateReset", "inflateSetDictionary", "crc32", "malloc", "free"),
        "-o", zlibOut + ".tmp", join(here, "wasm/libc.c"), ...ZLIB_FILES.map((f) => join(zsrc, f))], { stdio: "pipe" });
      execFileSync(clang, [...CFLAGS, ...exports("sha512_blocks", "malloc", "free"), "-o", shaOut + ".tmp", join(here, "wasm/libc.c"), join(here, "wasm/sha512.c")], { stdio: "pipe" });
    } catch (e) {
      return { reason: clang + " --target=wasm32: " + (String(e.stderr ?? "").trim().split("\n").pop() || e.message) };
    }
    renameSync(zlibOut + ".tmp", zlibOut);
    renameSync(shaOut + ".tmp", shaOut);
  }
  return { zlib: readFileSync(zlibOut), sha512: readFileSync(shaOut) };
}
