"""Blocking TCP sockets for Pyodide on node:net (lib/sockets.mjs): socket.socket of AF_INET / AF_INET6 and
SOCK_STREAM is this module's, whose connect, recv, send, accept and timeouts wait through JSPI (run_sync), as
CPython's do on the system's; select.select, select.poll and selectors know them. So do http.client and urllib,
requests and urllib3 (on these sockets, not urllib3's emscripten fetch), redis-py, pg8000, pymysql. getaddrinfo and
gethostbyname are node's resolver (in host mode the pod's). TLS: tls.py. Other families and types are emscripten's."""
import errno
import io
import select as _select
import selectors
import socket as _socket

from pyodide.ffi import JsException, run_sync, to_js

import webpod_sock as js

from . import signals

_orig_socket = _socket.socket
_orig_getaddrinfo = _socket.getaddrinfo
_orig_select = _select.select
_orig_poll = _select.poll

_CODES = {"ECONNREFUSED": errno.ECONNREFUSED, "ECONNRESET": errno.ECONNRESET, "EADDRINUSE": errno.EADDRINUSE,
          "EADDRNOTAVAIL": errno.EADDRNOTAVAIL, "EACCES": errno.EACCES, "ETIMEDOUT": errno.ETIMEDOUT,
          "EPIPE": errno.EPIPE, "EHOSTUNREACH": errno.EHOSTUNREACH, "ENETUNREACH": errno.ENETUNREACH,
          "ENOTFOUND": errno.ENOENT, "EBADF": errno.EBADF, "ECONNABORTED": errno.ECONNABORTED}
_MESSAGES = {"ECONNREFUSED": "Connection refused", "ECONNRESET": "Connection reset by peer",
             "EADDRINUSE": "Address already in use", "EPIPE": "Broken pipe", "ETIMEDOUT": "Connection timed out",
             "EHOSTUNREACH": "No route to host", "ENETUNREACH": "Network is unreachable",
             "EADDRNOTAVAIL": "Cannot assign requested address"}

# fileno()s of our sockets: high, so that they are no emscripten descriptor's
_FD_BASE = 1 << 20
_by_fd = {}


def _oserror(e):
    code = str(getattr(e, "code", "") or "")
    n = _CODES.get(code, errno.EIO)
    cls = {errno.ECONNREFUSED: ConnectionRefusedError, errno.ECONNRESET: ConnectionResetError,
           errno.EPIPE: BrokenPipeError, errno.ETIMEDOUT: TimeoutError,
           errno.ECONNABORTED: ConnectionAbortedError}.get(n, OSError)
    return cls(n, _MESSAGES.get(code) or str(getattr(e, "message", e)))


def _call(f, *a):
    try:
        return f(*a)
    except JsException as e:
        raise _oserror(e.js_error if hasattr(e, "js_error") else e) from None


def _ms(t):
    return -1 if t is None else max(0, int(t * 1000))


