"""asyncio's TCP servers and clients for Pyodide's event loop (pyodide.webloop.WebLoop) on node:net: in webpod's host
mode a host process's sockets, the pod's ports (previews, pod.fetch, the guest's localhost). create_server,
create_connection, getaddrinfo (node's dns.lookup: emscripten's answers made-up addresses, localhost 172.29.1.0),
signal handlers (CPython's signal module: lib/runtime.mjs delivers node's SIGINT, SIGTERM and SIGHUP to them),
asyncio.run with any loop_factory (uvicorn's, uvloop's: the one loop there is), and call_soon batched into one JS task
per round. No TLS, UDP or Unix sockets. From lynx's prototype (P9 R4-A). setup.py installs it (install()).
"""
import asyncio
import errno as _errno
import socket as _socket

from pyodide.ffi import create_proxy
from pyodide.webloop import WebLoop

# lib/runtime.mjs's: onData(sock, cb) (node's Buffers as plain Uint8Arrays: Pyodide does not know Buffer),
# createServer(listener) and connect(port, host) with allowHalfOpen, as asyncio's sockets are (eof_received() may keep
# writing), lookup(host, family, cb): dns.lookup.
import webpod_node as nodenet_glue
from pyodide.ffi import to_js

_CODES = {"EADDRINUSE": _errno.EADDRINUSE, "ECONNREFUSED": _errno.ECONNREFUSED, "ECONNRESET": _errno.ECONNRESET,
          "EADDRNOTAVAIL": _errno.EADDRNOTAVAIL, "EACCES": _errno.EACCES, "ETIMEDOUT": _errno.ETIMEDOUT,
          "EPIPE": _errno.EPIPE, "ENOTFOUND": _errno.ENOENT, "EHOSTUNREACH": _errno.EHOSTUNREACH}


def _oserror(e):
    code = str(getattr(e, "code", "") or "")
    return OSError(_CODES.get(code, _errno.EIO), f"{code or 'error'}: {getattr(e, 'message', e)}")


def _family(addr):
    return _socket.AF_INET6 if addr and ":" in addr else _socket.AF_INET


class _SockInfo:
    """What callers read from transport.get_extra_info("socket") and Server.sockets: addresses, not a socket."""

    type = _socket.SOCK_STREAM

    def __init__(self, local, peer=None):
        self._local, self._peer = local, peer
        self.family = _family(local[0] if local else None)

    def getsockname(self):
        return self._local

    def getpeername(self):
        if self._peer is None:
            raise OSError(_errno.ENOTCONN, "not connected")
        return self._peer

    def fileno(self):
        return -1

    def setsockopt(self, *a):
        pass

    def getsockopt(self, *a):
        return 0

    def setblocking(self, *a):
        pass


def _in_loop(loop, fn):
    """fn as node calls it (a socket's event): with the loop running, as CPython's protocols are called."""
    def run(*a):
        prev = asyncio.events._get_running_loop()
        asyncio.events._set_running_loop(loop)
        try:
            return fn(*a)
        finally:
            asyncio.events._set_running_loop(prev)
    return run


def _addr(host, port):
    return (str(host), int(port)) if host is not None and port is not None else None


