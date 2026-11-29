// Static server with cross-origin isolation headers for the engine demo.
//   node serve.mjs <dir>... [--mount /prefix=dir]... [--port 8088]
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const pi = args.indexOf("--port");
const port = pi >= 0 ? Number(args.splice(pi, 2)[1]) : 8088;
const mounts = [];
for (let i; (i = args.indexOf("--mount")) >= 0; ) {
  const [prefix, dir] = args.splice(i, 2)[1].split("=");
  mounts.push([prefix.replace(/^\/+|\/+$/g, "") + "/", dir]);
}
const roots = args.length ? args : ["."];
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".wasm": "application/wasm", ".css": "text/css", ".data": "application/octet-stream" };

http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "") || "index.html";
  const candidates = mounts
    .filter(([prefix]) => rel.startsWith(prefix))
    .map(([prefix, dir]) => [dir, rel.slice(prefix.length)])
    .concat(roots.map((root) => [root, rel]));
  for (const [root, r] of candidates) {
    const file = path.resolve(root, r);
    if (!file.startsWith(path.resolve(root))) break;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, {
        "Content-Type": types[path.extname(file)] ?? "application/octet-stream",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(file).pipe(res);
      return;
    }
  }
  res.writeHead(404).end("not found");
}).listen(port, () => console.log("serving " + roots.join(", ") + " on http://localhost:" + port));
