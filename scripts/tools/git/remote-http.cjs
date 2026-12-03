// git-remote-http and git-remote-https of webpod's git (scripts/tools/git): git's remote helper for smart HTTP, as
// git's own remote-curl does it: the commands git sends on stdin (capabilities, option, list, fetch, push), the HTTP
// requests on node's http and https (in host mode the pod's network), and fetch-pack and send-pack with --stateless-rpc
// as children of this package's git, whose requests it posts and whose answers it writes back. git without threads
// demultiplexes a sideband with a fork (start_async), which WASI has not: the children are told the server has none
// (side-band and side-band-64k out of the capabilities they read), the requests ask for side-band-64k all the same, and
// the answers are demultiplexed here: band 1 to the child, band 2 as git prints it ("remote: ..."), band 3 an error.
// Protocol v0 (no stateless-connect: git falls back to list and fetch); no dumb HTTP.
"use strict";
const { spawn } = require("child_process");
const fs = require("fs"), http = require("http"), https = require("https"), path = require("path"), zlib = require("zlib");

const pkg = path.join(__dirname, "..");
// git's own commands: the exec path's git (GIT_EXEC_PATH, which git sets for its children), else, as there is none in
// this package's, its wasm with the argv[0] git finds its prefix from (as git's own children are, run-command.c on WASI)
const execGit = process.env.GIT_EXEC_PATH ? path.join(process.env.GIT_EXEC_PATH, "git") : null;
const [GIT, GIT_ARGV0] = execGit && fs.existsSync(execGit) ? [execGit, "git"] : [path.join(pkg, "bin", "git.wasm"), path.join(pkg, "bin", "git")];
const VERSION = require(path.join(pkg, "package.json")).upstream?.version ?? "2.56.1";
const AGENT = "git/" + VERSION;

const err = (s) => process.stderr.write(s);
const die = (msg, code = 128) => { err("fatal: " + msg + "\n"); flushAndExit(code); };
const error = (msg) => err("error: " + msg + "\n");
const warning = (msg) => err("warning: " + msg + "\n");
function flushAndExit(code) {
  process.exitCode = code;
  process.stdout.write("", () => process.exit(code));
  throw new Exit();
}
class Exit extends Error {}

// pkt-lines (the protocol's text as bytes: latin1 strings, as git's commands are read)
const pkt = (payload) => {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "latin1");
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]);
};
const FLUSH = Buffer.from("0000");
// what git is told: the bytes of a latin1 string (a ref's name in UTF-8 as it came)
const out = (s) => process.stdout.write(Buffer.from(s, "latin1"));
/** A pkt-line reader of a byte stream: read() -> { flush } | { data } | null (end); rest() -> the bytes left. */
function pktReader(stream) {
  let buf = Buffer.alloc(0), ended = false, waiting = null;
  stream.on("data", (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; waiting?.(); });
  stream.on("end", () => { ended = true; waiting?.(); });
  stream.on("error", () => { ended = true; waiting?.(); });
  const need = async (n) => { while (buf.length < n && !ended) await new Promise((ok) => (waiting = ok)); waiting = null; return buf.length >= n; };
  return {
    async read() {
      if (!(await need(4))) return null;
      const len = parseInt(buf.subarray(0, 4).toString("latin1"), 16);
      if (Number.isNaN(len)) die("protocol error: bad line length character: " + buf.subarray(0, 4).toString("latin1"));
      if (len < 4) { buf = buf.subarray(4); return { flush: len }; }
      if (!(await need(len))) return null;
      const data = buf.subarray(4, len);
      buf = buf.subarray(len);
      return { data };
    },
    async rest() { while (!ended) await new Promise((ok) => (waiting = ok)); waiting = null; return buf; },
  };
}

// The URL (with a slash at its end, as remote-curl's), and as messages show it: without a user and password.
const [remoteName, urlArg] = process.argv.slice(2);
if (!remoteName) { error("remote-curl: usage: git remote-curl <remote> [<url>]"); process.exit(1); }
let url = urlArg ?? remoteName;
if (!url.endsWith("/")) url += "/";
const anonymize = (u) => u.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@]*@/, "$1");