class NodeTransport(asyncio.Transport):
    def __init__(self, loop, sock, protocol, server=None):
        super().__init__({})
        self._loop, self._sock, self._protocol, self._server = loop, sock, protocol, server
        self._closing = self._paused_writing = self._lost = False
        self._reading = True
        self._high, self._low = 64 * 1024, 16 * 1024
        self._proxies = []
        self._buffered = isinstance(protocol, asyncio.BufferedProtocol)
        local = _addr(sock.localAddress, sock.localPort)
        peer = _addr(sock.remoteAddress, sock.remotePort)
        self._extra = {"peername": peer, "sockname": local, "socket": _SockInfo(local, peer)}
        sock.setNoDelay(True)
        if server is not None:
            server._attach(self)
        self._protocol.connection_made(self)
        for ev, fn in (("data", self._on_data), ("end", self._on_end), ("close", self._on_close),
                       ("error", self._on_error), ("drain", self._on_drain)):
            p = create_proxy(_in_loop(loop, fn))
            self._proxies.append(p)
            if ev == "data":
                nodenet_glue.onData(sock, p)
            else:
                sock.on(ev, p)

    # node -> protocol
    def _on_data(self, chunk):
        data = chunk.to_bytes()
        try:
            if self._buffered:
                n = 0
                while n < len(data):
                    buf = memoryview(self._protocol.get_buffer(len(data) - n))
                    k = min(len(buf), len(data) - n)
                    buf[:k] = data[n:n + k]
                    self._protocol.buffer_updated(k)
                    n += k
            else:
                self._protocol.data_received(data)
        except BaseException as exc:
            self._fatal(exc, "data_received")

    def _on_end(self, *_):
        try:
            keep = self._protocol.eof_received()
        except BaseException as exc:
            self._fatal(exc, "eof_received")
            return
        if not keep:
            self.close()

    def _on_error(self, err):
        self._error = _oserror(err)

    def _on_close(self, had_error=False, *_):
        if self._lost:
            return
        self._lost = self._closing = True
        exc = getattr(self, "_error", None) if had_error else None
        try:
            self._protocol.connection_lost(exc)
        finally:
            if self._server is not None:
                self._server._detach(self)
            self._loop.call_soon(self._release)  # node drops the listeners with the socket

    def _release(self):
        for p in self._proxies:
            p.destroy()
        self._proxies.clear()

    def _on_drain(self, *_):
        if self._paused_writing and self.get_write_buffer_size() <= self._low:
            self._paused_writing = False
            try:
                self._protocol.resume_writing()
            except BaseException as exc:
                self._fatal(exc, "resume_writing")

    def _fatal(self, exc, where):
        self._loop.call_exception_handler({"message": f"NodeTransport: protocol.{where}() failed", "exception": exc,
                                           "transport": self, "protocol": self._protocol})
        self.abort()

    # protocol -> node
    def write(self, data):
        if not data or self._closing:
            return
        if not self._sock.write(to_js(bytes(data))) and not self._paused_writing and self.get_write_buffer_size() > self._high:
            self._paused_writing = True
            try:
                self._protocol.pause_writing()
            except BaseException as exc:
                self._fatal(exc, "pause_writing")

    def writelines(self, list_of_data):
        self.write(b"".join(list_of_data))

    def write_eof(self):
        if not self._closing:
            self._sock.end()

    def can_write_eof(self):
        return True

    def get_write_buffer_size(self):
        return int(self._sock.writableLength or 0)

    def get_write_buffer_limits(self):
        return (self._low, self._high)

    def set_write_buffer_limits(self, high=None, low=None):
        if high is None:
            high = 64 * 1024 if low is None else 4 * low
        if low is None:
            low = high // 4
        self._high, self._low = high, low

    def pause_reading(self):
        if self._reading:
            self._reading = False
            self._sock.pause()

    def resume_reading(self):
        if not self._reading:
            self._reading = True
            self._sock.resume()

    def is_reading(self):
        return self._reading and not self._closing

    def is_closing(self):
        return self._closing

    def close(self):
        if not self._closing:
            self._closing = True
            self._sock.end()  # after what is buffered; "close" follows

    def abort(self):
        self._closing = True
        self._sock.destroy()

    def get_extra_info(self, name, default=None):
        return self._extra.get(name, default)

    def get_protocol(self):
        return self._protocol

    def set_protocol(self, protocol):
        self._protocol = protocol


class NodeServer(asyncio.AbstractServer):
    def __init__(self, loop, protocol_factory, servers):
        self._loop, self._factory, self._servers = loop, protocol_factory, servers
        self._transports = set()
        self._closed = loop.create_future()
        self._serving = True
        self._open = len(servers)

    def _attach(self, t):
        self._transports.add(t)

    def _detach(self, t):
        self._transports.discard(t)

    def _closed_one(self, *_):
        self._open -= 1
        if self._open == 0 and not self._closed.done():
            self._closed.set_result(None)

    @property
    def sockets(self):
        out = []
        for s in self._servers:
            a = s.address()
            out.append(_SockInfo((str(a.address), int(a.port))))
        return tuple(out)

    def get_loop(self):
        return self._loop

    def is_serving(self):
        return self._serving

    async def start_serving(self):
        pass

    def close(self):
        if self._serving:
            self._serving = False
            for s in self._servers:
                s.close()

    def close_clients(self):
        for t in list(self._transports):
            t.close()

    def abort_clients(self):
        for t in list(self._transports):
            t.abort()

    async def wait_closed(self):
        if not self._serving:
            await self._closed

    async def serve_forever(self):
        try:
            await self._closed
        except asyncio.CancelledError:
            self.close()
            raise


async def _listen(loop, srv, host, port, backlog):
    fut = loop.create_future()

    def ok(*_):
        if not fut.done():
            fut.set_result(None)

    def err(e):
        if not fut.done():
            fut.set_exception(_oserror(e))

    p_ok, p_err = create_proxy(ok), create_proxy(err)
    srv.once("listening", p_ok)
    srv.once("error", p_err)
    srv.listen(port, host, backlog)
    try:
        await fut
    finally:
        srv.off("error", p_err)
        p_ok.destroy()
        p_err.destroy()


