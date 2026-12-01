// Package-specific adjustments of a host process, made at its start (boot.js start): what a package needs to stay in
// host mode that is no binding's business. Each entry: test(script) on the main script's absolute path, then
// apply({ script, args, env, vfs, warn }) returns the arguments to run with (args: after the script).
//   next (>= 16): next dev and next build without --webpack or --turbopack get --webpack (Turbopack has no
//     WebAssembly build, and in 16 it is the default); SWC's wasm build, when installed (@next/swc-wasm-nodejs), is
//     what next loads (NEXT_TEST_WASM_DIR): next's own fallback imports it by a path relative to the cwd, misses it
//     and downloads it with npm instead, through sh, in the guest.
export const PACKAGE_COMPAT = [
  {
    name: "next",
    test: (script) => /\/node_modules\/next\/dist\/bin\/next$/.test(script),
    apply({ script, args, env, vfs, warn }) {
      const dir = script.slice(0, -"/dist/bin/next".length), modules = dir.slice(0, -"/next".length);
      let version = 0;
      try { version = Number(/^(\d+)\./.exec(JSON.parse(vfs.text(dir + "/package.json")).version)?.[1] ?? 0); } catch {}
      const wasm = modules + "/@next/swc-wasm-nodejs";
      if (env.NEXT_TEST_WASM_DIR === undefined && vfs.isFile(wasm + "/wasm.js")) env.NEXT_TEST_WASM_DIR = wasm;
      const command = args.find((a) => !a.startsWith("-"));
      if (version >= 16 && (command === "dev" || command === "build") && !args.some((a) => a === "--webpack" || a === "--turbopack" || a === "--turbo")) {
        warn("webpod: next " + command + " --webpack in host mode (Turbopack has no WebAssembly build)");
        const at = args.indexOf(command) + 1;
        return [...args.slice(0, at), "--webpack", ...args.slice(at)];
      }
      return args;
    },
  },
];

/** argv ([node, script, ...args]) after the adjustments of PACKAGE_COMPAT; env is changed in place. */
export function packageCompat(argv, { cwd, env, vfs, warn }) {
  if (argv.length < 2 || env.WEBPOD_COMPAT === "0") return argv;
  const out = [];
  for (const c of (argv[1].startsWith("/") ? argv[1] : cwd.replace(/\/$/, "") + "/" + argv[1]).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
  const script = "/" + out.join("/");
  const hit = PACKAGE_COMPAT.find((c) => c.test(script));
  if (!hit) return argv;
  const text = (p) => { const fd = vfs.open(p, 0, 0); try { return new TextDecoder().decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
  const isFile = (p) => { try { return !vfs.stat(p, true).isDir; } catch { return false; } };
  return [argv[0], argv[1], ...hit.apply({ script, args: argv.slice(2), env, vfs: { text, isFile }, warn })];
}