const options = { verbosity: 1, progress: !!process.stderr.isTTY, thin: true, depth: 0, deepenSince: null, deepenNot: [], deepenRelative: false, followtags: false, dryRun: false, checkConnectivity: false, cloning: false, updateShallow: false, pushCert: null, atomic: false, pushOptions: [], cas: [], forceIfIncludes: false, fromPromisor: false, refetch: false, filter: null, objectFormat: false };
const bool = (v, set) => (v === "true" ? (set(true), 0) : v === "false" ? (set(false), 0) : -1);
const unquote = (v) => (v.startsWith('"') ? JSON.parse(v.replace(/\\([0-7]{3})/g, (_, o) => "\\u00" + parseInt(o, 8).toString(16).padStart(2, "0"))) : v);
// remote-curl's set_option: 0 ok, -1 an invalid value, 1 unsupported
function setOption(name, value) {
  switch (name) {
    case "verbosity": { if (!/^-?\d+$/.test(value)) return -1; options.verbosity = Number(value); return 0; }
    case "progress": return bool(value, (b) => (options.progress = b));
    case "depth": { if (!/^\d+$/.test(value)) return -1; options.depth = Number(value); return 0; }
    case "deepen-since": options.deepenSince = value; return 0;
    case "deepen-not": options.deepenNot.push(value); return 0;
    case "deepen-relative": return bool(value, (b) => (options.deepenRelative = b));
    case "followtags": return bool(value, (b) => (options.followtags = b));
    case "dry-run": return bool(value, (b) => (options.dryRun = b));
    case "check-connectivity": return bool(value, (b) => (options.checkConnectivity = b));
    case "cas": try { options.cas.push("--force-with-lease=" + unquote(value)); return 0; } catch { return -1; }
    case "force-if-includes": return bool(value, (b) => (options.forceIfIncludes = b));
    case "cloning": return bool(value, (b) => (options.cloning = b));
    case "update-shallow": return bool(value, (b) => (options.updateShallow = b));
    case "pushcert": if (value === "if-asked") { options.pushCert = "if-asked"; return 0; } return bool(value, (b) => (options.pushCert = b ? "yes" : null));
    case "atomic": return bool(value, (b) => (options.atomic = b));
    case "push-option": try { options.pushOptions.push(unquote(value)); return 0; } catch { die("invalid quoting in push-option value: '" + value + "'"); }
    case "family": return ["ipv4", "ipv6", "all"].includes(value) ? ((options.family = value === "ipv4" ? 4 : value === "ipv6" ? 6 : 0), 0) : -1;
    case "from-promisor": options.fromPromisor = true; return 0;
    case "refetch": options.refetch = true; return 0;
    case "filter": options.filter = value; return 0;
    case "object-format": if (value !== "true") die("unknown value for object-format: " + value); options.objectFormat = true; return 0;
    default: return 1;
  }
}

// git, a child: its stdin and stdout pipes (stderr ours), or as given.
const git = (args, stdio = ["pipe", "pipe", "inherit"], env = process.env) => spawn(GIT, args, { argv0: GIT_ARGV0, stdio, env });
const exitOf = (child) => new Promise((ok) => { if (child.exitCode !== null) return ok(child.exitCode); child.on("error", () => ok(127)); child.on("close", (code, sig) => ok(code ?? 128 + 9)); });
/** git with stdin text: { code, out }. */
async function gitText(args, input) {
  const child = git(args);
  const chunks = [];
  child.stdout.on("data", (d) => chunks.push(d));
  child.stdin.on("error", () => {});
  child.stdin.end(input ?? "");
  const code = await exitOf(child);
  return { code, out: Buffer.concat(chunks).toString() };
}

