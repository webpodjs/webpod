// counter-example: a big directory, one or two of its entries looked at (node's require does so after a readdir;
// a WASI program's stat of two files in a directory it did not list).
process.emitWarning = () => {};
const fs = require("fs");
const ms = (f) => { const t = performance.now(); f(); return (performance.now() - t).toFixed(1); };
const mode = process.argv[2];
if (mode === "node") {
  const r = ms(() => fs.readdirSync("big"));
  console.log("node readdir " + r + " ms, stat 1: " + ms(() => fs.lstatSync("big/f123")) + " ms, stat 2: " + ms(() => fs.lstatSync("big/f4567")) + " ms, stat 3: " + ms(() => fs.lstatSync("big/f9999")) + " ms");
} else if (mode === "node-nolist") {
  console.log("node no readdir, stat 1: " + ms(() => fs.lstatSync("big/f123")) + " ms, stat 2: " + ms(() => fs.lstatSync("big/f4567")) + " ms, stat 3: " + ms(() => fs.lstatSync("big/f9999")) + " ms");
} else {
  const { WASI } = require("wasi");
  const wasi = new WASI({ version: "preview1", preopens: { "/": "/" } });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from("AGFzbQEAAAABBAFgAAADAgEABQMBAAEHGAIGbWVtb3J5AgALX2luaXRpYWxpemUAAAoEAQIACw==", "base64")), {});
  wasi.initialize(inst);
  const u8 = new Uint8Array(inst.exports.memory.buffer), x = wasi.wasiImport;
  const st = (n) => { const p = process.cwd().slice(1) + "/big/" + n; u8.set(Buffer.from(p), 256); return x.path_filestat_get(3, 0, 256, p.length, 512); };
  console.log("wasi stat 1: " + ms(() => st("f123")) + " ms, stat 2: " + ms(() => st("f4567")) + " ms, stat 3: " + ms(() => st("f9999")) + " ms");
}
