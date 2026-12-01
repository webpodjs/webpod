// The projects the IDE opens on first boot, one per mode (App.jsx).

// Guest mode (?mode=guest): a dependency-free Node server with live reload, on the pod's data disk.
export const ROOT = "/app";

export const files = {
  "server.js": `// Serves public/ on port 3000 and reloads open pages when a file changes.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "public");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };
const clients = new Set();
// Bumped on every change; a page reloads when the server is ahead of the version it was served at
// (also for changes made before its event stream connected).
let version = 0;
const reload = () =>
  \`<script>new EventSource("/__reload").onmessage = (e) => Number(e.data) > \${version} && location.reload();</script>\`;

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/__reload") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(\`data: \${version}\\n\\n\`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  let file = path.join(root, path.normalize(decodeURIComponent(url.pathname)));
  if (!file.startsWith(root)) return res.writeHead(403).end();
  if (file.endsWith(path.sep)) file += "index.html";
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404, { "content-type": "text/plain" }).end("not found\\n");
    const type = types[path.extname(file)] ?? "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    res.end(type === "text/html" ? data.toString().replace("</body>", reload() + "</body>") : data);
  });
}).listen(3000, () => console.log("listening on http://localhost:3000"));

let timer;
fs.watch(root, { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    version++;
    for (const c of clients) c.write(\`data: \${version}\\n\\n\`);
  }, 100);
});
`,
  "public/index.html": `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <h1>Hello from the pod</h1>
    <p>Edit <code>public/index.html</code> and save: this page reloads.</p>
    <p id="clock"></p>
    <script src="app.js"></script>
  </body>
</html>
`,
  "public/style.css": `body { font: 16px system-ui, sans-serif; margin: 2em; color: #222; }
h1 { color: #3a6ea5; }
`,
  "public/app.js": `setInterval(() => (document.getElementById("clock").textContent = new Date().toLocaleTimeString()), 1000);
`,
};

// Fast mode: a Vite project in /workspace, where host processes see it (docs/host-exec.md); npm install
// and vite dev run as host processes, and Vite's HMR updates the preview.
export const FAST_ROOT = "/workspace/app";

export const fastFiles = {
  "package.json": `{
  "name": "app",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite --port 3000 --strictPort",
    "build": "vite build"
  },
  "devDependencies": {
    "vite": "6.4.6"
  }
}
`,
  "index.html": `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/src/style.css" />
  </head>
  <body>
    <h1>Hello from the pod</h1>
    <p>Edit <code>src/main.js</code> or <code>src/style.css</code> and save: Vite updates this page.</p>
    <p id="clock"></p>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
  "src/main.js": `const clock = document.getElementById("clock");
const tick = () => (clock.textContent = new Date().toLocaleTimeString());
tick();
const timer = setInterval(tick, 1000);
// Vite's HMR: this module is replaced on save, without a reload.
import.meta.hot?.dispose(() => clearInterval(timer));
import.meta.hot?.accept();
`,
  "src/style.css": `body { font: 16px system-ui, sans-serif; margin: 2em; color: #222; }
h1 { color: #3a6ea5; }
`,
};