// The http.* settings that apply to the URL (http.<key>, http.<url>.<key> of a URL it starts with: the longest's for
// one value, all of them in order for http.extraHeader, an empty one clearing the list, as git's urlmatch): extraHeader,
// userAgent, followRedirects, sslVerify.
const config = { extraHeaders: [], userAgent: null, followRedirects: "initial", sslVerify: true };
async function readConfig() {
  const r = await gitText(["config", "--null", "--get-regexp", "^http\\."]);
  const base = url.toLowerCase(), best = {};
  for (const entry of r.out.split("\0")) {
    const nl = entry.indexOf("\n");
    if (nl < 0) continue;
    const name = entry.slice(5, nl), value = entry.slice(nl + 1), dot = name.lastIndexOf(".");
    const scope = dot < 0 ? "" : name.slice(0, dot), key = name.slice(dot + 1).toLowerCase();
    const next = base[scope.length];
    if (scope && !(base.startsWith(scope.toLowerCase()) && (scope.endsWith("/") || next === undefined || next === "/"))) continue;
    if (key === "extraheader") { if (value) config.extraHeaders.push(value); else config.extraHeaders = []; continue; }
    if ((best[key] ?? -1) > scope.length) continue;
    best[key] = scope.length;
    if (key === "useragent") config.userAgent = value;
    else if (key === "followredirects") config.followRedirects = value;
    else if (key === "sslverify") config.sslVerify = !/^(false|no|off|0)$/i.test(value);
  }
  if (process.env.GIT_HTTP_USER_AGENT) config.userAgent = process.env.GIT_HTTP_USER_AGENT;
  if (process.env.GIT_SSL_NO_VERIFY) config.sslVerify = false;
}

// Credentials (git's http_auth): the URL's user and password, else git credential fill once a server asks (401); a
// success approves them, a 401 with them rejects them. They are the origin's of the URL they are for (auth.origin) and
// go to it alone, as curl's (no credentials to another host, port or scheme a redirect leads to): after a redirect to
// another origin they are that URL's (git's credential_from_url), filled for it once it asks.
const auth = {};
function authFrom(u) {
  Object.assign(auth, { fields: null, approved: false, user: undefined, pass: undefined, origin: new URL(u).origin });
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/@]*)@/.exec(u);
  if (m) {
    const [user, pass] = m[1].split(":");
    auth.user = decodeURIComponent(user);
    // (a user and password of the URL are approved and rejected as filled ones are: credential helpers keep them)
    if (pass !== undefined) { auth.pass = decodeURIComponent(pass); auth.fields = [["url", u]]; }
  }
}
authFrom(url);
const hasAuth = () => auth.user !== undefined && auth.pass !== undefined;
// (the extra headers that are credentials, http.<url>.extraHeader's, go to the remote's origin alone, as curl's)
const configOrigin = new URL(url).origin;
const credentialHeader = (name) => /^(authorization|proxy-authorization|cookie)$/i.test(name);
const credentialText = (fields) => fields.map(([k, v]) => k + "=" + v + "\n").join("") + "\n";
async function credentialFill() {
  const r = await gitText(["credential", "fill"], "url=" + url + "\n\n");
  if (r.code !== 0) flushAndExit(128);
  auth.fields = r.out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]);
  const get = (k) => auth.fields.find(([x]) => x === k)?.[1];
  auth.user = get("username");
  auth.pass = get("password");
  auth.origin = new URL(url).origin;
}
async function credentialApprove() {
  if (auth.approved || !auth.fields) return;
  auth.approved = true;
  await gitText(["credential", "approve"], credentialText(auth.fields));
}
async function credentialReject() {
  if (!auth.fields) return;
  await gitText(["credential", "reject"], credentialText(auth.fields));
}

