// rspack (@rspack/binding: its wasm32-wasi build in host mode) and @swc/html (@swc/html-wasm), into dist/.
// ./src/many: 300 modules of a context module, whose directory listing is larger than the 10 KB in which
// @napi-rs/wasm-runtime's fs proxy answers a wasm thread (docusaurus build; rspack's threads are worker_threads
// threads since, WEBPOD_NAPI_THREADS=web has them as Web Workers on the proxy). The target is the package.json's
// browserslist, which rspack's wasm build does not find itself.
const fs = require("fs"), path = require("path");
fs.mkdirSync("src/many", { recursive: true });
for (let i = 0; i < 300; i++) fs.writeFileSync("src/many/module-with-a-long-name-" + String(i).padStart(3, "0") + ".js", "export default " + i + ";\n");
const { rspack } = require("@rspack/core");
const compiler = rspack({
  mode: "production",
  context: __dirname,
  entry: "./src/index.js",
  target: "browserslist",
  output: { path: path.resolve("dist"), filename: "main.js", library: { type: "commonjs2" } },
  optimization: { minimize: false },
});
compiler.run(async (err, stats) => {
  if (err) throw err;
  if (stats.hasErrors()) { console.log(stats.toString({ all: false, errors: true })); process.exit(1); }
  compiler.close(() => {});
  const { minify } = require("@swc/html");
  const html = '<!doctype html>\n<html lang="en">\n  <head>\n    <title> Hi </title>\n    <style> body {  color : red ; } </style>\n  </head>\n  <body>\n    <div class="x  y">  hello   <b> world </b> </div>\n    <script> function  f ( a ) { return a  +  1 } console.log( f(1) ) </script>\n  </body>\n</html>\n';
  const r = await minify(Buffer.from(html), { minifyJs: true, minifyCss: true });
  fs.writeFileSync("dist/min.html", r.code);
  console.log("main.js", fs.statSync("dist/main.js").size, "sum", require(path.resolve("dist/main.js")).default().sum, "min.html", r.code.length);
});
