// internalBinding('http_parser') on llhttp compiled to wasm: the same build undici ships inside Node
// (deps/undici/src/lib/llhttp, MIT), so parsing is llhttp's, as in node_http_parser.cc.
// The module comes from ctx.host.wasmModule("llhttp", compile), the Modules the page's processes share (impl-napi.js), else
// compiled from the bundle (dist/vendor.js).
import { impls } from "./impls.js";

Object.assign(impls, {
  http_parser: (ctx, b) => {
    let inst = null, current = null, buf = 0, bufSize = 0;
    const piece = (at, len) => new Uint8Array(inst.exports.memory.buffer, at, len);
    // Each byte a char, as node_http_parser.cc's OneByteString: TextDecoder's "latin1" is windows-1252 (WHATWG
    // Encoding), whose 0x80 to 0x9F are other chars (0x80 "€", 0x85 "…"), and a UTF-8 header value would not come back
    // through Buffer.from(v, 'latin1').
    const text = (at, len) => {
      const u = piece(at, len);
      let s = "";
      for (let i = 0; i < len; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
      return s;
    };
    // node 22's http_parser is llhttp 9, which takes no \t, \f nor byte from 0x80 in a request's URL (HPE_INVALID_URL,
    // insecureHTTPParser or not); this build of llhttp 8 takes them, but in its scheme and server from 0x80: those are
    // refused here as llhttp 9 does, its reasons and positions. urlPart: where in the URL its next byte is.
    const URL_REASON = { path: "Invalid char in url path", query: "Invalid char in url query", fragment: "Invalid char in url fragment start" };
    // llhttp 9's refusal of byte c at part: [reason, how far on it says it stopped], or null (\t and \f a byte on,
    // anywhere but between the slashes of "://", which is llhttp 8's "Unexpected char in url schema" as 9's).
    const refused = (part, c) => ((c === 9 || c === 12) && part !== "slash" ? ["Invalid characters in url", 1] : c >= 0x80 && URL_REASON[part] ? [URL_REASON[part], 0] : null);
    const URL_NEXT = {
      start: (c) => (c === 0x2f || c === 0x2a ? "path" : "schema"),
      schema: (c) => (c === 0x3a ? "colon" : "schema"),
      colon: (c) => (c === 0x2f ? "slash" : "server"),
      slash: () => "server",
      server: (c) => (c === 0x2f ? "path" : c === 0x3f ? "query" : c === 0x23 ? "fragment" : "server"),
      path: (c) => (c === 0x3f ? "query" : c === 0x23 ? "fragment" : "path"),
      query: (c) => (c === 0x23 ? "fragment" : "query"),
      fragment: () => "fragment",
    };
    const env = {
      wasm_on_message_begin: () => current.onMessageBegin(),
      wasm_on_url: (p, at, len) => { current.url += text(at, len); return current.checkUrl(at, len); },
      wasm_on_status: (p, at, len) => { current.statusMessage += text(at, len); return 0; },
      wasm_on_header_field: (p, at, len) => current.onField(text(at, len)),
      wasm_on_header_value: (p, at, len) => { current.inField = false; current.value += text(at, len); return 0; },
      wasm_on_headers_complete: (p, status, upgrade, keepAlive) => current.onHeadersComplete(status, upgrade, keepAlive),
      wasm_on_body: (p, at, len) => current.onBody(at, len),
      wasm_on_message_complete: () => current.onMessageComplete(),
    };
    const compile = () => new WebAssembly.Module(Uint8Array.from(atob(llhttpWasmBase64), (c) => c.charCodeAt(0)));
    const module = () => ctx.host.wasmModule?.("llhttp", compile) ?? compile();
    const llhttp = () => (inst ??= new WebAssembly.Instance(module(), { env })).exports;
    const ERR = { OK: 0, INVALID_URL: 7, PAUSED: 21, PAUSED_UPGRADE: 22 };
    const methods = b.methods ?? [];
    // llhttp's method enum is ordered as allMethods; node reports the index into methods.
    const allMethods = b.allMethods ?? methods;

    class HTTPParser {
      constructor() { this.ptr = 0; this._id = 0; this.urlError = null; }
      initialize(type, resource, maxHeaderSize, lenient, connections) {
        const l = llhttp();
        if (this.ptr) l.llhttp_free(this.ptr);
        this.ptr = l.llhttp_alloc(type === HTTPParser.REQUEST ? 1 : 2);
        this.type = type;
        if (lenient & 1) l.llhttp_set_lenient_headers(this.ptr, 1);
        if (lenient & 2) l.llhttp_set_lenient_chunked_length(this.ptr, 1);
        if (lenient & 4) l.llhttp_set_lenient_keep_alive(this.ptr, 1);
        if (lenient & 8) l.llhttp_set_lenient_transfer_encoding(this.ptr, 1);
        this.resetMessage();
        this.urlError = null;
        this.paused = false;
        this.list?.remove(this);
        this.list = connections instanceof ConnectionsList ? connections : null;
        this.headersCompleted = false;
        this.lastMessageStart = performance.now();
        this.list?.add(this, true);
      }
      resetMessage() { this.url = ""; this.urlPart = "start"; this.statusMessage = ""; this.fields = []; this.field = ""; this.value = ""; this.inField = false; }
      /** 0, or -1 (llhttp stops) at the first byte of the URL's piece at `at` llhttp 9 refuses. */
      checkUrl(at, len) {
        const u = piece(at, len);
        for (let i = 0; i < len; i++) {
          const r = refused(this.urlPart, u[i]);
          if (r) { this.urlError = { reason: r[0], pos: at - buf + i + r[1] }; return -1; }
          this.urlPart = URL_NEXT[this.urlPart](u[i]);
        }
        return 0;
      }
      /** Where llhttp 8 refused the URL itself (at end of data): llhttp 9's refusal of a byte before (llhttp 8 gives its
       * callback the URL's piece only at the URL's end, or the data's) or of that one, or null. The URL starts after the
       * method's space, else it went on from the data before. */
      urlRefusal(data, end) {
        let i = end - 1;
        while (i >= 0 && data[i] !== 0x20) i--;
        let part = i >= 0 ? "start" : this.urlPart;
        for (let k = i + 1; k <= end; k++) {
          const r = refused(part, data[k]);
          if (r) return { reason: r[0], pos: k + r[1] };
          part = URL_NEXT[part](data[k]);
        }
        return null;
      }
      onMessageBegin() {
        this.list?.remove(this);
        this.headersCompleted = false;
        this.lastMessageStart = performance.now();
        this.list?.add(this, true);
        this.resetMessage();
        const f = this[HTTPParser.kOnMessageBegin]; if (typeof f === "function") f.call(this); return 0; }
      onField(s) {
        if (!this.inField && this.field) { this.fields.push(this.field, this.value); this.field = ""; this.value = ""; }
        this.inField = true;
        this.field += s;
        return 0;
      }
      onHeadersComplete(status, upgrade, keepAlive) {
        if (this.field) { this.fields.push(this.field, this.value); this.field = ""; this.value = ""; }
        this.headersCompleted = true;
        const l = llhttp();
        const major = l.llhttp_get_http_major(this.ptr), minor = l.llhttp_get_http_minor(this.ptr);
        let method, url, statusCode, statusMessage;
        if (this.type === HTTPParser.REQUEST) {
          const name = allMethods[l.llhttp_get_method(this.ptr)];
          method = methods.indexOf(name);
          url = this.url;
        } else {
          statusCode = status;
          statusMessage = this.statusMessage;
        }
        const f = this[HTTPParser.kOnHeadersComplete];
        if (typeof f !== "function") return 0;
        const r = f.call(this, major, minor, this.fields, method, url, statusCode, statusMessage, !!upgrade, !!keepAlive);
        return typeof r === "number" ? r : 0;
      }
      onBody(at, len) {
        const f = this[HTTPParser.kOnBody];
        if (typeof f !== "function") return 0;
        // A slice of the chunk being executed, as node passes (not of wasm memory).
        const start = at - buf;
        f.call(this, this.chunk.subarray(start, start + len));
        return 0;
      }
      onMessageComplete() {
        this.list?.remove(this);
        this.lastMessageStart = 0;
        this.list?.add(this, false);
        const f = this[HTTPParser.kOnMessageComplete];
        if (typeof f === "function") f.call(this);
        return 0;
      }
      execute(data) {
        const l = llhttp();
        if (data.length > bufSize) { if (buf) l.free(buf); bufSize = Math.ceil(data.length / 4096) * 4096; buf = l.malloc(bufSize); }
        new Uint8Array(l.memory.buffer, buf, data.length).set(data);
        this.chunk = data;
        current = this;
        let ret;
        try { ret = l.llhttp_execute(this.ptr, buf, data.length); } finally { current = null; }
        const pos = l.llhttp_get_error_pos(this.ptr);
        if (ret === ERR.OK) return data.length;
        if (ret === ERR.PAUSED_UPGRADE) { l.llhttp_resume_after_upgrade(this.ptr); return pos - buf; }
        if (ret === ERR.PAUSED) return pos - buf;
        // Once llhttp has failed it fails each execute again with that error, as node's parser reports it: the URL's
        // refusal stays (false: llhttp 8's own), until the parser is initialized again.
        if (this.urlError === null && ret === ERR.INVALID_URL && pos) this.urlError = this.urlRefusal(data, pos - buf) ?? false;
        return this.error(ret, pos ? pos - buf : 0);
      }
      error(ret, bytesParsed) {
        if (this.urlError) {
          const { reason, pos } = this.urlError;
          return Object.assign(new Error("Parse Error: " + reason), { bytesParsed: pos, code: "HPE_INVALID_URL", reason });
        }
        const l = llhttp();
        const name = this.cstr(l.llhttp_errno_name(ret));
        const reason = this.cstr(l.llhttp_get_error_reason(this.ptr));
        const e = new Error("Parse Error: " + reason);
        e.bytesParsed = bytesParsed;
        e.code = "HPE_" + name.replace(/^HPE_/, "");
        e.reason = reason;
        return e;
      }
      cstr(p) { if (!p) return ""; const m = new Uint8Array(llhttp().memory.buffer); let e = p; while (m[e]) e++; return String.fromCharCode.apply(null, m.subarray(p, e)); }
      finish() {
        if (!this.ptr) return;
        current = this;
        let ret;
        try { ret = llhttp().llhttp_finish(this.ptr); } finally { current = null; }
        if (ret !== ERR.OK) return this.error(ret, 0);
      }
      pause() { llhttp().llhttp_pause(this.ptr); this.paused = true; }
      resume() { llhttp().llhttp_resume(this.ptr); this.paused = false; }
      // The server reads through 'data' events instead (node's consume() is an optimization).
      consume() {}
      unconsume() {}
      getCurrentBuffer() { return this.chunk; }
      remove() { this.list?.remove(this); }
      close() { this.free(); }
      free() { this.remove(); if (this.ptr) { llhttp().llhttp_free(this.ptr); this.ptr = 0; } }
      getAsyncId() { return (this._id ||= ++HTTPParser.ids); }
      asyncReset() {}
      getProviderType() { return 0; }
    }
    HTTPParser.ids = 5000;
    Object.assign(HTTPParser, { REQUEST: 1, RESPONSE: 2, kOnMessageBegin: 0, kOnHeaders: 1, kOnHeadersComplete: 2, kOnBody: 3, kOnMessageComplete: 4, kOnExecute: 5, kOnTimeout: 6,
      kLenientNone: 0, kLenientHeaders: 1, kLenientChunkedLength: 2, kLenientKeepAlive: 4, kLenientTransferEncoding: 8, kLenientVersion: 16, kLenientDataAfterClose: 32, kLenientOptionalLFAfterCR: 64, kLenientOptionalCRLFAfterChunk: 128, kLenientOptionalCRBeforeLF: 256, kLenientSpacesAfterChunkSize: 512, kLenientAll: 1023 });
    // A server's connections, as node_http_parser.cc's: its parsers, those with a message under way active, the others idle
    // (a keep-alive connection between requests). server.close() and closeIdleConnections() destroy the idle ones (else
    // close waited for keepAliveTimeout: fastify's 72 s), closeAllConnections() all, and the server's check every
    // connectionsCheckingInterval times out the active ones past headersTimeout or requestTimeout.
    class ConnectionsList {
      constructor() { this.parsers = new Set(); this.busy = new Set(); }
      add(p, active) { this.parsers.add(p); if (active) this.busy.add(p); }
      remove(p) { this.parsers.delete(p); this.busy.delete(p); }
      all() { return [...this.parsers]; }
      idle() { return [...this.parsers].filter((p) => p.lastMessageStart === 0); }
      active() { return [...this.busy]; }
      expired(headersTimeout, requestTimeout) {
        // As node's: a headersTimeout above requestTimeout is the request's deadline, and requestTimeout the headers'.
        if (requestTimeout > 0 && headersTimeout > requestTimeout) [headersTimeout, requestTimeout] = [requestTimeout, headersTimeout];
        const now = performance.now(), out = [];
        const headersDeadline = headersTimeout > 0 ? now - headersTimeout : -Infinity, requestDeadline = requestTimeout > 0 ? now - requestTimeout : -Infinity;
        for (const p of this.busy) {
          if ((!p.headersCompleted && p.lastMessageStart < headersDeadline) || p.lastMessageStart < requestDeadline) { out.push(p); this.busy.delete(p); }
        }
        return out;
      }
    }
    return { HTTPParser, ConnectionsList, methods, allMethods };
  },
});