const agents = { "http:": new http.Agent({ keepAlive: true }), "https:": new https.Agent({ keepAlive: true }) };
/** One request: { status, headers, res (the body's stream) }; network errors as curl says them (unable to access ...). */
function request(method, target, headers, body) {
  const u = new URL(target);
  const h = { "User-Agent": config.userAgent ?? AGENT, Accept: "*/*", Pragma: "no-cache", ...headers };
  for (const x of config.extraHeaders) {
    const i = x.indexOf(":"), name = x.slice(0, i).trim();
    if (i > 0 && (u.origin === configOrigin || !credentialHeader(name))) h[name] = x.slice(i + 1).trim();
  }
  if (hasAuth() && u.origin === auth.origin) h.Authorization = "Basic " + Buffer.from(auth.user + ":" + auth.pass).toString("base64");
  if (body) h["Content-Length"] = String(body.length);
  const mod = u.protocol === "https:" ? https : http;
  const t0 = Date.now();
  return new Promise((ok, no) => {
    const req = mod.request({ method, protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: h, agent: agents[u.protocol], family: options.family, ...(u.protocol === "https:" ? { rejectUnauthorized: config.sslVerify } : {}) }, (res) => ok({ status: res.statusCode, headers: res.headers, res }));
    req.on("error", (e) => {
      const port = u.port || (u.protocol === "https:" ? 443 : 80), ms = Date.now() - t0;
      // (curl 8's words)
      no(new Error(e.code === "ECONNREFUSED" ? "Failed to connect to " + u.hostname + ":" + port + " after " + ms + " ms: Could not connect to server"
        : e.code === "ENOTFOUND" || e.code === "EAI_AGAIN" ? "Could not resolve host: " + u.hostname
        : e.code === "ETIMEDOUT" ? "Failed to connect to " + u.hostname + ":" + port + " after " + ms + " ms: Timeout was reached"
        : e.message));
    });
    req.end(body);
  });
}
const readAll = async (res) => { const parts = []; for await (const d of res) parts.push(d); return Buffer.concat(parts); };

// A server's text/plain body, as remote-curl shows it (show_http_message).
function showHttpMessage(headers, body) {
  const type = String(headers["content-type"] ?? "").split(";")[0].trim();
  if (type !== "text/plain") return;
  const text = body.toString().trim();
  if (text) for (const l of text.split("\n")) err("remote: " + l + "\n");
}

// The ref advertisement of a service (discover_refs): GET info/refs?service=..., following redirects (the initial request
// only, http.followRedirects), the base URL then the redirect's. A 401 with credentials is their failure (git's
// HTTP_NOAUTH), without them a fill: for the redirect's URL once there was one (git's http_request_reauth).
let lastDiscovery = null;
async function discoverRefs(service, forPush) {
  if (lastDiscovery?.service === service) return lastDiscovery;
  const tail = "info/refs" + (url.includes("?") ? "&" : "?") + "service=" + service, asked = url + tail;
  let target = asked, r;
  for (let hops = 0; ; hops++) {
    try { r = await request("GET", target, { "Cache-Control": "no-cache" }); } catch (e) { die("unable to access '" + anonymize(url) + "': " + e.message); }
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location && config.followRedirects !== "false" && hops < 20) {
      await readAll(r.res);
      target = new URL(r.headers.location, target).href;
      continue;
    }
    if (r.status === 401 && !hasAuth() && hops < 20) {
      await readAll(r.res);
      if (target !== url + tail && target.endsWith(tail)) {
        url = target.slice(0, -tail.length);
        authFrom(url);
      }
      await credentialFill();
      continue;
    }
    break;
  }
  const body = await readAll(r.res);
  if (r.status === 401) { await credentialReject(); showHttpMessage(r.headers, body); die("Authentication failed for '" + anonymize(url) + "'"); }
  if (r.status === 404 || r.status === 410) { showHttpMessage(r.headers, body); die("repository '" + anonymize(url) + "' not found"); }
  if (r.status === 429) { showHttpMessage(r.headers, body); die("rate limited by '" + anonymize(url) + "', please try again later"); }
  if (r.status < 200 || r.status >= 300) { showHttpMessage(r.headers, body); die("unable to access '" + anonymize(url) + "': The requested URL returned error: " + r.status); }
  await credentialApprove();
  if (target !== url + tail) {
    if (!target.endsWith(tail)) die("unable to update url base from redirection:\n  asked for: " + asked + "\n   redirect: " + target);
    url = target.slice(0, -tail.length);
    if (new URL(url).origin !== auth.origin) authFrom(url);
  }
  if (options.verbosity && !asked.startsWith(url)) warning("redirecting to " + anonymize(url));
  const type = String(r.headers["content-type"] ?? "").split(";")[0].trim();
  if (type !== "application/x-" + service + "-advertisement") die(anonymize(url) + " is not a smart HTTP server: webpod's git has no dumb HTTP transport");
  // "# service=<service>" and what follows up to a flush, then the refs (a v0 advertisement) up to the next flush
  let at = 0;
  const next = () => {
    if (at + 4 > body.length) die("invalid server response; got end of file");
    const len = parseInt(body.subarray(at, at + 4).toString("latin1"), 16);
    if (Number.isNaN(len)) die("invalid server response; got '" + body.subarray(at, at + 4).toString("latin1") + "'");
    const start = at;
    at += len < 4 ? 4 : len;
    return { len, start, line: len < 4 ? null : body.subarray(start + 4, at).toString("latin1").replace(/\n$/, "") };
  };
  const first = next();
  if (first.line === null) die("invalid server response; expected service, got flush packet");
  if (first.line !== "# service=" + service) die("invalid server response; got '" + first.line + "'");
  while (next().line !== null);
  const headsAt = at, refs = [], caps = new Set(), symrefs = new Map();
  for (;;) {
    const p = next();
    if (p.line === null) break;
    let line = p.line;
    const nul = line.indexOf("\0");
    if (nul >= 0) { for (const c of line.slice(nul + 1).split(" ")) if (c) caps.add(c); line = line.slice(0, nul); }
    if (line.startsWith("shallow ") || line.startsWith("version ")) continue;
    const sp = line.indexOf(" ");
    const oid = line.slice(0, sp), name = line.slice(sp + 1);
    if (name === "capabilities^{}") continue;
    refs.push({ oid, name });
  }
  for (const c of caps) if (c.startsWith("symref=")) { const [from, to] = c.slice(7).split(":"); symrefs.set(from, to); }
  const objectFormat = [...caps].find((c) => c.startsWith("object-format="))?.slice(14) ?? "sha1";
  // (what the child reads: the advertisement with side-band and side-band-64k out of its capabilities)
  const heads = Buffer.from(body.subarray(headsAt));
  lastDiscovery = { service, refs, caps, symrefs, objectFormat, heads: withoutSideband(heads) };
  return lastDiscovery;
}

