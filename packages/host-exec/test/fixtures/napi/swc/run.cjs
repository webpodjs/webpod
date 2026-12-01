// @swc/core's API (transform, transformSync, transformFile, parse, print, minify): the outputs go to dist/.
const swc = require("@swc/core"), fs = require("fs"), crypto = require("crypto");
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
  console.log("swc", swc.version, Date.now() - t, "ms", sha(fs.readFileSync("dist/parse.json")));
})().catch((e) => { console.error(e); process.exit(1); });
