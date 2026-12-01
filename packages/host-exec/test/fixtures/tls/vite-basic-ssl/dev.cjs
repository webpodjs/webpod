// vite dev over https (@vitejs/plugin-basic-ssl's self-signed certificate: http2's secure server with allowHTTP1): the
// page, the modules as the dev server serves them and its HMR WebSocket's first message, from a client in the pod, to
// dist/.
const { spawn } = require("child_process"), fs = require("fs"), https = require("https"), crypto = require("crypto");
const port = 5280 + Math.floor(Math.random() * 100);
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", String(port), "--strictPort"], { stdio: ["ignore", "pipe", "inherit"] });
const get = (path) => new Promise((resolve, reject) => {
  https.get({ host: "localhost", port, path, rejectUnauthorized: false }, (r) => {
    const alpn = r.socket.alpnProtocol;
    let b = "";
    r.setEncoding("utf8");
    r.on("data", (d) => (b += d)).on("end", () => resolve({ status: r.statusCode, alpn, body: b }));
  }).on("error", reject);
});
// The HMR WebSocket (vite-hmr, with the client's token): the upgrade and the server's first frame.
const hmr = (token) => new Promise((resolve, reject) => {
  const q = https.request({ host: "localhost", port, path: "/?token=" + token, rejectUnauthorized: false, headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": crypto.randomBytes(16).toString("base64"), "sec-websocket-protocol": "vite-hmr" } });
  q.on("upgrade", (res, sock, head) => {
    const frame = (buf) => { sock.destroy(); resolve(res.statusCode + " " + res.headers["sec-websocket-protocol"] + " " + buf.subarray(2, 2 + (buf[1] & 127)).toString()); };
    if (head.length) frame(head); else sock.once("data", frame);
  });
  q.on("response", (res) => resolve("no upgrade: " + res.statusCode));
  q.on("error", reject);
  q.end();
});
let out = "";
const t = Date.now();
vite.stdout.on("data", async (d) => {
  out += d;
  if (!/ready in[\s\S]*Local:.*\n/.test(out) || vite.done) return;
  vite.done = true;
  try {
    fs.mkdirSync("dist", { recursive: true });
    const url = /Local:\s+(\S+)/.exec(out.replace(/\x1b\[[0-9;]*m/g, ""))?.[1];
    fs.writeFileSync("dist/url.txt", String(url).replace(String(port), "PORT") + "\n");
    for (const p of ["/", "/src/main.js", "/src/greet.js"]) {
      const r = await get(p);
      const code = r.body.split(process.cwd()).join("<root>").replace(/\?v=[0-9a-f]{8}/g, "?v=H").replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");
      fs.writeFileSync("dist/" + (p === "/" ? "index.html" : p.split("/").pop()) + ".txt", r.status + " " + r.alpn + "\n" + code);
    }
    const client = (await get("/@vite/client")).body;
    const token = /const wsToken = "([^"]*)"/.exec(client)?.[1];
    fs.writeFileSync("dist/hmr.txt", (await hmr(token)) + "\n");
    console.log("dev: served in", Date.now() - t, "ms");
  } catch (e) { console.error(e); process.exitCode = 1; }
  vite.kill("SIGTERM");
});
vite.on("exit", () => process.exit());