// The advertisement's first line without side-band, side-band-64k.
function withoutSideband(heads) {
  if (heads.length < 4) return heads;
  const len = parseInt(heads.subarray(0, 4).toString("latin1"), 16);
  if (Number.isNaN(len) || len < 4) return heads;
  const line = heads.subarray(4, len), nul = line.indexOf(0);
  if (nul < 0) return heads;
  const nl = line[line.length - 1] === 0x0a ? "\n" : "";
  const caps = line.subarray(nul + 1, line.length - nl.length).toString("latin1").split(" ").filter((c) => c && c !== "side-band" && c !== "side-band-64k");
  const rewritten = Buffer.concat([line.subarray(0, nul + 1), Buffer.from(caps.join(" ") + nl, "latin1")]);
  return Buffer.concat([pkt(rewritten), heads.subarray(len)]);
}
// A request with side-band-64k among its capabilities: those of its first want line (want <oid> <caps>\n), or of its
// first command (<old> <new> <ref>\0<caps>, after the shallow lines of a shallow repository's push).
function withSideband(body, service) {
  for (let at = 0; at + 4 <= body.length; ) {
    const len = parseInt(body.subarray(at, at + 4).toString("latin1"), 16);
    if (Number.isNaN(len) || len < 4 || at + len > body.length) return body;
    let line = body.subarray(at + 4, at + len).toString("latin1");
    if (service === "git-upload-pack" ? line.startsWith("want ") : line.includes("\0")) {
      const nl = line.endsWith("\n") ? "\n" : "";
      if (nl) line = line.slice(0, -1);
      line += service === "git-upload-pack" || !line.endsWith("\0") ? " side-band-64k" : "side-band-64k";
      return Buffer.concat([body.subarray(0, at), pkt(Buffer.from(line + nl, "latin1")), body.subarray(at + len)]);
    }
    if (service === "git-upload-pack") return body;
    at += len;
  }
  return body;
}

