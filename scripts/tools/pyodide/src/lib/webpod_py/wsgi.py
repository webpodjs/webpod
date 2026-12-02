"""WSGI servers' loops for Pyodide: node's http server (in webpod's host mode the pod's port, previews, pod.fetch, the
guest's curl) hands each request to the app in this thread, one at a time (as werkzeug's threaded=False and Django's
--nothreading), while the program waits in serve() (JSPI: pyodide.ffi.run_sync). hooks.py puts it under werkzeug's
run_simple (flask run, app.run()), Django's runserver, wsgiref's make_server, waitress.serve and gunicorn's arbiter.
From tulip's prototype (P9 R4-B)."""
import io
import sys
import time
import traceback
from urllib.parse import unquote_to_bytes

import webpod_node
from pyodide.ffi import create_proxy, run_sync, to_js

from . import ports

_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def log_time():
    """BaseHTTPRequestHandler.log_date_time_string's: 02/Dec/2026 21:00:00."""
    y, m, d, hh, mm, ss, *_ = time.localtime()
    return "%02d/%3s/%04d %02d:%02d:%02d" % (d, _MONTHS[m - 1], y, hh, mm, ss)


def environ_of(method, target, version, raw, body, peer, server):
    path, _, query = target.partition("?")
    env = {
        "REQUEST_METHOD": method,
        "SCRIPT_NAME": "",
        "PATH_INFO": unquote_to_bytes(path).decode("latin-1"),
        "QUERY_STRING": query,
        "RAW_URI": target,
        "REQUEST_URI": target,
        "SERVER_NAME": server[0],
        "SERVER_PORT": str(server[1]),
        "SERVER_PROTOCOL": "HTTP/" + version,
        "SERVER_SOFTWARE": "webpod-wsgi",
        "REMOTE_ADDR": peer[0],
        "REMOTE_PORT": str(peer[1]),
        "wsgi.version": (1, 0),
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(body),
        "wsgi.input_terminated": True,
        "wsgi.errors": sys.stderr,
        "wsgi.multithread": False,
        "wsgi.multiprocess": False,
        "wsgi.run_once": False,
    }
    if body or method in ("POST", "PUT", "PATCH"):
        env["CONTENT_LENGTH"] = str(len(body))
    for i in range(0, len(raw), 2):
        k, v = raw[i].upper().replace("-", "_"), raw[i + 1]
        if k == "CONTENT_TYPE":
            env["CONTENT_TYPE"] = v
        elif k in ("CONTENT_LENGTH", "TRANSFER_ENCODING"):
            continue  # (the body is whole here)
        else:
            key = "HTTP_" + k
            env[key] = env[key] + "," + v if key in env else v
    return env


class Server:
    """One listening server (a host and port) and the app it calls; log(environ, status, size) after each request."""

    def __init__(self, app, host, port, log=None, error_log=None):
        self.app, self.log, self.error_log = app, log, error_log
        self.host = host if host not in (None, "") else "0.0.0.0"
        self.port = int(port)
        self._srv = None

    def _handle(self, method, target, version, raw, body, raddr, rport, respond):
        env = environ_of(str(method), str(target), str(version), raw.to_py(), body.to_bytes(), (str(raddr), int(rport)), (self.host, self.port))
        out = {}
        chunks = []

        def start_response(status, headers, exc_info=None):
            if exc_info and out.get("sent"):
                raise exc_info[1].with_traceback(exc_info[2])
            out["status"], out["headers"] = status, headers
            return chunks.append

        status = "500 INTERNAL SERVER ERROR"
        headers = [("Content-Type", "text/html; charset=utf-8")]
        try:
            it = self.app(env, start_response)
            try:
                for c in it:
                    if c:
                        chunks.append(c)
            finally:
                if hasattr(it, "close"):
                    it.close()
            status, headers = out["status"], out["headers"]
        except BaseException as exc:
            if isinstance(exc, (SystemExit, KeyboardInterrupt)):
                raise
            if self.error_log:
                self.error_log(env, exc)
            else:
                traceback.print_exc()
            chunks = [b"<!doctype html>\n<title>500 Internal Server Error</title>\n<h1>Internal Server Error</h1>\n"]
        data = b"".join(bytes(c) for c in chunks)
        code, _, reason = status.partition(" ")
        flat = []
        for k, v in headers:
            flat += [str(k), str(v)]
        respond(int(code), reason, to_js(flat), to_js(data if method != "HEAD" else b""))
        if self.log:
            try:
                self.log(env, status, len(data))
            except Exception:
                pass

    def listen(self):
        """Listens (an OSError as the socket module's: EADDRINUSE); returns the port (port 0: the one it got)."""
        want = ports.remap(self.port)
        p = create_proxy(self._handle)
        res = run_sync(webpod_node.httpListen(self.host, want, p))
        err = getattr(res, "error", None)
        if err is not None:
            p.destroy()
            raise ports.oserror(err)
        self._srv, self._proxy = res.server, p
        got = int(res.port)
        ports.report(self.port, got)
        if self.port == 0:
            self.port = got
        return self.port

    def serve_forever(self):
        """Until the server closes; a signal's handler runs here (KeyboardInterrupt from here, as from a server's
        select() loop)."""
        if self._srv is None:
            self.listen()
        while self._srv.listening:
            num = run_sync(webpod_node.closed(self._srv))
            if num:
                import signal
                h = signal.getsignal(int(num))
                if callable(h):
                    h(int(num), sys._getframe())

    def close(self):
        if self._srv is not None:
            self._srv.close()


class _Conn:
    """A request's connection as socketserver's handlers see it: its bytes to read, what they write kept."""

    def __init__(self, data, peer, local):
        self._in, self._out, self._peer, self._local = io.BytesIO(data), io.BytesIO(), peer, local

    def makefile(self, mode="r", buffering=None, **kw):
        return self._in if "r" in mode else self._out

    def sendall(self, b):
        self._out.write(bytes(b))

    send = sendall

    def getpeername(self):
        return self._peer

    def getsockname(self):
        return self._local

    def settimeout(self, t):
        pass

    def setsockopt(self, *a):
        pass

    def shutdown(self, how):
        pass

    def close(self):
        pass

    def fileno(self):
        return -1


class RawServer:
    """socketserver's request handlers (http.server's BaseHTTPRequestHandler and those built on it) on node's net: each
    connection's request, read whole, handled by server.finish_request(), its output written back and the
    connection closed (HTTP/1.0's way, http.server's default)."""

    def __init__(self, server, host, port):
        self.server, self.host, self.port = server, host or "0.0.0.0", int(port)
        self._srv = None

    def _handle(self, data, raddr, rport, respond):
        conn = _Conn(data.to_bytes(), (str(raddr), int(rport)), (self.host, self.port))
        try:
            self.server.finish_request(conn, conn.getpeername())
        except Exception:
            self.server.handle_error(conn, conn.getpeername())
        respond(to_js(conn._out.getvalue()))

    def listen(self):
        want = ports.remap(self.port)
        p = create_proxy(self._handle)
        res = run_sync(webpod_node.rawListen(self.host, want, p))
        err = getattr(res, "error", None)
        if err is not None:
            p.destroy()
            raise ports.oserror(err)
        self._srv, self._proxy = res.server, p
        ports.report(self.port, int(res.port))
        if self.port == 0:
            self.port = int(res.port)
        return self.port

    serve_forever = Server.serve_forever

    def close(self):
        if self._srv is not None:
            self._srv.close()


def serve(app, host, port, **kw):
    s = Server(app, host, port, **kw)
    s.listen()
    s.serve_forever()
