// Sockets for Node's lib: stream_wrap, tcp_wrap, tls_wrap, cares_wrap, and crypto's SecureContext.
// Everything sits on ctx.host.net, a "virtual stream" service (the net Worker in the browser, node's
// net/tls in the vm spike):
//   lookup(hostname, family, cb)      cb([address, ...])  (the net Worker's fake-IP table)
//   connect(address, port, events)    -> stream            events: onconnect(status), ondata(bytes),
//                                                                  onend(), onerror(errno)
//   stream.write(bytes) / end() / close() / pause() / resume()
//   stream.startTLS({ servername, alpn }, cb(err, { alpn }))
// TLS is not done here (design §7.1): after startTLS the stream carries plaintext and whoever serves
// the stream (the net Worker: intercepted HTTPS -> fetch) speaks TLS or HTTPS on our behalf, and the
// browser verifies the certificate. So TLSWrap only marks the switch and reports a synthetic peer.
// A server's TLSWrap (https, tls, http2's secure server: M3) takes its connections as they come, plaintext:
// the page's (previews, pod.fetch: the page's channel is what protects them) and a host client's of the pod's
// localhost (whose startTLS the net Worker lets through to a TLS server only); the handshake is done with the
// first bytes. Such a client checks the chain the server was given (its SecureContext's certificates, which the net
// Worker passes on) as OpenSSL and node's lib would, against its ca (else NODE_EXTRA_CA_CERTS): x509 in impl-crypto.js.
import { impls } from "./impls.js";

let asyncIds = 1000;
const UV_EOF = -4095, UV_EPIPE = -32, UV_ENOTSUP = -95, UV_EINVAL = -22, UV_EAI_NONAME = -3008, UV_ECANCELED = -125;

/** Keeps the loop alive while a handle is ref'ed and active (reading or with requests in flight), as libuv. */
class Liveness {
  constructor(loop) { this.loop = loop; this.ref = true; this.reading = false; this.pending = 0; this.closed = false; this.counted = false; }
  update() {
    const want = this.ref && !this.closed && (this.reading || this.pending > 0);
    if (want === this.counted) return;
    this.counted = want;
    if (want) this.loop.ref(); else this.loop.unref();
  }
}