function outputRefs(d, forPush) {
  let s = "";
  if (options.objectFormat) s += ":object-format " + d.objectFormat + "\n";
  for (const r of d.refs) {
    // (for a push, get_remote_heads' REF_NORMAL: refs/ names that are valid, no peeled tags, no HEAD)
    if (forPush && (!r.name.startsWith("refs/") || r.name.endsWith("^{}") || !validRefname(r.name.slice(5)))) continue;
    s += !forPush && d.symrefs.has(r.name) ? "@" + d.symrefs.get(r.name) + " " + r.name + "\n" : r.oid + " " + r.name + "\n";
  }
  out(s + "\n");
}
// check_refname_format with REFNAME_ALLOW_ONELEVEL
function validRefname(name) {
  if (!name || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock") || name === "@") return false;
  return name.split("/").every((c) => c && !c.startsWith(".") && !c.includes("..") && !c.endsWith(".lock") && !/[\x00-\x20\x7f~^:?*[\\]/.test(c) && !c.includes("@{"));
}

// The sideband of an answer (the band each packet's first byte names), as git's demultiplex_sideband shows bands 2 and
// 3: "remote: " before each line, a clear-to-end-of-line or eight spaces after it, control characters but colors as ^X.
const tty = process.stderr.isTTY && process.env.TERM && process.env.TERM !== "dumb";
const PREFIX = tty ? "\x1b[Kremote: " : "remote: ", SUFFIX = tty ? "" : "        ";
const KEYWORDS = [["hint", "\x1b[33m"], ["warning", "\x1b[1;33m"], ["success", "\x1b[1;32m"], ["error", "\x1b[1;31m"]];
function sanitize(s) {
  let o = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f || c === 9 || c === 10) { o += s[i]; continue; }
    const m = c === 0x1b && /^\x1b\[[0-9:;]*m/.exec(s.slice(i));
    if (m) { o += m[0]; i += m[0].length - 1; continue; }
    o += "^" + (c === 0x7f ? "?" : String.fromCharCode(0x40 + c));
  }
  return o;
}
function colorize(s) {
  if (!tty) return sanitize(s);
  const lead = /^\s*/.exec(s)[0], rest = s.slice(lead.length);
  for (const [k, color] of KEYWORDS) if (rest.toLowerCase().startsWith(k) && (rest.length === k.length || !/[A-Za-z0-9]/.test(rest[k.length]))) return lead + color + rest.slice(0, k.length) + "\x1b[m" + sanitize(rest.slice(k.length));
  return lead + sanitize(rest);
}
function sideband() {
  let scratch = "";
  return {
    progress(text) {
      let b = text;
      for (let brk; (brk = b.search(/[\n\r]/)) >= 0; b = b.slice(brk + 1)) {
        if (scratch && !brk) scratch += SUFFIX;
        if (!scratch) scratch = PREFIX;
        if (brk > 0) scratch += colorize(b.slice(0, brk)) + SUFFIX;
        err(scratch + b[brk]);
        scratch = "";
      }
      if (b) { if (!scratch) scratch = PREFIX; scratch += colorize(b); }
    },
    error(text) { err((scratch ? scratch + "\n" : "") + PREFIX + colorize(text) + "\n"); scratch = ""; },
    end() { if (scratch) err(scratch + "\n"); scratch = ""; },
  };
}

// One request of the child's, posted (post_rpc), its answer to the child's stdin: the sideband taken apart once a
// packet of band 1, 2 or 3 came (the ACKs and NAKs before it, shallow lines too, are the child's as they are).
async function postRpc(service, body, gzip, childIn) {
  const sb = (lastDiscovery?.caps ?? new Set()).has("side-band-64k");
  let payload = sb ? withSideband(body, service) : body;
  const headers = { "Content-Type": "application/x-" + service + "-request", Accept: "application/x-" + service + "-result" };
  if (gzip && payload.length > 1024) { payload = zlib.gzipSync(payload, { level: 9 }); headers["Content-Encoding"] = "gzip"; }
  if (options.verbosity > 1) err("POST " + service + " (" + (headers["Content-Encoding"] ? "gzip " + body.length + " to " + payload.length : body.length) + " bytes)\n");
  let r;
  for (let tries = 0; ; tries++) {
    try { r = await request("POST", url + service, headers, payload); } catch (e) { error("RPC failed; " + e.message); return false; }
    if (r.status === 401 && !hasAuth() && tries < 2) { await readAll(r.res); await credentialFill(); continue; }
    break;
  }
  if (r.status !== 200) {
    await readAll(r.res);
    if (r.status === 401) await credentialReject();
    error("RPC failed; HTTP " + r.status + " curl 22 The requested URL returned error: " + r.status);
    return false;
  }
  await credentialApprove();
  const write = (b) => (childIn.writable && !childIn.write(b) ? new Promise((ok) => { childIn.once("drain", ok); childIn.once("close", ok); }) : null);
  const bands = sideband();
  let buf = Buffer.alloc(0), inBand = false, any = false, done = false;
  for await (const chunk of r.res) {
    any = true;
    if (done) continue;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 4) break;
      const len = parseInt(buf.subarray(0, 4).toString("latin1"), 16);
      if (Number.isNaN(len)) { error("protocol error: bad line length character: " + buf.subarray(0, 4).toString("latin1")); return false; }
      if (len < 4) {
        buf = buf.subarray(4);
        if (inBand) { done = true; bands.end(); break; }
        await write(Buffer.from(len.toString(16).padStart(4, "0")));
        continue;
      }
      if (buf.length < len) break;
      const data = buf.subarray(4, len), band = data[0];
      if (sb && (band === 1 || band === 2 || band === 3)) {
        inBand = true;
        if (band === 1) await write(data.subarray(1));
        else if (band === 2) bands.progress(data.subarray(1).toString());
        else { bands.error(data.subarray(1).toString()); done = true; childIn.end(); break; }
      } else await write(buf.subarray(0, len));
      buf = buf.subarray(len);
    }
  }
  if (buf.length && !done) await write(buf);
  bands.end();
  return any;
}