async def create_server(self, protocol_factory, host=None, port=None, *, family=0, flags=0, sock=None,
                        backlog=511, ssl=None, reuse_address=None, reuse_port=None, keep_alive=None,
                        ssl_handshake_timeout=None, ssl_shutdown_timeout=None, start_serving=True):
    if ssl is not None:
        raise NotImplementedError("create_server(ssl=...) is not supported on node:net here")
    if sock is not None:
        # A socket the server bound itself (hypercorn, uvicorn --fd, gunicorn workers): emscripten's, whose listen()
        # in node is a WebSocket server on that port. Its address is node's to listen on.
        host, port = sock.getsockname()[:2]
        sock.close()
    hosts = host if isinstance(host, (list, tuple)) else [host]
    hosts = ["0.0.0.0" if h in (None, "") else h for h in hosts]
    port = int(port or 0)
    servers = []
    server = None

    def on_connection(s):
        if server is None or not server._serving:
            s.destroy()
            return
        try:
            NodeTransport(self, s, protocol_factory(), server)
        except BaseException as exc:
            self.call_exception_handler({"message": "NodeServer: protocol_factory() failed", "exception": exc})
            s.destroy()

    p_conn = create_proxy(_in_loop(self, on_connection))
    from . import ports
    asked, port = port, ports.remap(port)
    try:
        for h in hosts:
            srv = nodenet_glue.createServer(p_conn)
            try:
                await _listen(self, srv, h, port, backlog)
            except OSError as err:
                # (as CPython's create_server says it)
                why = "[errno %d] %s" % (err.errno, ports.oserror_text(err))
                raise OSError(err.errno, "error while attempting to bind on address %r: %s" % ((h, port), why.lower())) from None
            servers.append(srv)
            if port == 0:  # several hosts share the port the first one got
                port = int(srv.address().port)
        ports.report(asked, port)
    except BaseException:
        for s in servers:
            s.close()
        raise
    server = NodeServer(self, protocol_factory, servers)
    p_close = create_proxy(server._closed_one)
    server._proxies = (p_conn, p_close)
    for s in servers:
        s.on("close", p_close)
    return server


async def create_connection(self, protocol_factory, host=None, port=None, *, ssl=None, family=0, proto=0, flags=0,
                            sock=None, local_addr=None, server_hostname=None, ssl_handshake_timeout=None,
                            ssl_shutdown_timeout=None, happy_eyeballs_delay=None, interleave=None, all_errors=False):
    if ssl:
        raise NotImplementedError("create_connection(ssl=...) is not supported on node:net here")
    if sock is not None:
        raise NotImplementedError("create_connection(sock=...) is not supported on node:net here")
    fut = self.create_future()
    s = nodenet_glue.connect(int(port), str(host))

    def ok(*_):
        if not fut.done():
            fut.set_result(None)

    def err(e):
        if not fut.done():
            fut.set_exception(_oserror(e))

    p_ok, p_err = create_proxy(ok), create_proxy(err)
    s.once("connect", p_ok)
    s.once("error", p_err)
    try:
        await fut
    finally:
        s.off("error", p_err)
        p_ok.destroy()
        p_err.destroy()
    protocol = protocol_factory()
    return NodeTransport(self, s, protocol), protocol


def _add_signal_handler(self, sig, callback, *args):
    # As the Unix loops: the callback in the loop when the signal comes (signal.signal's handler; lib/runtime.mjs
    # delivers node's SIGINT, SIGTERM and SIGHUP to it).
    import signal
    handlers = self.__dict__.setdefault("_nl_signals", {})
    handlers[sig] = (callback, args)
    signal.signal(sig, lambda s, f: self.call_soon(callback, *args))


def _remove_signal_handler(self, sig):
    import signal
    if self.__dict__.get("_nl_signals", {}).pop(sig, None) is None:
        return False
    signal.signal(sig, signal.default_int_handler if sig == signal.SIGINT else signal.SIG_DFL)
    return True


