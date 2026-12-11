// The host inspector's endpoint (docs/design/host-inspector.md, section 4): node's inspector socket server
// (src/inspector_socket_server.cc) over the connections of the inspector port, in the io Worker. It never holds the
// program's objects: a session's WebSocket messages go to the debuggee's mailbox (src/inspector/mailbox.js), its
// answers come back with fromDebuggee.
//   server = inspectorServer({ uuid, address: () => "127.0.0.1:9229", target: { title, url }, version, mailbox, poke })
//   server.connection(write(bytes), close()) -> { data(bytes), end() }   a TCP connection to the port
//   server.fromDebuggee(m)                                                  the debuggee's { t: "msg", s, m } / { t: "drained" }
import { mailboxWriter } from "./mailbox.js";

const enc = new TextEncoder(), dec = new TextDecoder();
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// SHA-1 (the WebSocket handshake's accept key), small and synchronous.
function sha1(bytes) {
  const ml = bytes.length, words = new Uint32Array((((ml + 8) >> 6) + 1) * 16);
  for (let i = 0; i < ml; i++) words[i >> 2] |= bytes[i] << (24 - (i & 3) * 8);
  words[ml >> 2] |= 0x80 << (24 - (ml & 3) * 8);
  words[words.length - 1] = ml * 8;
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let i = 0; i < words.length; i += 16) {
    for (let t = 0; t < 16; t++) w[t] = words[i + t];
    for (let t = 16; t < 80; t++) { const x = w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16]; w[t] = (x << 1) | (x >>> 31); }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let t = 0; t < 80; t++) {
      const f = t < 20 ? (b & c) | (~b & d) : t < 40 ? b ^ c ^ d : t < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = t < 20 ? 0x5a827999 : t < 40 ? 0x6ed9eba1 : t < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const tmp = (((a << 5) | (a >>> 27)) + f + e + k + w[t]) >>> 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = tmp;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20), dv = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((h, i) => dv.setUint32(i * 4, h));
  return out;
}
const base64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
export const acceptKey = (key) => base64(sha1(enc.encode(key + WS_GUID)));

// A WebSocket frame of the server's (unmasked).
function frame(opcode, payload) {
  const n = payload.length, head = n < 126 ? 2 : n < 65536 ? 4 : 10, out = new Uint8Array(head + n);
  out[0] = 0x80 | opcode;
  if (n < 126) out[1] = n;
  else if (n < 65536) { out[1] = 126; out[2] = n >> 8; out[3] = n & 255; }
  else { out[1] = 127; const dv = new DataView(out.buffer); dv.setUint32(2, Math.floor(n / 2 ** 32)); dv.setUint32(6, n >>> 0); }
  out.set(payload, head);
  return out;
}

// The Host header: an IP address or localhost (node's protection against DNS rebinding).
const hostAllowed = (h) => {
  if (h === undefined) return true;
  const host = h.startsWith("[") ? h.slice(1, h.indexOf("]")) : h.replace(/:\d+$/, "");
  return host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^[0-9a-f:]+$/i.test(host);
};