class socket:
    """socket.socket: node:net's for TCP (AF_INET, AF_INET6), emscripten's for the rest."""

    def __new__(cls, family=-1, type=-1, proto=-1, fileno=None):
        fam = _socket.AF_INET if family == -1 else family
        typ = _socket.SOCK_STREAM if type == -1 else type
        if cls is socket and fileno is None and fam in (_socket.AF_INET, _socket.AF_INET6, getattr(_socket, "AF_UNIX", 1)) and not (fam != getattr(_socket, "AF_UNIX", 1) and (typ & 0xF) == _socket.SOCK_STREAM):
            # (emscripten's sockets of these end the process: UDP's needs node's 'ws'; no Unix sockets)
            return _Unsupported(fam, typ, proto)
        if cls is socket and (fam not in (_socket.AF_INET, _socket.AF_INET6) or (typ & 0xF) != _socket.SOCK_STREAM or fileno is not None):
            return _orig_socket(family, type, proto, fileno)
        return object.__new__(cls)

    def __init__(self, family=-1, type=-1, proto=-1, fileno=None):
        self.family = _socket.AF_INET if family == -1 else family
        self.type = _socket.SOCK_STREAM
        self.proto = 0 if proto == -1 else proto
        self._id = None
        self._bound = None
        self._timeout = _socket.getdefaulttimeout()
        self._io_refs = 0
        self._closed = False
        self._fd = None
        self._nodelay = False
        self._listening = False

    # --- descriptors, timeouts ---
    def fileno(self):
        if self._closed:
            return -1
        if self._fd is None:
            self._fd = _FD_BASE + len(_by_fd) * 2 + (id(self) & 1)
            while self._fd in _by_fd:
                self._fd += 1
            _by_fd[self._fd] = self
        return self._fd

    def settimeout(self, t):
        if t is not None and t < 0:
            raise ValueError("Timeout value out of range")
        self._timeout = None if t is None else float(t)

    def gettimeout(self):
        return self._timeout

    def setblocking(self, flag):
        self._timeout = None if flag else 0.0

    def getblocking(self):
        return self._timeout != 0.0

    @property
    def timeout(self):
        return self._timeout

    def setsockopt(self, level, opt, value, *a):
        if level == _socket.IPPROTO_TCP and opt == getattr(_socket, "TCP_NODELAY", 1):
            self._nodelay = bool(value)
            if self._id is not None:
                js.noDelay(self._id, self._nodelay)

    def getsockopt(self, level, opt, buflen=None):
        if opt == getattr(_socket, "SO_ERROR", 4):
            return self._so_error()
        if opt == getattr(_socket, "SO_TYPE", 3):
            return _socket.SOCK_STREAM
        return 0

    def _so_error(self):
        code = str(js.soError(self._id)) if self._id is not None else ""
        return _CODES.get(code, errno.EIO) if code else 0

    # --- connecting ---
    def _addr(self, address):
        host, port = address[0], address[1]
        if host in ("", None):
            host = "0.0.0.0" if self.family == _socket.AF_INET else "::"
        return str(host), int(port)

    def connect(self, address):
        self._checkopen()
        host, port = self._addr(address)
        if self._id is not None:
            raise OSError(errno.EISCONN, "Transport endpoint is already connected")
        if self._timeout == 0.0:
            # (under way: select / poll say it is writable once it is done, SO_ERROR how it went)
            self._id = int(js.connectStart(host, port))
            if self._nodelay:
                js.noDelay(self._id, True)
            raise BlockingIOError(errno.EINPROGRESS, "Operation now in progress")
        r = signals.wait(js.connect(host, port, _ms(self._timeout)))
        e = getattr(r, "error", None)
        if e is not None:
            err = _oserror(e)
            if isinstance(err, TimeoutError) and self._timeout is not None:
                raise TimeoutError("timed out")
            raise err
        self._id = int(r.id)
        if self._nodelay:
            js.noDelay(self._id, True)

    def connect_ex(self, address):
        try:
            self.connect(address)
            return 0
        except OSError as e:
            return e.errno or errno.EIO

    def bind(self, address):
        self._checkopen()
        self._bound = self._addr(address)

    def listen(self, backlog=128):
        self._checkopen()
        host, port = self._bound or ("0.0.0.0", 0)
        r = run_sync(js.listen(host, port, int(backlog)))
        e = getattr(r, "error", None)
        if e is not None:
            raise _oserror(e)
        self._id = int(r.id)
        self._bound = (host, int(r.port))
        self._listening = True

    def accept(self):
        self._checkopen()
        while True:
            c = js.accept(self._id)
            if c is not None:
                s = socket(self.family, _socket.SOCK_STREAM)
                s._id = int(c.id)
                s._timeout = _socket.getdefaulttimeout()
                return s, self._peer_tuple(str(c.address), int(c.port))
            self._wait("a")

    def _peer_tuple(self, host, port):
        return (host, port) if self.family == _socket.AF_INET else (host, port, 0, 0)

    # --- data ---
    def _checkopen(self):
        # (closed while a makefile() of it is open, it still reads and writes: CPython's socket closes then)
        if self._closed and self._io_refs <= 0:
            raise OSError(errno.EBADF, "Bad file descriptor")

    def _wait(self, mode):
        if self._timeout == 0.0:
            raise BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
        if not signals.wait(js.wait(self._id, mode, _ms(self._timeout))):
            raise TimeoutError("timed out")

    def recv(self, n, flags=0):
        self._checkopen()
        if self._id is None:
            raise OSError(errno.ENOTCONN, "Transport endpoint is not connected")
        if n == 0:
            return b""
        while True:
            b = _call(js.read, self._id, int(n))
            if b == 0:
                return b""
            if b != -1:
                return b.to_bytes()
            self._wait("r")

    def recv_into(self, buf, nbytes=0, flags=0):
        m = memoryview(buf).cast("B")
        n = nbytes or len(m)
        data = self.recv(n)
        m[:len(data)] = data
        return len(data)

    def recvfrom(self, n, flags=0):
        return self.recv(n), self.getpeername()

    def send(self, data, flags=0):
        self._checkopen()
        b = bytes(data)
        if self._id is None:
            raise OSError(errno.ENOTCONN, "Transport endpoint is not connected")
        if not _call(js.write, self._id, to_js(b)):
            self._wait("w")
        return len(b)

    def sendall(self, data, flags=0):
        self.send(data)

    def sendfile(self, file, offset=0, count=None):
        if offset:
            file.seek(offset)
        total = 0
        while count is None or total < count:
            chunk = file.read(65536 if count is None else min(65536, count - total))
            if not chunk:
                break
            self.sendall(chunk)
            total += len(chunk)
        return total

    def makefile(self, mode="r", buffering=None, *, encoding=None, errors=None, newline=None):
        return _orig_socket.makefile(self, mode, buffering, encoding=encoding, errors=errors, newline=newline)

    def _decref_socketios(self):
        if self._io_refs > 0:
            self._io_refs -= 1
        if self._closed:
            self._real_close()

    # --- names ---
    def getpeername(self):
        self._checkopen()
        if self._id is None:
            raise OSError(errno.ENOTCONN, "Transport endpoint is not connected")
        p = js.info(self._id).peer
        if p is None:
            raise OSError(errno.ENOTCONN, "Transport endpoint is not connected")
        return self._peer_tuple(str(p[0]), int(p[1]))

    def getsockname(self):
        self._checkopen()
        if self._id is None:
            host, port = self._bound or ("0.0.0.0" if self.family == _socket.AF_INET else "::", 0)
            return self._peer_tuple(host, port)
        a = js.info(self._id).local
        return self._peer_tuple(str(a[0]), int(a[1]))

    # --- ending ---
    def shutdown(self, how):
        self._checkopen()
        if self._id is not None:
            js.shutdown(self._id, int(how))

    def _real_close(self):
        if self._id is not None:
            js.close(self._id)
            self._id = None
        if self._fd is not None:
            _by_fd.pop(self._fd, None)

    def close(self):
        if self._closed:
            return
        self._closed = True
        if self._io_refs <= 0:
            self._real_close()

    def detach(self):
        self._closed = True
        return -1

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()

    def __repr__(self):
        state = "closed" if self._closed else "fd=%d" % self.fileno()
        return "<socket.socket [node] %s, family=%d, type=%d>" % (state, self.family, self.type)

    def __getstate__(self):
        raise TypeError("cannot pickle %r object" % type(self).__name__)


