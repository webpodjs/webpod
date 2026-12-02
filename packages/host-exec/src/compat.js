// Package-specific adjustments of a host process, made at its start (boot.js start): what a package needs to stay in
// host mode that is no binding's business. Each entry: test(script) on the main script's real path, then
// apply({ script, args, env, cwd, vfs, warn }) returns the arguments to run with (args: after the script). The process's
// argv[1] stays as it was given (node_modules/.bin/next for npm and npx). WEBPOD_COMPAT=0 turns the table off.
//   next (>= 16): next dev and next build (dev also as next's default command: next alone, or with a directory) get
//     --webpack, unless a bundler was chosen (--webpack, --turbopack, --turbo, TURBOPACK, NEXT_RSPACK, ...): Turbopack
//     has no WebAssembly build, and in 16 it is the default. SWC's wasm build, when installed (@next/swc-wasm-nodejs,
//     next's own node_modules or the project's), is what next loads (NEXT_TEST_WASM_DIR): next's own fallback imports
//     it by a path relative to the cwd, misses it and downloads it with npm instead, through sh, in the guest.
// next's commands (16); a first word that is none of them is dev's directory.
const NEXT_COMMANDS = new Set(["build", "dev", "start", "export", "info", "lint", "telemetry", "typegen", "upgrade", "analyze", "experimental-analyze", "experimental-test", "experimental-request-insights", "internal", "help"]);
const NEXT_BUNDLER_FLAGS = new Set(["--webpack", "--turbopack", "--turbo", "-h", "--help", "-v", "--version"]);
const NEXT_BUNDLER_ENV = ["TURBOPACK", "IS_TURBOPACK_TEST", "IS_WEBPACK_TEST", "NEXT_RSPACK", "NEXT_TEST_USE_RSPACK"];
export const PACKAGE_COMPAT = [
  {
    name: "next",
    test: (script) => /\/node_modules\/next\/dist\/bin\/next$/.test(script),
    apply({ script, args, env, cwd, vfs, warn }) {
      const dir = script.slice(0, -"/dist/bin/next".length);
      let version = 0;
      try { version = Number(/^(\d+)\./.exec(JSON.parse(vfs.text(dir + "/package.json")).version)?.[1] ?? 0); } catch {}
      if (env.NEXT_TEST_WASM_DIR === undefined) {
        const dirs = [dir.slice(0, -"/next".length)];
        for (let d = cwd.replace(/\/$/, ""); d; d = d.slice(0, d.lastIndexOf("/"))) dirs.push(d + "/node_modules");
        const wasm = dirs.map((m) => m + "/@next/swc-wasm-nodejs").find((w) => vfs.isFile(w + "/wasm.js"));
        if (wasm) env.NEXT_TEST_WASM_DIR = wasm;
      }
      if (version < 16 || args.some((a) => NEXT_BUNDLER_FLAGS.has(a)) || NEXT_BUNDLER_ENV.some((k) => env[k])) return args;
      const first = args.findIndex((a) => !a.startsWith("-"));
      const command = first >= 0 && NEXT_COMMANDS.has(args[first]) ? args[first] : "dev";
      if (command !== "dev" && command !== "build") return args;
      warn("webpod: next " + command + " runs with --webpack: Turbopack has no WebAssembly build for host mode (WEBPOD_NODE=guest runs next in the guest, with it)");
      const at = first >= 0 && args[first] === command ? first + 1 : 0;
      return [...args.slice(0, at), "--webpack", ...args.slice(at)];
    },
  },
];

/** argv ([node, script, ...args]) after the adjustments of PACKAGE_COMPAT; env is changed in place. */
export function packageCompat(argv, { cwd, env, vfs, warn }) {
  if (argv.length < 2 || env.WEBPOD_COMPAT === "0") return argv;
  const out = [];
  for (const c of (argv[1].startsWith("/") ? argv[1] : cwd.replace(/\/$/, "") + "/" + argv[1]).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
  let script = "/" + out.join("/");
  try { script = vfs.realpath(script) || script; } catch {}
  const hit = PACKAGE_COMPAT.find((c) => c.test(script));
  if (!hit) return argv;
  const text = (p) => { const fd = vfs.open(p, 0, 0); try { return new TextDecoder().decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
  const isFile = (p) => { try { return !vfs.stat(p, true).isDir; } catch { return false; } };
  return [argv[0], argv[1], ...hit.apply({ script, args: argv.slice(2), env, cwd, vfs: { text, isFile }, warn })];
}
