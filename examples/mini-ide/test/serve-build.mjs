// Serves a build as it is deployed, for test/e2e.mjs: dist/ (the IDE, webpod.top) on localhost and
// dist-exec/ (the execution origin the plugin wrote: a stand-in for webpodexec.top) on 127.0.0.1, another
// site, each with its _headers (dist/: deploy/webpod-top's), with Range requests (the images).
//   WEBPOD_EXEC_URL=http://127.0.0.1:4175/ WEBPOD_EXEC_HOSTS=http://localhost:4173 WEBPOD_COPY_IMAGES=1 npx vite build
//   node test/serve-build.mjs [dist] [dist-exec]     # http://localhost:4173/, http://127.0.0.1:4175/
// deploy/webpod-top/build.sh's output, its static assets and R2 objects as one site:
//   node test/serve-build.mjs ../../deploy/webpod-top/dist/public,../../deploy/webpod-top/dist/r2 dist-exec
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

const here = new URL("..", import.meta.url).pathname;
const app = (process.argv[2] ?? join(here, "dist")).split(",").map((p) => resolve(p));
const exec = [resolve(process.argv[3] ?? join(here, "dist-exec"))];
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".css": "text/css" };

// Netlify / Cloudflare Pages _headers: a path (`*` a wildcard), then its headers; every matching block applies.
function headersOf(file) {
  const blocks = [];
  for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
    if (/^\//.test(line)) blocks.push({ re: new RegExp("^" + line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"), h: {} });
    else if (/^\s+\S+:/.test(line) && blocks.length) {
      const i = line.indexOf(":");
      blocks.at(-1).h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return (path) => Object.assign({}, ...blocks.filter((b) => b.re.test(path)).map((b) => b.h));
}

function serve(roots, port, host) {
  const root = roots[0];
  // dist/ gets deploy/webpod-top's _headers when it is deployed (build.sh).
  const own = join(root, "_headers");
  const headers = headersOf(existsSync(own) ? own : join(here, "../../deploy/webpod-top/_headers"));
  createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file = null;
    for (const r of roots) {
      let f = normalize(join(r, path));
      if (!f.startsWith(r)) return res.writeHead(403).end();
      if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
      if (existsSync(f)) {
        file = f;
        break;
      }
    }
    const h = { ...headers(path), "Accept-Ranges": "bytes" };
    if (!file || path === "/_headers") return res.writeHead(404, h).end();
    const size = statSync(file).size;
    h["Content-Type"] = TYPES[extname(file)] ?? "application/octet-stream";
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (m) {
      const start = Number(m[1]), end = Math.min(m[2] ? Number(m[2]) : size - 1, size - 1);
      if (start >= size) return res.writeHead(416, { ...h, "Content-Range": `bytes */${size}` }).end();
      res.writeHead(206, { ...h, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
      return req.method === "HEAD" ? res.end() : createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...h, "Content-Length": size });
    return req.method === "HEAD" ? res.end() : createReadStream(file).pipe(res);
  }).listen(port, host, () => console.log(`${roots.join(", ")} on http://${host === "127.0.0.1" ? "127.0.0.1" : "localhost"}:${port}/`));
}

serve(app, 4173, "localhost");
serve(exec, 4175, "127.0.0.1");