class _Unsupported:
    """A UDP, raw or Unix socket: made (werkzeug's get_interface_ip and others make one to try), each of its uses an
    OSError (connect's too: they fall back as when there is no route)."""

    def __init__(self, family, type, proto):
        self.family, self.type, self.proto = family, type, 0 if proto == -1 else proto
        unix = family == getattr(_socket, "AF_UNIX", 1)
        self._err = (errno.EAFNOSUPPORT if unix else errno.EPROTONOSUPPORT,
                     "%s are not supported here (webpod's Python has TCP sockets only)" % ("Unix sockets" if unix else "UDP and raw sockets"))

    def _fail(self, *a, **k):
        raise OSError(*self._err)

    bind = connect = listen = accept = send = sendto = sendall = recv = recvfrom = recv_into = recvfrom_into = _fail
    getpeername = shutdown = makefile = _fail

    def connect_ex(self, address):
        return self._err[0]

    def getsockname(self):
        return ("0.0.0.0", 0) if self.family == _socket.AF_INET else ("::", 0, 0, 0) if self.family == _socket.AF_INET6 else ""

    def setsockopt(self, *a):
        pass

    def getsockopt(self, *a):
        return 0

    def settimeout(self, t):
        pass

    def gettimeout(self):
        return None

    def setblocking(self, flag):
        pass

    def fileno(self):
        return -1

    def close(self):
        pass

    def detach(self):
        return -1

    def __enter__(self):
        return self

    def __exit__(self, *a):
        pass


# --- the resolver ---

def getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    if isinstance(host, bytes):
        host = host.decode("idna")
    if isinstance(port, str):
        port = int(port) if port.isdigit() else _socket.getservbyname(port)
    port = int(port or 0)
    addrs = None
    if host is None:
        addrs = [("::1", 6), ("127.0.0.1", 4)] if not flags & _socket.AI_PASSIVE else [("::", 6), ("0.0.0.0", 4)]
    else:
        try:
            _socket.inet_pton(_socket.AF_INET, host)
            addrs = [(host, 4)]
        except OSError:
            try:
                _socket.inet_pton(_socket.AF_INET6, host.split("%")[0])
                addrs = [(host, 6)]
            except OSError:
                if flags & _socket.AI_NUMERICHOST:
                    raise _socket.gaierror(_socket.EAI_NONAME, "Name or service not known")
    if addrs is None:
        fam = 6 if family == _socket.AF_INET6 else 4 if family == _socket.AF_INET else 0
        r = run_sync(js.lookup(str(host), fam))
        if getattr(r, "error", None) is not None:
            raise _socket.gaierror(_socket.EAI_NONAME, "Name or service not known")
        addrs = [(str(a.address), int(a.family)) for a in r.addresses]
    out = []
    types = [type] if type else [_socket.SOCK_STREAM, _socket.SOCK_DGRAM, _socket.SOCK_RAW]
    for addr, fam in addrs:
        af = _socket.AF_INET6 if fam == 6 else _socket.AF_INET
        if family not in (0, af):
            continue
        sa = (addr, port, 0, 0) if af == _socket.AF_INET6 else (addr, port)
        for st in types:
            p = proto or {_socket.SOCK_STREAM: _socket.IPPROTO_TCP, _socket.SOCK_DGRAM: _socket.IPPROTO_UDP}.get(st, 0)
            out.append((af, st, p, "", sa))
    if not out:
        raise _socket.gaierror(_socket.EAI_ADDRFAMILY if hasattr(_socket, "EAI_ADDRFAMILY") else _socket.EAI_NONAME, "Address family for hostname not supported")
    return out


def gethostbyname(host):
    return getaddrinfo(host, 0, _socket.AF_INET, _socket.SOCK_STREAM)[0][4][0]


def gethostbyname_ex(host):
    addrs = sorted({i[4][0] for i in getaddrinfo(host, 0, _socket.AF_INET, _socket.SOCK_STREAM)})
    return host, [], addrs


# --- select, poll, selectors ---

def _ours(x):
    fd = x if isinstance(x, int) else getattr(x, "fileno", lambda: -1)()
    return _by_fd.get(fd)


def select(rlist, wlist, xlist, timeout=None):
    if timeout is not None and timeout < 0:
        raise ValueError("timeout must be non-negative")
    mine = [(x, "a" if _ours(x)._listening else "r") for x in rlist if _ours(x)] + [(x, "w") for x in wlist if _ours(x)]
    if not mine:
        return _orig_select(rlist, wlist, xlist, timeout)
    others = [x for x in rlist if not _ours(x)], [x for x in wlist if not _ours(x)]
    ids = [[_ours(x)._id, m] for x, m in mine if _ours(x)._id is not None]
    r = signals.wait(js.waitAny(to_js(ids), 0 if any(others) else _ms(timeout)))
    got = {(int(i), str(m)) for i, m in r.to_py()}
    if any(others) and not got:
        orr, ow, _ = _orig_select(others[0], others[1], [], timeout)
        return orr, ow, []
    rr = [x for x, m in mine if m in ("r", "a") and (_ours(x)._id, m) in got]
    ww = [x for x, m in mine if m == "w" and (_ours(x)._id, "w") in got]
    return rr, ww, []


class poll:
    def __init__(self):
        self._fds = {}
        self._other = None

    def register(self, fd, eventmask=_select.POLLIN | _select.POLLPRI | _select.POLLOUT):
        fd = fd if isinstance(fd, int) else fd.fileno()
        self._fds[fd] = eventmask

    modify = register

    def unregister(self, fd):
        fd = fd if isinstance(fd, int) else fd.fileno()
        del self._fds[fd]

    def poll(self, timeout=None):
        ms = -1 if timeout is None or timeout < 0 else int(timeout)
        mine = {fd: m for fd, m in self._fds.items() if fd in _by_fd}
        if not mine:
            p = _orig_poll()
            for fd, m in self._fds.items():
                p.register(fd, m)
            return p.poll(timeout)
        ids = []
        for fd, m in mine.items():
            s = _by_fd[fd]
            if s._id is None:
                continue
            if m & (_select.POLLIN | _select.POLLPRI):
                ids.append([s._id, "a" if s._listening else "r"])
            if m & _select.POLLOUT:
                ids.append([s._id, "w"])
        r = signals.wait(js.waitAny(to_js(ids), ms))
        events = {}
        id_fd = {s._id: fd for fd, s in ((fd, _by_fd[fd]) for fd in mine)}
        for i, m in r.to_py():
            fd = id_fd[int(i)]
            events[fd] = events.get(fd, 0) | (_select.POLLOUT if m == "w" else _select.POLLIN)
        return list(events.items())


def install():
    _socket.socket = socket
    _socket.SocketType = socket
    _socket.getaddrinfo = getaddrinfo
    _socket.gethostbyname = gethostbyname
    _socket.gethostbyname_ex = gethostbyname_ex
    _select.select = select
    _select.poll = poll
    selectors.PollSelector._selector_cls = poll