// The child (fetch-pack or send-pack --stateless-rpc) and its requests (rpc_service): what it prints once it has no more
// is what git is told.
async function rpcService(service, args, preamble, heads, gzip) {
  const child = git(args);
  child.stdin.on("error", () => {});
  child.stdin.write(preamble);
  child.stdin.write(heads);
  const reader = pktReader(child.stdout);
  let failed = false;
  for (;;) {
    const first = await reader.read();
    if (!first || !first.data) break;
    const parts = [first.data];
    for (;;) {
      const p = await reader.read();
      if (!p) break;
      if (!p.data) break;
      parts.push(p.data);
    }
    if (!(await postRpc(service, Buffer.concat(parts), gzip, child.stdin))) { failed = true; break; }
  }
  child.stdin.end();
  const result = await reader.rest();
  const code = await exitOf(child);
  return { failed: failed || code !== 0, result: failed ? Buffer.alloc(0) : result };
}

async function fetch(refs) {
  const d = await discoverRefs("git-upload-pack", false);
  const args = ["fetch-pack", "--stateless-rpc", "--stdin", "--lock-pack"];
  if (options.followtags) args.push("--include-tag");
  if (options.thin) args.push("--thin");
  if (options.verbosity >= 3) args.push("-v", "-v");
  if (options.checkConnectivity) args.push("--check-self-contained-and-connected");
  if (options.cloning) args.push("--cloning");
  if (options.updateShallow) args.push("--update-shallow");
  if (!options.progress) args.push("--no-progress");
  if (options.depth) args.push("--depth=" + options.depth);
  if (options.deepenSince) args.push("--shallow-since=" + options.deepenSince);
  for (const n of options.deepenNot) args.push("--shallow-exclude=" + n);
  if (options.deepenRelative && options.depth) args.push("--deepen-relative");
  if (options.fromPromisor) args.push("--from-promisor");
  if (options.refetch) args.push("--refetch");
  if (options.filter) args.push("--filter=" + options.filter);
  args.push(url);
  const preamble = Buffer.concat([...refs.map(([oid, name]) => { if (!name) die("cannot fetch by sha1 over smart http"); return pkt(oid + " " + name + "\n"); }), FLUSH]);
  const r = await rpcService("git-upload-pack", args, preamble, d.heads, true);
  if (r.result.length) process.stdout.write(r.result);
  return !r.failed;
}

