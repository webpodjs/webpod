// zlib 1.3.1's inflate (with its crc32) and deflate, and SHA-512's compression function as wasm32, for impl-zlib.js and
// impl-crypto.js (pako's inflate and the JS SHA-512 were 0.5 s of an npm install's 1.5 s of JS;: pako's
// deflate, npm's packuments kept gzipped, 2.3x slower); brotli and
// zstd whole, the versions node 22 has (process.versions.brotli,.zstd), from
// their release sources as they are. Built with clang --target=wasm32 (wasm-ld) from wasm/ and the release tarballs
// (sha256-pinned, cached as Node's source is: $WEBPOD_CACHE_DIR/<name>-src/<version>, by default ~/.cache/webpod), the
// results cached by a hash of their inputs. Without clang's wasm32 target or a tarball the build goes on without them
// (the JS codecs; brotli and zstd then fall back), with a warning.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./node-source.mjs";

const here = new URL("..", import.meta.url).pathname;
const ZLIB = { name: "zlib", version: "1.3.1", url: "https://zlib.net/fossils/zlib-1.3.1.tar.gz", sha256: "9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23", env: "ZLIB_SRC" };
const BROTLI = { name: "brotli", version: "1.1.0", url: "https://github.com/google/brotli/archive/refs/tags/v1.1.0.tar.gz", sha256: "e720a6ca29428b803f4ad165371771f5398faba397edf6778837a18599ea13ff", env: "BROTLI_SRC" };
const ZSTD = { name: "zstd", version: "1.5.7", url: "https://github.com/facebook/zstd/releases/download/v1.5.7/zstd-1.5.7.tar.gz", sha256: "eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3", env: "ZSTD_SRC" };
const CFLAGS = ["--target=wasm32", "-O3", "-nostdlib", "-ffreestanding", "-fno-builtin", "-I" + join(here, "wasm/include")];
const exports = (...names) => ["-Wl,--no-entry", ...names.map((n) => "-Wl,--export=" + n)];
const ZLIB_FILES = ["inflate.c", "inftrees.c", "inffast.c", "adler32.c", "crc32.c", "deflate.c", "trees.c"];
const ZLIB_EXPORTS = ["inflateInit2_", "inflate", "inflateEnd", "inflateReset", "inflateSetDictionary", "deflateInit2_", "deflate", "deflateEnd", "deflateReset", "deflateParams", "deflateSetDictionary", "crc32", "malloc", "free"];

const BROTLI_EXPORTS = ["BrotliEncoderCreateInstance", "BrotliEncoderSetParameter", "BrotliEncoderCompressStream", "BrotliEncoderIsFinished", "BrotliEncoderHasMoreOutput", "BrotliEncoderDestroyInstance", "BrotliDecoderCreateInstance", "BrotliDecoderSetParameter", "BrotliDecoderDecompressStream", "BrotliDecoderGetErrorCode", "BrotliDecoderErrorString", "BrotliDecoderDestroyInstance", "malloc", "free"];
const ZSTD_EXPORTS = ["ZSTD_createCCtx", "ZSTD_freeCCtx", "ZSTD_CCtx_setParameter", "ZSTD_CCtx_setPledgedSrcSize", "ZSTD_compressStream2", "ZSTD_CCtx_reset", "ZSTD_createDCtx", "ZSTD_freeDCtx", "ZSTD_DCtx_setParameter", "ZSTD_decompressStream", "ZSTD_DCtx_reset", "ZSTD_CCtx_loadDictionary", "ZSTD_DCtx_loadDictionary", "ZSTD_isError", "ZSTD_getErrorCode", "ZSTD_getErrorName", "malloc", "free"];
const cFiles = (dir) => readdirSync(dir).filter((n) => n.endsWith(".c")).sort().map((n) => join(dir, n));

