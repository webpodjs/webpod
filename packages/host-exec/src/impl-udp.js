// internalBinding('udp_wrap') for dgram: UDP handles on ctx.host.udp (src/udp-socket.js), the pod's loopback
// between host processes. bind (port 0: an ephemeral port) and EADDRINUSE are the controller's, which keeps the host
// processes' ports; a send to another address fails with ENETUNREACH (a browser has no UDP). As Linux's: a bound socket
// that is not reading keeps what arrives (up to its receive buffer, dropped past it), a buffer size set is doubled,
// a send of a connected socket goes to its peer. No multicast (ENOSYS), no socket from an fd (EBADF).
import { impls } from "./impls.js";

let udpAsyncIds = 1 << 20;
const UV_EBADF = -9, UV_EINVAL = -22, UV_ENOSYS = -38, UV_EDESTADDRREQ = -89, UV_EMSGSIZE = -90, UV_EISCONN = -106, UV_ENOTCONN = -107;
/** The largest UDP payloads: 65,535 less the IP and UDP headers (IPv6's header is not counted in its length). */
const MAX_PAYLOAD = { 4: 65507, 6: 65527 };
/** Linux's net.core.rmem_default / wmem_default. */
const BUFFER = 212992;

Object.assign(impls, {
  udp_wrap: (ctx, b) => {
    const C = b.constants;
    const Buffer = () => ctx.requireBuiltin("buffer").Buffer;
    // A handle's close callback, a turn later, keeping the loop alive meanwhile (as a closing libuv handle).
    const later = (f) => { ctx.loop.ref(); ctx.host.defer(() => { ctx.loop.refs--; ctx.loop.callback(f); }); };
    class SendWrap { getAsyncId() { return (this._id ??= udpAsyncIds++); } }
    class UDP {
      constructor() {
        this.fd = -1;
        Object.assign(this, { _ref: true, _reading: false, _counted: false, _closed: false, _sid: null, _local: null, _peer: null, _queue: [], _queued: 0, _rcvbuf: BUFFER, _sndbuf: BUFFER });
      }
      getAsyncId() { return (this._asyncId ??= udpAsyncIds++); }
      getProviderType() { return 0; }
      // Active (keeps the loop alive) while ref'ed, bound and reading, as libuv's after uv_udp_recv_start.
      _live() {
        const want = this._ref && !this._closed && this._reading && this._sid !== null;
        if (want === this._counted) return;
        this._counted = want;
        if (want) ctx.loop.ref(); else ctx.loop.unref();
      }
      open() { return UV_EBADF; }
      bind(ip, port, flags) { return this._bind(4, ip, port, flags); }
      bind6(ip, port, flags) { return this._bind(6, ip, port, flags); }
      _bind(family, ip, port, flags) {
        if (this._sid !== null || this._closed) return UV_EINVAL;
        if (!ctx.host.udp) return UV_ENOSYS;
        const r = ctx.host.udp.bind({ family, address: ip, port: port | 0, reuse: !!(flags & C.UV_UDP_REUSEADDR), v6only: !!(flags & C.UV_UDP_IPV6ONLY) }, (data, from) => ctx.loop.callback(() => this._arrived(data, from)));
        if (r.error) return r.error;
        this._sid = r.sid;
        this._local = { address: ip, port: r.port, family };
        this._live();
        return 0;
      }
      connect(ip, port) { return this._connect(4, ip, port); }
      connect6(ip, port) { return this._connect(6, ip, port); }
      _connect(family, ip, port) {
        if (this._peer) return UV_EISCONN;
        // libuv binds an unbound socket to the wildcard first (dgram binds it before anyway).
        if (this._sid === null) { const e = this._bind(family, family === 4 ? "0.0.0.0" : "::", 0, 0); if (e) return e; }
        this._peer = { address: ip, port, family };
        return 0;
      }
      disconnect() {
        if (!this._peer) return UV_ENOTCONN;
        this._peer = null;
        return 0;
      }
      // (req, list, count, port, ip, hasCallback), or (req, list, count, hasCallback) for a connected socket: the bytes
      // sent + 1 (a synchronous finish, dgram's convention), or an errno.
      send(req, list, count, ...rest) { return this._send(4, list, count, rest); }
      send6(req, list, count, ...rest) { return this._send(6, list, count, rest); }
      _send(family, list, count, rest) {
        let port, ip;
        if (rest.length >= 3) [port, ip] = rest;
        else if (this._peer) ({ port, address: ip } = this._peer);
        else return UV_EDESTADDRREQ;
        if (this._sid === null) { const e = this._bind(family, family === 4 ? "0.0.0.0" : "::", 0, 0); if (e) return e; }
        const parts = Array.prototype.slice.call(list, 0, count);
        const size = parts.reduce((n, p) => n + p.byteLength, 0);
        if (size > MAX_PAYLOAD[family]) return UV_EMSGSIZE;
        const data = new Uint8Array(size);
        let at = 0;
        for (const p of parts) { data.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at); at += p.byteLength; }
        const n = data.length, err = ctx.host.udp.send(this._sid, family, ip, port, data);
        return err || n + 1;
      }
      _arrived(data, from) {
        if (this._closed) return;
        if (this._reading && !this._queue.length) return this._emit(data, from);
        // The socket's receive buffer: past it, the kernel drops what comes.
        if (this._queued + data.length > this._rcvbuf) return;
        this._queue.push([data, from]);
        this._queued += data.length;
      }
      _emit(data, from) {
        const onmessage = ctx.acf ? ctx.acf.callback(this, "onmessage") : this.onmessage;
        onmessage?.call(this, data.length, this, Buffer().from(data.buffer, data.byteOffset, data.byteLength), { address: from.address, family: from.family === 6 ? "IPv6" : "IPv4", port: from.port });
      }
      recvStart() {
        if (this._sid === null) return UV_EBADF;
        this._reading = true;
        this._live();
        while (this._reading && this._queue.length && !this._closed) {
          const [data, from] = this._queue.shift();
          this._queued -= data.length;
          this._emit(data, from);
        }
        return 0;
      }
      recvStop() { this._reading = false; this._live(); return 0; }
      getsockname(out) {
        if (!this._local) return UV_EBADF;
        Object.assign(out, { address: this._local.address, family: this._local.family === 6 ? "IPv6" : "IPv4", port: this._local.port });
        return 0;
      }
      getpeername(out) {
        if (!this._peer) return UV_ENOTCONN;
        Object.assign(out, { address: this._peer.address, family: this._peer.family === 6 ? "IPv6" : "IPv4", port: this._peer.port });
        return 0;
      }
      setBroadcast() { return 0; }
      setTTL() { return 0; }
      setMulticastTTL() { return 0; }
      setMulticastLoopback() { return 0; }
      setMulticastInterface() { return 0; }
      addMembership() { return UV_ENOSYS; }
      dropMembership() { return UV_ENOSYS; }
      addSourceSpecificMembership() { return UV_ENOSYS; }
      dropSourceSpecificMembership() { return UV_ENOSYS; }
      // (size, receive?, ctx): the buffer's size, a size given set first (Linux doubles it); unbound, EBADF in ctx.
      bufferSize(size, recv, err) {
        if (this._sid === null) { Object.assign(err ?? {}, { errno: UV_EBADF, code: "EBADF", message: "bad file descriptor", syscall: recv ? "uv_recv_buffer_size" : "uv_send_buffer_size" }); return undefined; }
        const k = recv ? "_rcvbuf" : "_sndbuf";
        if (size > 0) this[k] = size * 2;
        return this[k];
      }
      getSendQueueSize() { return 0; }
      getSendQueueCount() { return 0; }
      ref() { this._ref = true; this._live(); }
      unref() { this._ref = false; this._live(); }
      hasRef() { return this._ref; }
      close(cb) {
        if (this._closed) return;
        this._closed = true;
        if (this._sid !== null) ctx.host.udp.close(this._sid);
        this._reading = false;
        this._live();
        this._queue = [];
        if (typeof cb === "function") later(() => cb.call(this));
      }
    }
    return { UDP, SendWrap };
  },
});