Object.assign(impls, {
  stream_wrap: (ctx, b) => {
    ctx.streamBaseState = b.streamBaseState;
    class WriteWrap { getAsyncId() { return (this._id ??= asyncIds++); } }
    class ShutdownWrap { getAsyncId() { return (this._id ??= asyncIds++); } }
    class LibuvStreamWrap {}
    return { streamBaseState: b.streamBaseState, WriteWrap, ShutdownWrap, LibuvStreamWrap };
  },

  tcp_wrap: (ctx, b) => {
    const net = () => ctx.host.net ?? (() => { throw ctx.unsupported?.("sockets") ?? new Error("no network in host mode"); })();
    const state = () => ctx.streamBaseState ?? ctx.internalBinding("stream_wrap").streamBaseState;
    // Like a libuv request or a closing handle, a deferred completion keeps the loop alive until it ran.
    const later = (f) => { ctx.loop.ref(); ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(f); }); };
    ctx.loop.later = later;
    const Buffer = () => ctx.requireBuiltin("buffer").Buffer;

    /** The part of a StreamBase both TCP and TLSWrap share: reads into onread, writes into a sink. */
    class StreamBase {
      constructor() { this.bytesRead = 0; this.bytesWritten = 0; this.fd = -1; this.writeQueueSize = 0; this.reading = false; this.queue = []; this.ended = false; }
      get isStreamBase() { return true; }
      getAsyncId() { return (this._asyncId ??= asyncIds++); }
      getProviderType() { return 0; }
      // Data or EOF/error arriving from the stream: straight to onread while reading, else queued.
      deliver(item) { if (this.reading && this.queue.length === 0) this.emitRead(item); else this.queue.push(item); }
      emitRead(item) {
        const s = state();
        // onread in the frame the handle was made in (impl-acf.js), when it is a handle of tcp_wrap's.
        const onread = ctx.acf ? ctx.acf.callback(this, "onread") : this.onread;
        if (typeof item === "number") { s[0] = item; onread?.call(this, undefined); return; }
        // On WebKit a copy in a buffer this Worker allocates, not the one transferred from the net Worker: JavaScriptCore
        // schedules its collections by what the Worker allocates, not by what it gets by transfer, and without the copy an
        // npm install's npm Worker grew by up to 3 GB on WebKit. Keep it. V8 and
        // SpiderMonkey count a transferred buffer as this Worker's: the buffer itself when the bytes are all of it (
        // a cold npm install's 600 MB of responses, each copied once more).
        let ab;
        if (!ctx.host.webkit && item.byteOffset === 0 && item.byteLength === item.buffer.byteLength && !(item.buffer instanceof SharedArrayBuffer)) ab = item.buffer;
        else { ab = new ArrayBuffer(item.length); new Uint8Array(ab).set(item); }
        this.bytesRead += item.length;
        s[0] = item.length; s[1] = 0;
        onread?.call(this, ab);
      }
      flush() { while (this.reading && this.queue.length) this.emitRead(this.queue.shift()); }
      // node 24's StreamBase writes: without a req (stream_base_commons' writes), the WriteWrap of a write that completes
      // later is made here and returned, a write done at once returns 0 (or its error); with one (child_process' IPC
      // writes), 0 and req completes. kLastWriteErr: the error.
      writeBytes(req, bytes) {
        const s = state(), lazy = req == null;
        s[2] = bytes.length; s[3] = 0; s[4] = 0;
        if (this.sinkClosed()) { s[4] = UV_EPIPE; return UV_EPIPE; }
        this.bytesWritten += bytes.length;
        if (lazy) { req = new (ctx.internalBinding("stream_wrap").WriteWrap)(); req.writeStatus = null; }
        // A sink that cannot take the bytes yet (a unix socket's full window) completes req later.
        if (this.sink(Uint8Array.from(bytes), req)) { s[3] = 1; return lazy ? req : 0; }
        return 0;
      }
      writeBuffer(req, buf) { return this.writeBytes(req, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)); }
      writeUtf8String(req, s) { return this.writeBuffer(req, Buffer().from(s, "utf8")); }
      writeAsciiString(req, s) { return this.writeBuffer(req, Buffer().from(s, "latin1")); }
      writeLatin1String(req, s) { return this.writeBuffer(req, Buffer().from(s, "latin1")); }
      writeUcs2String(req, s) { return this.writeBuffer(req, Buffer().from(s, "ucs2")); }
      writev(req, chunks, allBuffers) {
        const parts = [];
        if (allBuffers) for (const c of chunks) parts.push(c);
        else for (let i = 0; i < chunks.length; i += 2) parts.push(typeof chunks[i] === "string" ? Buffer().from(chunks[i], chunks[i + 1]) : chunks[i]);
        const all = Buffer().concat(parts);
        return this.writeBuffer(req, all);
      }
      useUserBuffer() { throw ctx.unsupported?.("onread with a user buffer") ?? new Error("useUserBuffer is not supported in host mode"); }
    }

    class TCP extends StreamBase {
      constructor(type) {
        super();
        this.type = type; this.live = new Liveness(ctx.loop); this.stream = null; this.peer = null; this.tls = null;
      }
      ref() { this.live.ref = true; this.live.update(); }
      unref() { this.live.ref = false; this.live.update(); }
      hasRef() { return this.live.ref; }
      sinkClosed() { return !this.stream || this.live.closed; }
      sink(bytes) { this.stream.write(bytes); }
      // Where reads go: this handle, or the TLSWrap that took it over.
      target() { return this.tls ?? this; }
      connect(req, address, port) { return this.connectTo(req, address, port, "IPv4"); }
      connect6(req, address, port) { return this.connectTo(req, address, port, "IPv6"); }
      connectTo(req, address, port, family) {
        this.peer = { address, port, family };
        this.live.pending++; this.live.update();
        let done = false;
        const complete = (status) => { if (done) return; done = true; this.live.pending--; this.live.update(); ctx.loop.callback(() => req.oncomplete(status, this, req, true, true)); };
        this.stream = net().connect(address, port, {
          onconnect: (status) => complete(status),
          ondata: (bytes) => ctx.loop.callback(() => { const t = this.target(); t.deliver(bytes); }),
          onend: () => ctx.loop.callback(() => this.target().deliver(UV_EOF)),
          onerror: (errno) => { if (!done) complete(errno); else ctx.loop.callback(() => this.target().deliver(errno)); },
        });
        return 0;
      }
      readStart() { this.reading = true; this.live.reading = true; this.live.update(); this.stream?.resume(); if (this.queue.length) later(() => this.flush()); return 0; }
      readStop() { this.reading = false; this.live.reading = false; this.live.update(); this.stream?.pause(); return 0; }
      shutdown(req) {
        this.live.pending++; this.live.update();
        this.stream?.end();
        later(() => { this.live.pending--; this.live.update(); req.oncomplete(0); });
        return 0;
      }
      close(cb) {
        if (this.live.closed) return;
        this.live.closed = true; this.live.update();
        this.stream?.close();
        this.server?.close();
        later(() => { if (typeof cb === "function") cb(); });
      }
      reset(cb) { this.close(cb); return 0; }
      getsockname(out) {
        if (this.bound) { Object.assign(out, { address: this.bound.address, family: this.bound.family, port: this.bound.port }); return 0; }
        // A client's end: loopback for the pod's localhost, else the guest's address (its NIC's, as os.networkInterfaces()).
        const v6 = this.peer?.family === "IPv6", lo = /^127\./.test(this.peer?.address ?? "");
        out.address = v6 ? "::1" : lo ? "127.0.0.1" : ctx.host.os?.ifaces?.[0]?.address ?? "10.0.2.15"; out.family = this.peer?.family ?? "IPv4"; out.port = (this._lport ??= 40000 + (asyncIds % 20000)); return 0;
      }
      getpeername(out) { if (!this.peer) return UV_EINVAL; Object.assign(out, this.peer); return 0; }
      setNoDelay() { return 0; }
      setKeepAlive() { return 0; }
      setBlocking() { return 0; }
      setSimultaneousAccepts() {}
      open() { return UV_EINVAL; }
      // To another process over IPC (pipe_wrap's writeHandle): a connection, taken off this process's at once (nothing
      // more of it reaches this handle), with what had arrived and was not read; pass(cb), cb(state) once the net Worker
      // gave the last of it here. null when it cannot go (passWhy).
      passOut() {
        if (this.passWhy()) return null;
        const pre = this.queue.splice(0), stream = this.stream;
        this.passed = true;
        return (cb) => stream.pass(({ token, items }) => cb({ kind: "tcp", token, items, pre, peer: this.peer, bound: this.bound ?? null }));
      }
      passWhy() {
        if (ctx.keptOpen(this)) return "a handle kept open after it was sent (send's keepOpen)";
        if (this.server) return "a TCP server (net.Server)";
        if (this.tls) return "a TLS socket";
        if (!this.stream?.pass || this.live.closed || this.passed) return "a TCP socket that is not connected";
        return null;
      }
      // Servers (design §7.2): host.net.listen registers the port where the page's connections (preview, HMR,
      // pod.fetch) arrive; each one becomes a TCP handle handed to onconnection.
      bind(address, port) { this.bound = { address, port, family: "IPv4" }; return 0; }
      bind6(address, port) { this.bound = { address, port, family: "IPv6" }; return 0; }
      listen(backlog) {
        if (!this.bound) this.bound = { address: "0.0.0.0", port: 0, family: "IPv4" };
        // The net.Server it is for (node sets it before listening): a tls.Server takes plaintext as TLS (TLSWrap).
        const server = this[ctx.requireBuiltin("internal/async_hooks").symbols.owner_symbol];
        const tls = typeof server?.setSecureContext === "function" && server instanceof ctx.requireBuiltin("tls").Server ? { certs: server._sharedCreds?.context?.certs ?? null } : null;
        const r = net().listen?.(this.bound.address, this.bound.port, (peer, attach) => {
          const c = new TCP(0);
          // As the kernel has a connection from the pod's localhost (the page's, the guest's, a host process's): its local
          // end the address it came to (an unspecified one's loopback, IPv4-mapped on a dual-stack ::), its peer that
          // family's loopback on a port of its own.
          const { address, family } = this.bound, v6 = family === "IPv6";
          c.peer = { address: v6 ? (address === "::1" ? "::1" : "::ffff:" + peer.address) : peer.address, port: peer.port, family };
          c.bound = { address: address === "0.0.0.0" ? "127.0.0.1" : address === "::" ? "::ffff:127.0.0.1" : address, port: this.bound.port, family };
          c.stream = attach({
            ondata: (bytes) => ctx.loop.callback(() => c.target().deliver(bytes)),
            onend: () => ctx.loop.callback(() => c.target().deliver(UV_EOF)),
            onerror: (errno) => ctx.loop.callback(() => c.target().deliver(errno)),
          });
          ctx.loop.callback(() => this.onconnection?.(0, c));
        }, { tls });
        if (!r) return UV_ENOTSUP;
        if (r.error) return r.error;
        this.server = r;
        this.bound.port = r.port;
        this.live.reading = true; this.live.update();
        return 0;
      }
    }
    class TCPConnectWrap { getAsyncId() { return (this._id ??= asyncIds++); } }
    ctx.TCPStreamBase = StreamBase;
    // A handle given to send() that its socket still has: send's keepOpen (without it node takes it off the socket first).
    ctx.keptOpen = (handle) => handle[ctx.requireBuiltin("internal/async_hooks").symbols.owner_symbol]?._handle === handle;
    // A connection another process passed to this one (passOut there): a handle of this process's on it.
    (ctx.handleAdopters ??= {}).tcp = (passed) => {
      const c = new TCP(0);
      c.peer = passed.peer;
      if (passed.bound) c.bound = passed.bound;
      c.queue.push(...passed.pre);
      c.stream = net().adopt(passed.token, passed.items, passed.peer, {
        ondata: (bytes) => ctx.loop.callback(() => c.target().deliver(bytes)),
        onend: () => ctx.loop.callback(() => c.target().deliver(UV_EOF)),
        onerror: (errno) => ctx.loop.callback(() => c.target().deliver(errno)),
      });
      return c;
    };
    return { TCP, TCPConnectWrap, constants: b.constants };
  },

  tls_wrap: (ctx, b) => {
    const StreamBase = ctx.TCPStreamBase ?? (ctx.internalBinding("tcp_wrap"), ctx.TCPStreamBase);
    const Buffer = () => ctx.requireBuiltin("buffer").Buffer;
    const parsed = (ders) => (ders ?? []).flatMap((d) => { try { return [ctx.x509.parse(d)]; } catch { return []; } });
    // What a client's SecureContext trusts: its ca, else the root store, which here is NODE_EXTRA_CA_CERTS's only.
    let extraCAs = null;
    const trustedBy = (sc) => {
      if (sc?.ca) return (sc.caParsed ??= parsed(sc.ca));
      if (!sc?.roots) return [];
      if (!extraCAs) {
        extraCAs = [];
        const file = ctx.process?.env?.NODE_EXTRA_CA_CERTS;
        if (file) try { extraCAs = parsed(ctx.x509.pemAll(ctx.requireBuiltin("fs").readFileSync(file))); } catch {}
      }
      return extraCAs;
    };
    class TLSWrap extends StreamBase {
      constructor(parent, isServer, context) {
        super();
        this.parent = parent; this.isServer = isServer; this.context = context; this.servername = undefined; this.alpnList = []; this.secure = isServer; this.pendingWrites = []; this.alpn = false;
        this.handshaken = !isServer;
        parent.tls = this;
        // Anything the parent had queued before the takeover is the TLS stream's now.
        this.queue.push(...parent.queue.splice(0));
      }
      readStart() { this.reading = true; this.parent.readStart(); if (this.queue.length) ctx.loop.later(() => this.flush()); return 0; }
      readStop() { this.reading = false; return this.parent.readStop(); }
      sinkClosed() { return this.parent.sinkClosed(); }
      sink(bytes) { if (this.secure) this.parent.sink(bytes); else this.pendingWrites.push(bytes); }
      shutdown(req) { return this.parent.shutdown(req); }
      // A server's first bytes: the handshake done (node's lib emits 'secure', then 'secureConnection'), then them.
      // A TLS record instead is a client that does TLS itself (the guest's), which this server cannot answer: a
      // failed handshake (tlsClientError), as a client of another protocol would get.
      deliver(item) {
        if (!this.handshaken && typeof item !== "number") {
          this.handshaken = true;
          if (item[0] === 0x16 && item[1] === 0x03) {
            const why = "a TLS client (the guest's?) connected to a host mode TLS server, which takes plaintext only (WEBPOD_NODE=guest runs the server on regular node)";
            ctx.host.write?.(2, "webpod: " + why + "\n");
            const e = new Error("webpod: " + why);
            e.code = "ERR_WEBPOD_HOST_UNSUPPORTED";
            this.onerror?.(e);
            return;
          }
          // No client has a certificate: a server that requires one fails the handshake (tlsClientError), as OpenSSL.
          if (this.requestCert && this.rejectUnauthorized) {
            this.onerror?.(Object.assign(new Error("peer did not return a certificate"), { code: "ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE" }));
            return;
          }
          // ALPN: the page and host clients speak HTTP/1.1.
          if (this.alpnCb) this.alpn = this.ALPNCallback?.(ctx.requireBuiltin("buffer").Buffer.from("\x08http/1.1", "latin1")) === 0 ? "http/1.1" : false;
          else this.alpn = this.alpnList.includes("http/1.1") ? "http/1.1" : false;
          this.onhandshakestart?.(Date.now());
          this.onhandshakedone?.();
        }
        super.deliver(item);
      }
      start() {
        if (this.isServer) return;
        if (this.parent.jsStream) {
          const e = ctx.unsupported?.("TLS over a JavaScript stream (tls.connect's socket option of a stream that is no socket)") ?? new Error("TLS over a JavaScript stream is not supported in host mode");
          ctx.loop.later(() => this.onerror?.(e));
          return;
        }
        const stream = this.parent.stream;
        if (!stream) return;
        this.parent.live.pending++; this.parent.live.update();
        stream.startTLS({ servername: this.servername, alpn: this.alpnList }, (err, info) => ctx.loop.callback(() => {
          this.parent.live.pending--; this.parent.live.update();
          if (err) {
            const e = new Error(err.message ?? String(err));
            e.code = err.code ?? "ECONNRESET";
            this.onerror?.(e);
            return;
          }
          this.secure = true;
          this.alpn = info?.alpn || false;
          // A host process's server on the pod's localhost: the chain it was given, which this client checks.
          if (info?.local) this.local = { chain: parsed(info.certs) };
          for (const w of this.pendingWrites.splice(0)) this.parent.sink(w);
          this.onhandshakedone?.();
        }));
      }
      setServername(name) { this.servername = name; }
      getServername() { return this.servername ?? false; }
      setALPNProtocols(buf) {
        // Wire format: length-prefixed names.
        const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const list = [];
        for (let i = 0; i < u8.length; ) { const n = u8[i]; list.push(new TextDecoder().decode(u8.subarray(i + 1, i + 1 + n))); i += 1 + n; }
        this.alpnList = list;
      }
      getALPNNegotiatedProtocol() { return this.alpn; }
      setVerifyMode(requestCert, rejectUnauthorized) { this.requestCert = !!requestCert; this.rejectUnauthorized = !!rejectUnauthorized; }
      // Elsewhere the browser (or the serving side of the stream) verified the chain: nothing to report. A server of
      // the pod's localhost: its chain against what this client trusts, as OpenSSL would (then node's lib checks the
      // name). A server's clients never have a certificate: node's error for that when it asks for one.
      verifyError() {
        if (this.isServer) return this.requestCert ? Object.assign(new Error("unable to get issuer certificate"), { code: "UNABLE_TO_GET_ISSUER_CERT" }) : null;
        return this.local ? ctx.x509.verify(this.local.chain, trustedBy(this.context), Date.now()) : null;
      }
      getPeerCertificate(detailed) {
        if (this.isServer) return null;
        if (this.local) {
          const chain = this.local.chain;
          if (!chain.length) return null;
          const pool = [...chain, ...trustedBy(this.context)], infos = new Map();
          const info = (c) => { if (!infos.has(c)) infos.set(c, ctx.x509.info(c, Buffer())); return infos.get(c); };
          if (detailed) for (let c = chain[0]; c; ) { const i = ctx.x509.issuer(c, pool); if (!i) break; info(c).issuerCertificate = info(i); c = i === c || infos.has(i) && info(i).issuerCertificate ? null : i; }
          return info(chain[0]);
        }
        const cn = this.servername ?? "localhost";
        return { subject: { CN: cn }, issuer: { CN: "verified by the host browser" }, subjectaltname: "DNS:" + cn, valid_from: "", valid_to: "", fingerprint: "", fingerprint256: "", serialNumber: "", raw: undefined };
      }
      getPeerX509Certificate() { return undefined; }
      getCertificate() { const c = parsed(this.context?.certs)[0]; return c ? ctx.x509.info(c, Buffer()) : null; }
      getX509Certificate() { return undefined; }
      getCipher() { return { name: "TLS_AES_128_GCM_SHA256", standardName: "TLS_AES_128_GCM_SHA256", version: "TLSv1.3" }; }
      getProtocol() { return "TLSv1.3"; }
      getEphemeralKeyInfo() { return {}; }
      getSharedSigalgs() { return []; }
      getSession() { return undefined; }
      getTLSTicket() { return undefined; }
      getFinished() { return undefined; }
      getPeerFinished() { return undefined; }
      isSessionReused() { return false; }
      setSession() {}
      loadSession() {}
      newSessionDone() {}
      destroySSL() {}
      endParser() {}
      receive() {}
      requestOCSP() {}
      setOCSPResponse() {}
      setKeyCert() {}
      certCbDone() {}
      setMaxSendFragment() { return 1; }
      enableCertCb() {} enableALPNCb() { this.alpnCb = true; } enableKeylogCallback() {} enableSessionCallbacks() {} enableTrace() {} enablePskCallback() {} setPskIdentityHint() {}
      writesIssuedByPrevListenerDone() {}
      renegotiate() { throw ctx.unsupported?.("TLS renegotiation") ?? new Error("TLS renegotiation is not supported in host mode"); }
      exportKeyingMaterial() { throw ctx.unsupported?.("tls exportKeyingMaterial") ?? new Error("exportKeyingMaterial is not supported in host mode"); }
    }
    return { TLSWrap, wrap: (handle, context, isServer) => new TLSWrap(handle, isServer, context), HAVE_SSL_TRACE: 0 };
  },

  // A StreamBase whose other end is JavaScript, node's js_stream.cc: internal/js_stream_socket's JSStreamSocket makes
  // one for a stream that is no socket of a handle's. What the stream reads comes in through readBuffer and emitEOF;
  // what is written goes out through onwrite (finishWrite completes it), shutdown through onshutdown (finishShutdown),
  // and reading starts and stops through onreadstart and onreadstop. tls.TLSSocket over such a stream makes one:
  // http2-wrapper (got 11 and later) takes the JSStreamSocket class that way when it loads, which was a fallback (or
  // exit 70) of every process requiring it (docusaurus start). Host mode does no TLS itself (tls_wrap above),
  // so a TLS handshake over one fails, saying so.
  js_stream: (ctx) => {
    const StreamBase = ctx.TCPStreamBase ?? (ctx.internalBinding("tcp_wrap"), ctx.TCPStreamBase);
    class JSStream extends StreamBase {
      constructor() { super(); this.tls = null; this.closed = false; }
      get jsStream() { return true; }
      // Where what the stream reads goes: this handle, or the TLSWrap over it.
      target() { return this.tls ?? this; }
      readBuffer(chunk) { this.target().deliver(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice()); }
      emitEOF() { this.target().deliver(UV_EOF); }
      readStart() { this.reading = true; if (this.queue.length) ctx.loop.later(() => this.flush()); return this.onreadstart?.() ?? 0; }
      readStop() { this.reading = false; return this.onreadstop?.() ?? 0; }
      sinkClosed() { return this.closed; }
      // Asynchronous, as the stream's write: finishWrite completes req.
      sink(bytes, req) { this.onwrite?.(req, [ctx.requireBuiltin("buffer").Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]); return true; }
      finishWrite(req, status) { req?.oncomplete?.(status); }
      shutdown(req) { return this.onshutdown?.(req) ?? 0; }
      finishShutdown(req, status) { req?.oncomplete?.(status); }
      close(cb) { this.closed = true; if (typeof cb === "function") ctx.loop.later(cb); }
      ref() {}
      unref() {}
      hasRef() { return false; }
    }
    return { JSStream };
  },

  // internalBinding('block_list') (node_sockaddr.cc): SocketAddress handles (inet_pton / uv_inet_ntop forms) and
  // net.BlockList's rules, an IPv4 address and its IPv4-mapped IPv6 form matching each other.
  block_list: (ctx) => {
    const AF_INET = 2, AF_INET6 = 10;
    const invalid = () => Object.assign(new Error("Invalid socket address"), { code: "ERR_INVALID_ADDRESS" });
    const v4 = (s) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s); if (!m || m.slice(1).some((x) => (x.length > 1 && x[0] === "0") || Number(x) > 255)) return null; return m.slice(1).map(Number); };
    // 16 bytes of an IPv6 address, or null.
    const v6 = (s) => {
      const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
      if (m) { const t = v4(m[2]); if (!t) return null; s = m[1] + ((t[0] << 8) | t[1]).toString(16) + ":" + ((t[2] << 8) | t[3]).toString(16); }
      const halves = s.split("::");
      if (halves.length > 2) return null;
      const part = (h) => (h ? h.split(":") : []);
      const head = part(halves[0]), rest = halves.length === 2 ? part(halves[1]) : [];
      if (halves.length === 2 && head.length + rest.length > 7) return null;
      const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - rest.length).fill("0"), ...rest] : head;
      if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
      return groups.map((g) => parseInt(g, 16));
    };
    // uv_inet_ntop's AF_INET6 (BIND's): the longest run of zero words as ::, IPv4-mapped and -compatible dotted.
    const ntop6 = (w) => {
      let best = { base: -1, len: 0 }, cur = { base: -1, len: 0 };
      for (let i = 0; i < 8; i++) {
        if (w[i] === 0) { if (cur.base < 0) cur = { base: i, len: 1 }; else cur.len++; }
        else if (cur.base >= 0) { if (best.base < 0 || cur.len > best.len) best = cur; cur = { base: -1, len: 0 }; }
      }
      if (cur.base >= 0 && (best.base < 0 || cur.len > best.len)) best = cur;
      if (best.base >= 0 && best.len < 2) best = { base: -1, len: 0 };
      let out = "";
      for (let i = 0; i < 8; i++) {
        if (best.base >= 0 && i >= best.base && i < best.base + best.len) { if (i === best.base) out += ":"; continue; }
        if (i) out += ":";
        if (i === 6 && best.base === 0 && (best.len === 6 || (best.len === 5 && w[5] === 0xffff))) { out += [w[6] >> 8, w[6] & 255, w[7] >> 8, w[7] & 255].join("."); break; }
        out += w[i].toString(16);
      }
      if (best.base >= 0 && best.base + best.len === 8) out += ":";
      return out;
    };
    class SocketAddress {
      constructor(address, port, type, flowlabel) {
        const s = String(address);
        const w = type === AF_INET ? v4(s) : v6(s);
        if (!w) throw invalid();
        Object.assign(this, { type, port, flow: type === AF_INET ? 0 : flowlabel, words: type === AF_INET ? [0, 0, 0, 0, 0, 0xffff, (w[0] << 8) | w[1], (w[2] << 8) | w[3]] : w });
        this.text = type === AF_INET ? w.join(".") : ntop6(w);
      }
      detail(o) { return Object.assign(o, { address: this.text, port: this.port, family: this.type, flowlabel: this.flow }); }
      flowlabel() { return this.flow; }
      // A 128-bit value; IPv4 as its IPv4-mapped IPv6 form, so that the two match.
      key() { return this.words.reduce((n, x) => (n << 16n) | BigInt(x), 0n); }
    }
    const fam = (a) => (a.type === AF_INET ? "IPv4" : "IPv6");
    // Its rules as node 24 lists them: the addresses (by their 128-bit key: an IPv4 address and its IPv4-mapped form are
    // one), then the subnets and the ranges, the latest first.
    class BlockList {
      constructor() { this.addresses = new Map(); this.subnets = []; this.ranges = []; }
      addAddress(a) { this.addresses.set(a.key(), "Address: " + fam(a) + " " + a.text); }
      addAddresses(list) { for (const a of list) this.addAddress(a); }
      removeAddress(a) { this.addresses.delete(a.key()); }
      addRange(a, b) {
        if (a.key() > b.key()) return false;
        this.ranges.unshift({ a, b, text: "Range: " + fam(a) + " " + a.text + "-" + b.text, test: (k) => k >= a.key() && k <= b.key() });
        return true;
      }
      removeRange(a, b) { const i = this.ranges.findIndex((r) => r.a.key() === a.key() && r.b.key() === b.key() && r.a.type === a.type); if (i >= 0) this.ranges.splice(i, 1); }
      addSubnet(a, prefix) {
        const bits = a.type === AF_INET ? prefix + 96 : prefix, mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
        this.subnets.unshift({ a, prefix, text: "Subnet: " + fam(a) + " " + a.text + "/" + prefix, test: (k) => (k & mask) === (a.key() & mask) });
      }
      removeSubnet(a, prefix) { const i = this.subnets.findIndex((r) => r.a.key() === a.key() && r.a.type === a.type && r.prefix === prefix); if (i >= 0) this.subnets.splice(i, 1); }
      check(a) { const k = a.key(); return this.addresses.has(k) || this.subnets.some((r) => r.test(k)) || this.ranges.some((r) => r.test(k)); }
      // (an address that does not parse: not blocked)
      checkString(address, family) { let a; try { a = new SocketAddress(address, 0, family, 0); } catch { return false; } return this.check(a); }
      getRules() { return [...this.addresses.values(), ...this.subnets.map((r) => r.text), ...this.ranges.map((r) => r.text)]; }
      getSize() { return this.addresses.size + this.subnets.length + this.ranges.length; }
      clear() { this.addresses.clear(); this.subnets = []; this.ranges = []; }
    }
    return { BlockList, SocketAddress, AF_INET, AF_INET6 };
  },

  cares_wrap: (ctx, b) => {
    class GetAddrInfoReqWrap { getAsyncId() { return (this._id ??= asyncIds++); } }
    class GetNameInfoReqWrap { getAsyncId() { return (this._id ??= asyncIds++); } }
    class QueryReqWrap { getAsyncId() { return (this._id ??= asyncIds++); } }
    // dns.resolve4 / resolve6 (and Resolver's): the addresses getaddrinfo finds, as c-ares would answer A and AAAA,
    // asynchronously (none: ENOTFOUND); TTLs 0.
    const addressQuery = (v6) => function (req, name) {
      ctx.loop.ref();
      const done = (list) => {
        ctx.loop.refs--;
        const found = list.filter((a) => a.includes(":") === v6);
        ctx.loop.callback(() => (found.length ? req.oncomplete(0, found, req.ttl ? found.map(() => 0) : undefined) : req.oncomplete("ENOTFOUND")));
      };
      if (!ctx.host.net) ctx.host.defer(() => done([]));
      else ctx.host.net.lookup(name, v6 ? 6 : 4, done);
      return 0;
    };
    // Other record types (SRV, TXT, MX,...; dns.reverse's PTR): the pod's resolver, upstream through its relay,
    // the net Worker's query, whose records come as node has them (resolveSrv's objects, ...). Without one (no relay,
    // network.dns false, no network) ENODATA, as c-ares says for a name without such records; ENOTFOUND for a reverse
    // lookup. WEBPOD_NODE_TRACE says why when the pod is the cause (no resolver, the relay refused, no answer).
    const QTYPES = { queryAny: 255, queryCaa: 257, queryCname: 5, queryMx: 15, queryNaptr: 35, queryNs: 2, queryPtr: 12, querySrv: 33, querySoa: 6, queryTlsa: 52, queryTxt: 16, getHostByAddr: 12 };
    const NO_RESOLVER = "the pod has no DNS resolver for records other than A and AAAA (it needs a relay: network.relay, and network.dns not false)";
    // dns.reverse's name: d.c.b.a.in-addr.arpa, IPv6's nibbles under ip6.arpa.
    const reverseName = (ip) => {
      const s = String(ip);
      if (!s.includes(":")) return s.split(".").reverse().join(".") + ".in-addr.arpa";
      const bytes = cares.convertIpv6StringToBuffer(s);
      return bytes && [...bytes].reverse().flatMap((x) => [(x & 15).toString(16), (x >> 4).toString(16)]).join(".") + ".ip6.arpa";
    };
    // Node 24's MX, SRV and CAA records have their type too (resolveMx's { exchange, priority, type: "MX" }; a CAA
    // record's after critical, in resolveAny's as well); the net Worker's are as node 22 has them.
    const TYPED = { queryMx: "MX", querySrv: "SRV", queryCaa: "CAA" };
    const typed = (r, type) => {
      if (type !== "CAA") return { ...r, type };
      const { critical, type: _, ...rest } = r;
      return { critical, type, ...rest };
    };
    const node24 = (q, result) =>
      !Array.isArray(result) ? result
        : TYPED[q] ? result.map((r) => typed(r, TYPED[q]))
        : q === "queryAny" ? result.map((r) => (r?.type === "CAA" ? typed(r, "CAA") : r))
        : result;
    const recordQuery = (q) => function (req, name) {
      const reverse = q === "getHostByAddr";
      ctx.loop.ref();
      const done = ({ code, reason, result }) => {
        if (reverse && code === "ENODATA") code = "ENOTFOUND";
        if (code && reason && ctx.host.env?.WEBPOD_NODE_TRACE) ctx.host.write(2, "webpod: " + q + " " + name + ": " + code + ", " + reason + "\n");
        ctx.loop.refs--;
        ctx.loop.callback(() => (code ? req.oncomplete(code) : req.oncomplete(0, node24(q, result))));
      };
      if (ctx.host.net?.query) ctx.host.net.query(reverse ? reverseName(name) : name, QTYPES[q], done);
      else ctx.host.defer(() => done({ code: "ENODATA", reason: NO_RESOLVER }));
      return 0;
    };
    class ChannelWrap {
      constructor(timeout, tries) { this.servers = []; }
      getServers() { return this.servers; }
      setServers(s) { this.servers = s; return 0; }
      setLocalAddress() {}
      cancel() {}
      getAsyncId() { return (this._id ??= asyncIds++); }
    }
    for (const q of Object.keys(QTYPES)) ChannelWrap.prototype[q] = recordQuery(q);
    ChannelWrap.prototype.queryA = addressQuery(false);
    ChannelWrap.prototype.queryAaaa = addressQuery(true);
    const cares = {
      ...b, GetAddrInfoReqWrap, GetNameInfoReqWrap, QueryReqWrap, ChannelWrap,
      getaddrinfo: (req, hostname, family, hints, order) => {
        ctx.loop.ref();
        const done = (list) => { ctx.loop.refs--; ctx.loop.callback(() => (list.length ? req.oncomplete(0, list) : req.oncomplete(UV_EAI_NONAME))); };
        if (!ctx.host.net) ctx.host.defer(() => done([]));
        else ctx.host.net.lookup(hostname, family, done);
        return 0;
      },
      // uv_inet_pton(AF_INET6): 16 bytes, or null when it is not an IPv6 address
      convertIpv6StringToBuffer: (ip) => {
        let s = String(ip), tail = [];
        const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
        if (v4) { tail = v4.slice(1).map(Number); if (tail.some((x) => x > 255)) return null; s = s.slice(0, v4.index) + "0:0"; }
        const halves = s.split("::");
        if (halves.length > 2) return null;
        const part = (h) => (h ? h.split(":") : []);
        const head = part(halves[0]), rest = halves.length === 2 ? part(halves[1]) : [];
        const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - rest.length).fill("0"), ...rest] : head;
        if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
        const out = ctx.requireBuiltin("buffer").Buffer.alloc(16);
        groups.forEach((g, i) => { const n = parseInt(g, 16); out[2 * i] = n >> 8; out[2 * i + 1] = n & 255; });
        if (v4) out.set(tail, 12);
        return out;
      },
      getnameinfo: (req, address, port) => { ctx.loop.ref(); ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(() => req.oncomplete(0, "localhost", String(port))); }); return 0; },
      canonicalizeIP: (ip) => {
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
        if (m && m.slice(1).every((x) => Number(x) < 256)) return m.slice(1).map(Number).join(".");
        return ip.includes(":") ? ip.toLowerCase() : undefined;
      },
      strerror: (code) => ctx.internalBinding("uv").getErrorMessage?.(code) ?? "DNS error " + code,
    };
    return cares;
  },
});

