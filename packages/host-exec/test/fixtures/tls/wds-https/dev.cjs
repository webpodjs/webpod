// webpack-dev-server with server: "https" (selfsigned's certificate on WebCrypto): its page, the bundle and its HMR
// WebSocket's first message, from a client in the pod, to dist/.
const { spawn } = require("child_process"), fs = require("fs"), https = require("https"), crypto = require("crypto");
const port = 5391;
const wds = spawn(process.execPath, ["node_modules/webpack-dev-server/bin/webpack-dev-server.js"], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
const get = (path) => new Promise((resolve, reject) => {
  https.get({ host: "localhost", port, path, rejectUnauthorized: false }, (r) => {
    let b = "";
    r.setEncoding("utf8");
    r.on("data", (d) => (b += d)).on("end", () => resolve({ status: r.statusCode, body: b }));
  }).on("error", reject);
});
const ws = () => new Promise((resolve, reject) => {
  const q = https.request({ host: "localhost", port, path: "/ws", rejectUnauthorized: false, headers: { origin: "https://localhost:" + port, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": crypto.randomBytes(16).toString("base64") } });
  q.on("upgrade", (res, sock, head) => {
    const frame = (buf) => { sock.destroy(); resolve(res.statusCode + " " + buf.subarray(2, 2 + (buf[1] & 127)).toString()); };
    if (head.length) frame(head); else sock.once("data", frame);
  });
  q.on("response", (res) => resolve("no upgrade: " + res.statusCode));
  q.on("error", reject);
  q.end();
});
let out = "";
const t = Date.now();
const on = async (d) => {
  out += d;
  if (!/compiled successfully/.test(out) || wds.done) return;
  wds.done = true;
  try {
    fs.mkdirSync("dist", { recursive: true });
    const plain = out.replace(/\x1b\[[0-9;]*m/g, "");
    fs.writeFileSync("dist/url.txt", (/Loopback: (\S+)/.exec(plain)?.[1] ?? "?").replace(String(port), "PORT") + "\n");
    for (const p of ["/", "/main.js"]) {
      const r = await get(p);
      fs.writeFileSync("dist/" + (p === "/" ? "index.html" : p.slice(1)) + ".txt", r.status + "\n" + r.body.split(process.cwd()).join("<root>").split(String(port)).join("PORT"));
    }
    fs.writeFileSync("dist/ws.txt", (await ws()) + "\n");
    console.log("dev: served in", Date.now() - t, "ms");
  } catch (e) { console.error(e); process.exitCode = 1; }
  wds.kill("SIGTERM");
};
wds.stdout.on("data", on);
wds.stderr.on("data", on);
wds.on("exit", () => process.exit());
