// @swc/core's API (transform, transformSync, transformFile, parse, print, minify), and the .swcrc its binding reads:
// the outputs go to dist/.
const swc = require("@swc/core"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const sha = (s) => crypto.createHash("sha1").update(s).digest("hex");
const jsc = { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic" } }, target: "es2020" };
(async () => {
  const t = Date.now();
  fs.mkdirSync("dist", { recursive: true });
  const src = fs.readFileSync("src/app.tsx", "utf8");
  const a = await swc.transform(src, { filename: "app.tsx", jsc, sourceMaps: true });
  fs.writeFileSync("dist/transform.js", a.code);
  fs.writeFileSync("dist/transform.js.map", a.map);
  fs.writeFileSync("dist/transformSync.js", swc.transformSync(src, { filename: "app.tsx", jsc, module: { type: "commonjs" } }).code);
  fs.writeFileSync("dist/transformFile.js", (await swc.transformFile("src/app.tsx", { jsc })).code);
  fs.writeFileSync("dist/transformFileSync.js", swc.transformFileSync("src/app.tsx", { jsc, minify: true }).code);
  const ast = swc.parseSync(src, { syntax: "typescript", tsx: true });
  // Spans are positions in the compiler's source map, which every file it read before moved on: relative to the
  // module's here.
  const base = ast.span.start;
  fs.writeFileSync("dist/parse.json", JSON.stringify(ast, (k, v) => (k === "span" ? { start: v.start - base, end: v.end - base } : v)));
  fs.writeFileSync("dist/print.js", (await swc.print(ast, { jsc: { target: "es2022" } })).code);
  fs.writeFileSync("dist/printSync.js", swc.printSync(await swc.parseFile("src/app.tsx", { syntax: "typescript", tsx: true })).code);
  fs.writeFileSync("dist/minify.js", (await swc.minify("function f(longName) { return longName * 2 } console.log(f(21))", { compress: true, mangle: true })).code);
  fs.writeFileSync("dist/minifySync.js", swc.minifySync("const x = { a: 1, b: 2 }; export default x.a + x.b;", { module: true }).code);
  // src/rc/.swcrc (an array: its first entry for .tsx files): for a file in src/rc unless swcrc is false, under the
  // call's options; configFile's for a file with no .swcrc up to the cwd.
  const b = fs.readFileSync("src/rc/b.ts", "utf8");
  fs.writeFileSync("dist/rc-transformFileSync.js", swc.transformFileSync("src/rc/b.ts").code);
  const rm = await swc.transformFile("src/rc/b.ts", { sourceMaps: true });
  fs.writeFileSync("dist/rc-transformFile.js", rm.code);
  fs.writeFileSync("dist/rc-transformFile.js.map", rm.map);
  fs.writeFileSync("dist/rc-merged.js", swc.transformSync(b, { filename: path.resolve("src/rc/b.ts"), jsc: { target: "es2022" }, module: { type: "es6" } }).code);
  fs.writeFileSync("dist/rc-tsx.js", swc.transformFileSync("src/rc/c.tsx").code);
  // A name that is no file has no .swcrc.
  fs.writeFileSync("dist/rc-nofile.js", (await swc.transform(b, { filename: "src/rc/none.ts", jsc: { parser: { syntax: "typescript" } } })).code);
  fs.writeFileSync("dist/rc-off.js", swc.transformSync(b, { filename: "src/rc/b.ts", swcrc: false, cwd: process.cwd(), jsc: { parser: { syntax: "typescript" }, target: "es2020" } }).code);
  fs.writeFileSync("dist/rc-configFile.js", swc.transformSync("export const q = <b />;", { filename: "src/q.jsx", configFile: "src/rc/config.json" }).code);
  console.log("swc", swc.version, Date.now() - t, "ms", sha(fs.readFileSync("dist/parse.json")));
})().catch((e) => { console.error(e); process.exit(1); });