async def getaddrinfo(self, host, port, *, family=0, type=0, proto=0, flags=0):
    # emscripten's socket.getaddrinfo answers made-up addresses (localhost -> 172.29.1.0): node's dns.lookup instead
    # (in host mode the pod's resolver).
    if host is None:
        host = "localhost"
    if isinstance(host, bytes):
        host = host.decode()
    fut = self.create_future()

    def done(err, addrs):
        if fut.done():
            return
        if err:
            fut.set_exception(_socket.gaierror(_socket.EAI_NONAME, f"{host}: {getattr(err, 'code', err)}"))
        else:
            fut.set_result([(int(a.family), str(a.address)) for a in addrs])

    p = create_proxy(done)
    try:
        nodenet_glue.lookup(str(host), int(family == _socket.AF_INET6 and 6 or family == _socket.AF_INET and 4 or 0), p)
        addrs = await fut
    finally:
        p.destroy()
    port = int(port or 0) if not isinstance(port, str) or port.isdigit() else _socket.getservbyname(port)
    socktypes = [type] if type else [_socket.SOCK_STREAM]
    out = []
    for fam, addr in addrs:
        af = _socket.AF_INET6 if fam == 6 else _socket.AF_INET
        sa = (addr, port, 0, 0) if af == _socket.AF_INET6 else (addr, port)
        for st in socktypes:
            out.append((af, st, proto or _socket.IPPROTO_TCP, "", sa))
    return out


# The loops asyncio.run waits for (run below), the innermost last: where a signal's handler runs (signals.later).
waiting = []


def _make_run(prev):
    def run(main, *, debug=None, loop_factory=None):
        # One loop only, the JS one: a loop_factory (uvicorn's asyncio.SelectorEventLoop, uvloop's) is not honoured;
        # run_until_complete waits through JSPI (pyodide's enableRunUntilComplete).
        if asyncio.events._get_running_loop() is not None:
            raise RuntimeError("asyncio.run() cannot be called from a running event loop")
        loop = asyncio.get_event_loop()
        if not isinstance(loop, WebLoop):
            return prev(main, debug=debug, loop_factory=loop_factory)
        # Until main ends, or a callback raises KeyboardInterrupt or SystemExit (a signal handler's, uvicorn's
        # raise_signal): that then comes out of asyncio.run, as from CPython's loop.
        task = loop.create_task(main)
        stop = loop.create_future()
        task.add_done_callback(lambda _: stop.done() or stop.set_result(None))
        outer = loop.__dict__.get("_nl_stop")
        loop._nl_stop = stop
        waiting.append(loop)
        try:
            loop.run_until_complete(stop)
        finally:
            waiting.pop()
            loop._nl_stop = outer
            asyncio.events._set_running_loop(None)
        exc = loop.__dict__.pop("_nl_exc", None)
        if exc is not None:
            task.cancel()
            raise exc
        return task.result()
    return run


def _batched_call_soon():
    # WebLoop.call_soon schedules each callback as a JS task of its own (scheduleCallback, a proxy each). A server
    # runs several per request: one ready queue per loop instead, drained in one JS task (asyncio's _run_once).
    from collections import deque
    from pyodide_js._api import scheduleCallback

    def call_soon(self, callback, *args, context=None):
        h = asyncio.Handle(callback, args, self, context=context)
        q = self.__dict__.get("_nl_ready")
        if q is None:
            q = self._nl_ready = deque()
            self._nl_drain = create_proxy(lambda: _drain(self))
            self._nl_pending = False
        q.append(h)
        if not self._nl_pending:
            self._nl_pending = True
            scheduleCallback(self._nl_drain, 0)
        return h

    def _drain(loop):
        loop._nl_pending = False
        prev = asyncio.events._get_running_loop()
        loop._install_running_loop()
        try:
            _run_ready(loop)
        finally:
            # (outside its callbacks no loop runs, as in CPython: Django's async-unsafe checks)
            asyncio.events._set_running_loop(prev)

    def _run_ready(loop):
        q = loop._nl_ready
        for _ in range(len(q)):  # what was ready now; what these schedule runs in the next task
            h = q.popleft()
            if not h.cancelled():
                try:
                    h._run()
                except (SystemExit, KeyboardInterrupt) as e:
                    stop = loop.__dict__.get("_nl_stop")
                    if stop is None or stop.done():
                        raise
                    loop._nl_exc = e
                    stop.set_result(None)
        if q and not loop._nl_pending:
            loop._nl_pending = True
            scheduleCallback(loop._nl_drain, 0)

    WebLoop.call_soon = call_soon


def install(batched=True):
    if batched:
        _batched_call_soon()
    # Pyodide's loop counts as running at the top level (its runPythonAsync's await); CPython's main runs none.
    asyncio.events._set_running_loop(None)
    asyncio.run = _make_run(asyncio.run)
    WebLoop.create_server = create_server
    WebLoop.getaddrinfo = getaddrinfo
    WebLoop.create_connection = create_connection
    WebLoop.add_signal_handler = _add_signal_handler
    WebLoop.remove_signal_handler = _remove_signal_handler
