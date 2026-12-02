// vite dev over https (@vitejs/plugin-basic-ssl) and clients of it in the pod that check its certificate: without a ca
// (self-signed: refused, as node does), with the certificate the plugin wrote as their ca, and what they see of it.
const { spawn } = require("child_process"), fs = require("fs"), https = require("https"), tls = require("tls"), crypto = require("crypto");
const port = 5380;
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", String(port), "--strictPort"], { stdio: ["ignore", "pipe", "inherit"] });
const get = (o) => new Promise((res) => https.get({ host: "localhost", port, path: "/src/greet.js", agent: false, ...o }, (r) => { r.resume(); r.on("end", () => res(r.statusCode + " " + r.socket.authorized)); }).on("error", (e) => res("error " + e.code)));
let out = "";
vite.stdout.on("data", async (d) => {
  out += d;
  if (!/ready in/.test(out) || vite.done) return;
  vite.done = true;
  try {
    const ca = fs.readFileSync("node_modules/.vite/basic-ssl/_cert.pem");
    console.log("no ca:", await get({}));
    console.log("no ca, rejectUnauthorized false:", await get({ rejectUnauthorized: false }));
    console.log("ca:", await get({ ca }));
    console.log("ca, another name:", await get({ ca, servername: "other.test" }));
    const c = await new Promise((res, rej) => { const t = tls.connect({ host: "localhost", port, ca, ALPNProtocols: ["http/1.1"] }, () => { res(t.getPeerCertificate(true)); t.destroy(); }).on("error", rej); });
    const sha = crypto.createHash("sha256").update(c.raw).digest("hex").toUpperCase().match(/../g).join(":");
    console.log("peer:", JSON.stringify(c.subject), c.subjectaltname, c.ca, c.bits, c.fingerprint256 === sha, c.issuerCertificate === c);
  } catch (e) { console.error(e); process.exitCode = 1; }
  vite.kill("SIGTERM");
});
vite.on("exit", () => process.exit());
