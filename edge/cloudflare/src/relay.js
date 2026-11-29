// Relay session Durable Object: one WebSocket (webpod-relay.v1) carrying TCP streams opened with
// cloudflare:sockets connect(). UDP is not available on Cloudflare (OPEN udp -> RST 10).

import { connect } from "cloudflare:sockets";
import { verifyJwt } from "./auth.js";
import { Code, DEFAULT_WINDOW, MAX_DATA, SUBPROTOCOL, T, VERSION, decode, encode } from "./frames.js";
import { allowed, isIp, isNonPublic, parseV4, parseV6, resolvePublic } from "./policy.js";

const HELLO_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;

function settings(env) {
  return {
    allowPrivate: env.ALLOW_PRIVATE === "1",
    maxStreams: Number(env.MAX_STREAMS ?? 256),
    maxLifetime: Number(env.MAX_TOKEN_LIFETIME ?? 3600),
    deniedPorts: (env.DENIED_PORTS ?? "25").split(",").map(Number).filter(Boolean),
    window: DEFAULT_WINDOW,
  };
}

export class RelaySession {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.cfg = settings(env);
    /** @type {Map<number, any>} */
    this.streams = new Map();
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade", { status: 426 });
    }
    const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((s) => s.trim());
    const [client, server] = Object.values(new WebSocketPair());
    // Hibernation API: an idle session (no open streams) can be evicted; its auth state lives
    // in the socket attachment.
    this.ctx.acceptWebSocket(server);
    let placement = null;
    try {
      placement = JSON.parse(request.headers.get("X-Webpod-Placement") ?? "null");
    } catch {
      // not from our Worker
    }
    server.serializeAttachment({ session: crypto.randomUUID().slice(0, 16), claims: null, opened: Date.now(), placement });
    await this.ctx.storage.setAlarm(Date.now() + HELLO_TIMEOUT_MS);
    const headers = offered.includes(SUBPROTOCOL) ? { "Sec-WebSocket-Protocol": SUBPROTOCOL } : {};
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  async alarm() {
    // Close sessions that never authenticated.
    for (const ws of this.ctx.getWebSockets()) {
      if (!ws.deserializeAttachment()?.claims) this.goaway(ws, Code.AuthFailed, "expected HELLO with a token");
    }
  }

  send(ws, frame) {
    try {
      ws.send(encode(frame));
    } catch {
      // socket gone
    }
  }

  goaway(ws, code, reason) {
    this.send(ws, { type: T.GOAWAY, code, reason });
    try {
      ws.close(1000, "goaway");
    } catch {
      // already closed
    }
    this.closeAll();
  }

  async webSocketMessage(ws, message) {
    if (typeof message === "string") return this.goaway(ws, Code.Protocol, "text messages are not allowed");
    let f;
    try {
      f = decode(message);
    } catch (e) {
      return this.goaway(ws, Code.Protocol, String(e.message));
    }
    const att = ws.deserializeAttachment();
    if (!att.claims) {
      if (f.type !== T.HELLO) return this.goaway(ws, Code.AuthFailed, "expected HELLO with a token");
      try {
        att.claims = await verifyJwt(f.token, this.env, "RELAY", "webpod-relay", this.cfg.maxLifetime);
      } catch (e) {
        return this.goaway(ws, Code.AuthFailed, String(e.message));
      }
      ws.serializeAttachment(att);
      const maxStreams = Math.min(this.cfg.maxStreams, att.claims.streams ?? Infinity);
      this.send(ws, { type: T.WELCOME, version: VERSION, window: this.cfg.window, maxStreams, features: 0 });
      this.audit(att, { proto: "session", result: "welcome", ...(att.placement ?? {}) });
      return;
    }
    const claims = att.claims;
    switch (f.type) {
      case T.OPEN:
        return this.open(ws, att, f);
      case T.DATA: {
        const s = this.streams.get(f.stream);
        if (!s) return;
        s.unacked += f.data.length;
        if (s.unacked > this.cfg.window) {
          this.send(ws, { type: T.RST, stream: f.stream, code: Code.Protocol, reason: "window exceeded" });
          return this.finish(ws, att, f.stream, Code.Protocol);
        }
        s.writes = s.writes.then(async () => {
          const w = await s.writer;
          await w.write(f.data.slice());
          s.up += f.data.length;
          s.unacked -= f.data.length;
          this.send(ws, { type: T.WINDOW, stream: f.stream, increment: f.data.length });
        }).catch(() => {});
        return;
      }
      case T.FIN: {
        const s = this.streams.get(f.stream);
        if (s) s.writes = s.writes.then(async () => (await s.writer).close()).catch(() => {});
        return;
      }
      case T.RST:
        return this.finish(ws, att, f.stream, Code.PeerReset);
      case T.WINDOW: {
        const s = this.streams.get(f.stream);
        if (s) {
          s.credit += f.increment;
          s.wake?.();
        }
        return;
      }
      case T.PING:
        return this.send(ws, { type: T.PONG, nonce: f.nonce });
      case T.PONG:
        return;
      default:
        void claims;
        return this.goaway(ws, Code.Protocol, "unexpected frame");
    }
  }

  async open(ws, att, f) {
    const id = f.stream;
    if (id % 2 === 0 || this.streams.has(id)) return this.goaway(ws, Code.Protocol, "bad stream id in OPEN");
    const rst = (code, reason) => {
      this.send(ws, { type: T.RST, stream: id, code, reason });
      this.audit(att, { stream: id, host: f.host, port: f.port, result: reason });
    };
    const maxStreams = Math.min(this.cfg.maxStreams, att.claims.streams ?? Infinity);
    if (this.streams.size >= maxStreams) return rst(Code.TooManyStreams, "too many streams");
    if (f.proto === 2) return rst(Code.Unsupported, "UDP is not available on the Cloudflare relay");
    if (this.cfg.deniedPorts.includes(f.port)) return rst(Code.Denied, `port ${f.port} is blocked`);

    let open;
    const opened = new Promise((r) => (open = r));
    const s = {
      credit: this.cfg.window, unacked: 0, up: 0, down: 0, started: Date.now(), host: f.host, port: f.port,
      wake: null, socket: null, writes: Promise.resolve(), writer: opened.then((w) => w),
    };
    this.streams.set(id, s);
    let addrs;
    try {
      addrs = await resolvePublic(f.host, { allowPrivate: this.cfg.allowPrivate });
    } catch {
      this.streams.delete(id);
      return rst(Code.DnsFailed, `${f.host}: DNS resolution failed`);
    }
    if (addrs.length === 0) {
      this.streams.delete(id);
      const literal = isIp(f.host.replace(/^\[|\]$/g, ""));
      return literal || this.cfg.allowPrivate
        ? rst(Code.Denied, `${f.host} is a private or reserved address`)
        : rst(Code.Denied, `${f.host} has no public address`);
    }
    const ip = addrs.find((a) => allowed(att.claims.allow, f.host, a, f.port));
    if (!ip) {
      this.streams.delete(id);
      return rst(Code.Denied, `${f.host}:${f.port} is not allowed by the token`);
    }
    if (!this.cfg.allowPrivate && isNonPublic(ip)) {
      this.streams.delete(id);
      return rst(Code.Denied, `${f.host} is a private or reserved address`);
    }
    let socket;
    try {
      socket = connect({ hostname: ip.includes(":") ? `[${ip}]` : ip, port: f.port });
      await Promise.race([socket.opened, new Promise((_, rej) => setTimeout(() => rej(new Error("connect timeout")), CONNECT_TIMEOUT_MS))]);
    } catch (e) {
      this.streams.delete(id);
      const m = String(e?.message ?? e);
      return rst(/timeout/i.test(m) ? Code.Timeout : /refused/i.test(m) ? Code.Refused : Code.Unreachable, `${ip}: ${m}`);
    }
    if (!this.streams.has(id)) {
      socket.close();
      return;
    }
    s.socket = socket;
    open(socket.writable.getWriter());
    const addr = parseV4(ip) ?? parseV6(ip);
    this.send(ws, { type: T.OPENED, stream: id, addr: Uint8Array.from(addr) });
    this.pump(ws, att, id, s).catch(() => {});
  }

  async pump(ws, att, id, s) {
    const reader = s.socket.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let off = 0;
        while (off < value.length) {
          while (s.credit <= 0) await new Promise((r) => (s.wake = r));
          if (!this.streams.has(id)) return;
          const n = Math.min(s.credit, value.length - off, MAX_DATA);
          this.send(ws, { type: T.DATA, stream: id, data: value.subarray(off, off + n) });
          s.credit -= n;
          s.down += n;
          off += n;
        }
      }
      this.send(ws, { type: T.FIN, stream: id });
      await s.writes;
      this.finish(ws, att, id, null);
    } catch (e) {
      if (this.streams.has(id)) {
        this.send(ws, { type: T.RST, stream: id, code: Code.PeerReset, reason: String(e?.message ?? e) });
        this.finish(ws, att, id, Code.PeerReset);
      }
    }
  }

  finish(ws, att, id, code) {
    const s = this.streams.get(id);
    if (!s) return;
    this.streams.delete(id);
    try {
      s.socket?.close();
    } catch {
      // already closed
    }
    s.wake?.();
    this.audit(att, { stream: id, host: s.host, port: s.port, up: s.up, down: s.down, ms: Date.now() - s.started, result: code ? `code ${code}` : "ok" });
  }

  audit(att, fields) {
    console.log(JSON.stringify({ ts: Math.floor(Date.now() / 1000), tenant: att?.claims?.sub ?? "-", session: att?.session, proto: "tcp", ...fields }));
  }

  closeAll() {
    for (const [, s] of this.streams) {
      try {
        s.socket?.close();
      } catch {
        // ignore
      }
      s.wake?.();
    }
    this.streams.clear();
  }

  webSocketClose() {
    this.closeAll();
  }

  webSocketError() {
    this.closeAll();
  }
}