// crypto.SecureContext: holds options only; TLS is done by whoever serves the stream (see above). Of the certificates:
// a server's own chain (the one its host clients check) and what a client trusts (ca, else NODE_EXTRA_CA_CERTS).
const cryptoBase = impls.crypto;
impls.crypto = (ctx, b, ref) => {
  const base = cryptoBase(ctx, b, ref);
  class SecureContext {
    init(secureProtocol, minVersion, maxVersion) { this.min = minVersion; this.max = maxVersion; }
    getMinProto() { return this.min ?? 0x0303; }
    getMaxProto() { return this.max ?? 0x0304; }
    setCert(cert) { this.certs ??= ctx.x509.pemAll(cert); }
    addCACert(ca) { (this.ca ??= []).push(...ctx.x509.pemAll(ca)); }
    addRootCerts() { this.roots = true; }
    close() {}
  }
  for (const m of ["setKey", "setAllowPartialTrustChain", "addCRL", "setCipherSuites", "setCiphers", "setSigalgs", "setECDHCurve", "setDHParam", "setMaxProto", "setMinProto", "setOptions", "setSessionIdContext", "setSessionTimeout", "loadPKCS12", "setTicketKeys", "enableTicketKeyCallback", "setEngineKey", "setClientCertEngine"]) SecureContext.prototype[m] = function () {};
  SecureContext.prototype.getTicketKeys = () => undefined;
  SecureContext.prototype.getCertificate = () => null;
  SecureContext.prototype.getIssuer = () => null;
  return { ...base, SecureContext, getRootCertificates: () => [], getBundledRootCertificates: () => [], getExtraCACertificates: () => [], getSystemCACertificates: () => [] };
};