async function fetchSource(spec) {
  if (process.env[spec.env]) return process.env[spec.env];
  const dir = join(cacheDir(), spec.name + "-src", spec.version);
  if (existsSync(join(dir, ".complete"))) return dir;
  const res = await fetch(spec.url);
  if (!res.ok) throw new Error(spec.url + ": HTTP " + res.status);
  const data = Buffer.from(await res.arrayBuffer());
  const sum = createHash("sha256").update(data).digest("hex");
  if (sum !== spec.sha256) throw new Error(spec.url + ": sha256 " + sum + ", expected " + spec.sha256);
  const tmp = dir + ".tmp";
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, "src.tar.gz"), data);
  execFileSync("tar", ["-xzf", join(tmp, "src.tar.gz"), "-C", tmp, "--strip-components=1"]);
  rmSync(join(tmp, "src.tar.gz"));
  writeFileSync(join(tmp, ".complete"), spec.sha256 + "\n");
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return dir;
}

/** { zlib, sha512, brotli, zstd } (wasm bytes), or { reason } when they cannot be built here. */
export async function wasmCodecs() {
  const clang = process.env.WEBPOD_CLANG || "clang";
  let zsrc, bsrc, zstdsrc;
  try { zsrc = await fetchSource(ZLIB); bsrc = await fetchSource(BROTLI); zstdsrc = await fetchSource(ZSTD); } catch (e) { return { reason: "a codec's source: " + (e?.cause?.code ?? e?.message ?? e) }; }
  const inputs = createHash("sha256");
  const files = (d) => readdirSync(join(here, d)).sort().flatMap((n) => (statSync(join(here, d, n)).isDirectory() ? files(d + "/" + n) : [d + "/" + n]));
  for (const f of files("wasm")) inputs.update(f + "\0" + readFileSync(join(here, f)));
  // (and this script: its files, exports and flags)
  inputs.update(ZLIB.sha256 + BROTLI.sha256 + ZSTD.sha256 + CFLAGS.join(" ") + clang + readFileSync(new URL(import.meta.url)));
  const out = join(cacheDir(), "host-exec-wasm", inputs.digest("hex").slice(0, 16));
  const zlibOut = join(out, "zlib.wasm"), shaOut = join(out, "sha512.wasm"), brotliOut = join(out, "brotli.wasm"), zstdOut = join(out, "zstd.wasm");
  if (![zlibOut, shaOut, brotliOut, zstdOut].every((f) => existsSync(f))) {
    mkdirSync(out, { recursive: true });
    try {
      execFileSync(clang, [...CFLAGS, "-DSTDC", "-DHAVE_MEMCPY", "-I" + zsrc, ...exports(...ZLIB_EXPORTS),
        "-o", zlibOut + ".tmp", join(here, "wasm/libc.c"), ...ZLIB_FILES.map((f) => join(zsrc, f))], { stdio: "pipe" });
      execFileSync(clang, [...CFLAGS, ...exports("sha512_blocks", "malloc", "free"), "-o", shaOut + ".tmp", join(here, "wasm/libc.c"), join(here, "wasm/sha512.c")], { stdio: "pipe" });
      // brotli's encoder imports log2 (env.log2: the host's Math.log2).
      const b = join(bsrc, "c");
      execFileSync(clang, [...CFLAGS, "-I" + join(b, "include"), "-Wl,--allow-undefined", "-Wl,--strip-all", ...exports(...BROTLI_EXPORTS), "-o", brotliOut + ".tmp", join(here, "wasm/libc.c"),
        ...["common", "dec", "enc"].flatMap((d) => cFiles(join(b, d)))], { stdio: "pipe" });
      const z = join(zstdsrc, "lib");
      execFileSync(clang, [...CFLAGS, "-I" + z, "-I" + join(z, "common"), "-DZSTD_DISABLE_ASM", "-DZSTD_LEGACY_SUPPORT=0", "-DXXH_NAMESPACE=ZSTD_", "-Wl,--strip-all", ...exports(...ZSTD_EXPORTS), "-o", zstdOut + ".tmp", join(here, "wasm/libc.c"),
        ...["common", "compress", "decompress"].flatMap((d) => cFiles(join(z, d)))], { stdio: "pipe" });
    } catch (e) {
      return { reason: clang + " --target=wasm32: " + (String(e.stderr ?? "").trim().split("\n").pop() || e.message) };
    }
    for (const f of [zlibOut, shaOut, brotliOut, zstdOut]) renameSync(f + ".tmp", f);
  }
  return { zlib: readFileSync(zlibOut), sha512: readFileSync(shaOut), brotli: readFileSync(brotliOut), zstd: readFileSync(zstdOut) };
}