export function inspectorServer({ uuid, address, target, version, mailbox, poke }) {
  const writer = mailboxWriter(mailbox);
  const sessions = new Map(); // id -> send(text)
  const connections = new Set(); // their end()s
  const queue = [];
  let nextSession = 1;
  const toDebuggee = (m) => {
    const text = JSON.stringify(m);
    if (queue.length || !writer.write(text)) queue.push(text);
    poke();
  };
  const flush = () => { while (queue.length && writer.write(queue[0])) queue.shift(); if (queue.length) poke(); };
  const targets = () => {
    const a = address();
    return [{
      description: "node.js instance",
      devtoolsFrontendUrl: "devtools://devtools/bundled/js_app.html?experiments=true&v8only=true&ws=" + a + "/" + uuid,
      devtoolsFrontendUrlCompat: "devtools://devtools/bundled/inspector.html?experiments=true&v8only=true&ws=" + a + "/" + uuid,
      faviconUrl: "https://nodejs.org/static/images/favicons/favicon.ico",
      id: uuid, title: target.title, type: "node", url: target.url,
      webSocketDebuggerUrl: "ws://" + a + "/" + uuid,
    }];
  };
  const http = (status, body, type = "application/json; charset=UTF-8") => {
    const b = enc.encode(body);
    return enc.encode("HTTP/1.0 " + status + "\r\nContent-Type: " + type + "\r\nCache-Control: no-cache\r\nContent-Length: " + b.length + "\r\n\r\n" + body);
  };

  return {
    connection(write, close) {
      let buf = new Uint8Array(0), ws = null, closed = false;
      const end = () => { if (closed) return; closed = true; connections.delete(end); if (ws) { sessions.delete(ws.id); toDebuggee({ t: "disconnect", s: ws.id }); } close(); };
      connections.add(end);
      const request = (head) => {
        const lines = head.split("\r\n"), [method, path] = lines[0].split(" ");
        const headers = {};
        for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
        if (!hostAllowed(headers.host)) { write(http("400 Bad Request", "Host header is not an IP address or localhost.", "text/plain")); return end(); }
        if ((headers.upgrade ?? "").toLowerCase() === "websocket") {
          const origin = headers.origin;
          if (path !== "/" + uuid || method !== "GET" || !headers["sec-websocket-key"] || (origin && !origin.startsWith("devtools://"))) {
            write(http("400 Bad Request", "WebSockets request was expected", "text/plain"));
            return end();
          }
          write(enc.encode("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acceptKey(headers["sec-websocket-key"]) + "\r\n\r\n"));
          const id = nextSession++;
          ws = { id, parts: [], opcode: 0 };
          sessions.set(id, (text) => { if (!closed) write(text === null ? frame(8, new Uint8Array([0x03, 0xe8])) : frame(1, enc.encode(text))); });
          toDebuggee({ t: "connect", s: id });
          return;
        }
        let body = null;
        if (method === "GET" && (path === "/json" || path === "/json/list")) body = JSON.stringify(targets(), null, 2);
        else if (method === "GET" && path === "/json/version") body = JSON.stringify({ Browser: "node.js/" + version, "Protocol-Version": "1.1" }, null, 2);
        else if (method === "PUT" && path.startsWith("/json/new")) body = JSON.stringify(targets()[0], null, 2);
        else if (method === "GET" && path.startsWith("/json/activate/")) { write(http(path.slice(15) === uuid ? "200 OK" : "404 Not Found", path.slice(15) === uuid ? "Target activated" : "Unknown target", "text/plain")); return end(); }
        if (body === null) { write(http("404 Not Found", "", "text/plain")); return end(); }
        write(http("200 OK", body));
        end();
      };
      const frames = () => {
        while (buf.length >= 2) {
          const fin = buf[0] & 0x80, opcode = buf[0] & 15, masked = buf[1] & 0x80;
          let n = buf[1] & 127, at = 2;
          if (n === 126) { if (buf.length < 4) return; n = (buf[2] << 8) | buf[3]; at = 4; }
          else if (n === 127) { if (buf.length < 10) return; const dv = new DataView(buf.buffer, buf.byteOffset); n = dv.getUint32(2) * 2 ** 32 + dv.getUint32(6); at = 10; }
          const mask = masked ? buf.subarray(at, at + 4) : null;
          if (masked) at += 4;
          if (buf.length < at + n) return;
          const payload = buf.slice(at, at + n);
          if (mask) for (let i = 0; i < n; i++) payload[i] ^= mask[i & 3];
          buf = buf.subarray(at + n);
          if (opcode === 8) { write(frame(8, payload.subarray(0, 2))); return end(); }
          if (opcode === 9) { write(frame(10, payload)); continue; }
          if (opcode === 10) continue;
          if (opcode !== 0) ws.opcode = opcode;
          ws.parts.push(payload);
          if (!fin) continue;
          const total = ws.parts.reduce((s, p) => s + p.length, 0), all = new Uint8Array(total);
          let o = 0;
          for (const p of ws.parts) { all.set(p, o); o += p.length; }
          ws.parts = [];
          const text = dec.decode(all);
          toDebuggee({ t: "msg", s: ws.id, m: text });
          // Debugger.pause also raises the pause word, once the message is in the mailbox: a busy program takes it at
          // its next loop iteration.
          if (text.includes('"Debugger.pause"')) { try { if (JSON.parse(text).method === "Debugger.pause") writer.pause(); } catch {} }
        }
      };
      return {
        data(bytes) {
          if (closed) return;
          const b = new Uint8Array(buf.length + bytes.length);
          b.set(buf); b.set(bytes, buf.length);
          buf = b;
          if (ws) return frames();
          const s = dec.decode(buf), i = s.indexOf("\r\n\r\n");
          if (i < 0) { if (buf.length > 65536) end(); return; }
          const head = s.slice(0, i);
          buf = buf.subarray(enc.encode(s.slice(0, i + 4)).length);
          request(head);
          if (ws && buf.length) frames();
        },
        end,
      };
    },
    fromDebuggee(m) {
      if (m.t === "drained") return flush();
      // The process ends: its sessions' connections close (a WebSocket close frame, then FIN), as its sockets would.
      if (m.t === "bye") { for (const [, send] of sessions) send(null); for (const end of [...connections]) end(); writer.closed(); return; }
      if (m.t === "msg") sessions.get(m.s)?.(m.m);
    },
    get sessions() { return sessions.size; },
  };
}