async function push(specs) {
  const d = await discoverRefs("git-receive-pack", true);
  const args = ["send-pack", "--stateless-rpc", "--helper-status"];
  if (options.thin) args.push("--thin");
  if (options.dryRun) args.push("--dry-run");
  if (options.pushCert) args.push("--signed=" + options.pushCert);
  if (options.atomic) args.push("--atomic");
  if (options.verbosity === 0) args.push("--quiet");
  else if (options.verbosity > 1) args.push("--verbose");
  for (const o of options.pushOptions) args.push("--push-option=" + o);
  args.push(options.progress ? "--progress" : "--no-progress");
  args.push(...options.cas, url);
  if (options.forceIfIncludes) args.push("--force-if-includes");
  args.push("--stdin");
  const preamble = Buffer.concat([...specs.map((s) => pkt(s + "\n")), FLUSH]);
  const r = await rpcService("git-receive-pack", args, preamble, d.heads, false);
  if (r.result.length) process.stdout.write(r.result);
  lastDiscovery = null;
  return !r.failed;
}

async function* lines(stream) {
  let buf = "";
  for await (const chunk of stream) {
    buf += chunk;
    for (let i; (i = buf.indexOf("\n")) >= 0; ) { yield buf.slice(0, i); buf = buf.slice(i + 1); }
  }
  if (buf) yield buf;
}

async function main() {
  process.stdin.setEncoding("latin1");
  const it = lines(process.stdin);
  const next = async () => { const r = await it.next(); return r.done ? null : r.value; };
  if (urlArg === undefined) {
    const r = await gitText(["config", "--get", "remote." + remoteName + ".url"]);
    url = r.out.trim() || remoteName;
    if (!url.endsWith("/")) url += "/";
  }
  await readConfig();
  for (;;) {
    const line = await next();
    if (line === null || line === "") break;
    if (line === "capabilities") out("fetch\noption\npush\ncheck-connectivity\nobject-format\n\n");
    else if (line.startsWith("option ")) {
      const rest = line.slice(7), sp = rest.indexOf(" ");
      const r = setOption(sp < 0 ? rest : rest.slice(0, sp), sp < 0 ? "true" : rest.slice(sp + 1));
      out(r === 0 ? "ok\n" : r < 0 ? "error invalid value\n" : "unsupported\n");
    } else if (line === "list" || line.startsWith("list ")) {
      const forPush = line.slice(4).includes("for-push");
      outputRefs(await discoverRefs(forPush ? "git-receive-pack" : "git-upload-pack", forPush), forPush);
    } else if (line.startsWith("fetch ")) {
      const refs = [];
      for (let l = line; ; ) {
        if (!l.startsWith("fetch ")) die("http transport does not support " + l);
        const m = /^fetch ([0-9a-f]{40,64})(?: (.*))?$/.exec(l);
        if (!m) die("protocol error: expected sha/ref, got '" + l.slice(6) + "'");
        refs.push([m[1], m[2] ?? ""]);
        l = await next();
        if (l === null) return;
        if (l === "") break;
      }
      if (!(await fetch(refs))) flushAndExit(128);
      out("\n");
    } else if (line.startsWith("push ")) {
      const specs = [];
      for (let l = line; ; ) {
        if (!l.startsWith("push ")) die("http transport does not support " + l);
        specs.push(l.slice(5));
        l = await next();
        if (l === null) return;
        if (l === "") break;
      }
      const ok = await push(specs);
      out("\n");
      if (!ok) flushAndExit(128);
    } else { error("remote-curl: unknown command '" + line + "' from git"); flushAndExit(1); }
  }
  flushAndExit(0);
}

main().catch((e) => { if (e instanceof Exit) return; err("fatal: " + (e?.stack ?? e) + "\n"); process.exit(128); });
