"""The WSGI servers' blocking loops (threads, forks, select() on sockets: none of which Pyodide has) replaced, as their
modules are imported (compat's _AFTER), by wsgi.py's bridge: werkzeug's run_simple (flask run, app.run()), Django's
runserver (django.core.servers.basehttp.run; its autoreloader, which starts the program again as a subprocess, is
reload.py's), wsgiref.simple_server's make_server, waitress.serve, gunicorn's Arbiter and python -m http.server. What they print as they start
and for each request is theirs (werkzeug's banner and access lines, Django's, gunicorn's)."""
import logging
import os
import sys

from . import reload, wsgi


def werkzeug_serving(m):
    from werkzeug._internal import _log

    def run_simple(hostname, port, application, use_reloader=False, use_debugger=False, use_evalex=True,
                   extra_files=None, exclude_patterns=None, reloader_interval=1, reloader_type="auto", threaded=False,
                   processes=1, request_handler=None, static_files=None, passthrough_errors=False, ssl_context=None):
        if not isinstance(port, int):
            raise TypeError("port must be an integer")
        if ssl_context is not None:
            raise NotImplementedError("webpod's Python has no TLS servers: run_simple(ssl_context=...)")
        if static_files:
            from werkzeug.middleware.shared_data import SharedDataMiddleware
            application = SharedDataMiddleware(application, static_files)
        if use_debugger:
            from werkzeug.debug import DebuggedApplication
            application = DebuggedApplication(application, evalex=use_evalex)
        def banner(port):
            fake = type("S", (), {"host": hostname, "port": port, "ssl_context": None, "address_family": __import__("socket").AF_INET})()
            m.BaseWSGIServer.log_startup(fake)
            _log("info", _ansi(m, "Press CTRL+C to quit", "yellow"))

        if use_reloader and not reload.supervised():
            # werkzeug's reloader's first process: its banner, then the supervisor runs the program as its child
            # (WERKZEUG_RUN_MAIN: the debugger says its PIN there).
            banner(port)
            _log("info", " * Restarting with stat")
            files = [os.path.abspath(f) for f in extra_files or []]
            reload.supervise("werkzeug", watch=[os.getcwd()] + sorted({os.path.dirname(f) for f in files} - {os.getcwd()}),
                             include=["*.py"] + [os.path.basename(f) for f in files], exclude=list(exclude_patterns or []),
                             env={"WERKZEUG_RUN_MAIN": "true"})
        srv = wsgi.Server(application, hostname, port, log=_werkzeug_access(_log), error_log=_werkzeug_error(_log))
        try:
            srv.listen()
        except OSError as e:
            # (as werkzeug's BaseWSGIServer: the reason, no traceback)
            import errno
            print(e.strerror, file=sys.stderr)
            if e.errno == errno.EADDRINUSE:
                print(f"Port {port} is in use by another program. Either identify and stop that program, or start the"
                      " server with a different port.", file=sys.stderr)
            sys.exit(1)
        if not reload.supervised():
            banner(srv.port)
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            srv.close()

    m.run_simple = run_simple


def werkzeug_debug(m):
    """The debugger's count of failed PIN tries, a multiprocessing.Value (a lock of multiprocessing's), as a plain one:
    one process."""
    import contextlib

    class Value:
        def __init__(self, typecode, value=0):
            self.value = value

        def get_lock(self):
            return contextlib.nullcontext()

    m.Value = Value


def _ansi(m, text, *styles):
    try:
        return m._ansi_style(text, *styles)
    except Exception:
        return text


def _werkzeug_access(log):
    def access(env, status, size):
        line = "%s %s %s" % (env["REQUEST_METHOD"], env.get("RAW_URI") or env["PATH_INFO"], env["SERVER_PROTOCOL"])
        log("info", '%s - - [%s] "%s" %s -\n' % (env["REMOTE_ADDR"], wsgi.log_time(), line, status.split(" ")[0]))
    return access


def _werkzeug_error(log):
    def error(env, exc):
        import traceback
        log("error", "Error on request:\n%s" % "".join(traceback.format_exception(exc)))
    return error


def django_basehttp(m):
    def run(addr, port, wsgi_handler, ipv6=False, threading=False, on_bind=None, server_cls=None):
        if ipv6 and not addr:
            addr = "::"
        logger = logging.getLogger("django.server")

        def access(env, status, size):
            line = "%s %s %s" % (env["REQUEST_METHOD"], env.get("RAW_URI") or env["PATH_INFO"], env["SERVER_PROTOCOL"])
            code = status.split(" ")[0]
            level = logger.error if code[0] == "5" else logger.warning if code[0] == "4" else logger.info
            level('"%s" %s %s', line, code, size, extra={"status_code": int(code), "server_time": wsgi.log_time()})

        srv = wsgi.Server(wsgi_handler, addr, int(port), log=access)
        srv.listen()
        if on_bind is not None:
            on_bind(srv.port)
        srv.serve_forever()

    m.run = run


def django_autoreload(m):
    def run_with_reloader(main_func, *args, **kwargs):
        # Django's first process starts its child and waits; the child says how it watches and runs the server.
        if not reload.supervised():
            reload.supervise("django", env={m.DJANGO_AUTORELOAD_ENV: "true"})
        m.logger.info("Watching for file changes with %s", "StatReloader")
        try:
            main_func(*args, **kwargs)
        except KeyboardInterrupt:
            pass

    m.run_with_reloader = run_with_reloader


def wsgiref_simple_server(m):
    class Server:
        def __init__(self, host, port, app, **_):
            self._srv = wsgi.Server(app, host, port, log=self._log)
            self._srv.listen()
            self.server_address = (host or "0.0.0.0", self._srv.port)
            self.server_port = self._srv.port
            self.server_name = host or "0.0.0.0"
            self.application = app

        def _log(self, env, status, size):
            line = "%s %s %s" % (env["REQUEST_METHOD"], env.get("RAW_URI") or env["PATH_INFO"], env["SERVER_PROTOCOL"])
            sys.stderr.write('%s - - [%s] "%s" %s %s\n' % (env["REMOTE_ADDR"], wsgi.log_time(), line, status.split(" ")[0], size))

        def serve_forever(self, poll_interval=0.5):
            self._srv.serve_forever()

        def server_close(self):
            self._srv.close()

        def shutdown(self):
            self._srv.close()

        def __enter__(self):
            return self

        def __exit__(self, *a):
            self.server_close()

        def get_app(self):
            return self.application

        def set_app(self, app):
            self.application = self._srv.app = app

    def make_server(host, port, app, server_class=None, handler_class=None):
        return Server(host, port, app)

    m.make_server = make_server


def waitress(m):
    def serve(app, **kw):
        listen = kw.get("listen")
        host, port = kw.get("host", "0.0.0.0"), int(kw.get("port", 8080))
        if listen:
            first = str(listen).split()[0]
            host, _, p = first.rpartition(":")
            host, port = host.strip("[]") or "0.0.0.0", int(p)
        srv = wsgi.Server(app, host, port)
        srv.listen()
        logging.getLogger("waitress").info("Serving on http://%s:%s", host if host not in ("", "0.0.0.0") else srv.host, srv.port)
        if not logging.getLogger("waitress").handlers and not logging.getLogger().handlers:
            print("INFO:waitress:Serving on http://%s:%s" % (srv.host, srv.port), file=sys.stderr)
        srv.serve_forever()

    m.serve = serve


def gunicorn_arbiter(m):
    def run(self):
        """The arbiter's run(): no workers to fork, the app served here (one at a time, as one sync worker)."""
        from gunicorn import __version__
        self.log.info("Starting gunicorn %s", __version__)
        app = self.app.wsgi()
        servers = []
        for addr in self.cfg.address:
            if isinstance(addr, str):
                raise NotImplementedError("webpod's Python has no Unix sockets: gunicorn --bind unix:...")
            srv = wsgi.Server(app, addr[0], addr[1], log=_gunicorn_access(self) if self.cfg.accesslog else None)
            srv.listen()
            servers.append(srv)
            self.log.info("Listening at: http://%s:%s (%s)", addr[0], srv.port, os.getpid())
        self.log.info("Using worker: %s", "sync")
        self.log.info("Booting worker with pid: %s", os.getpid())
        servers[0].serve_forever()

    m.Arbiter.run = run


def _gunicorn_access(arbiter):
    def access(env, status, size):
        line = "%s %s %s" % (env["REQUEST_METHOD"], env.get("RAW_URI") or env["PATH_INFO"], env["SERVER_PROTOCOL"])
        arbiter.log.access_log.info('%s - - [%s] "%s" %s %s', env["REMOTE_ADDR"], wsgi.log_time(), line, status.split(" ")[0], size)
    return access


def uvicorn_main(m):
    """uvicorn.run (the uvicorn command, fastapi dev / run): --reload by the supervisor (uvicorn's reloader runs the
    server in a multiprocessing child), one worker (no processes of its own)."""
    run0 = m.run

    def run(app, **kw):
        if (kw.get("workers") or 1) > 1:
            logging.getLogger("uvicorn.error").warning("webpod: one worker (Pyodide has no processes): --workers %s ignored", kw["workers"])
            kw["workers"] = 1
        if kw.get("reload") and not reload.supervised():
            import inspect
            known = inspect.signature(m.Config.__init__).parameters
            config = m.Config(app, **{k: v for k, v in kw.items() if k in known})
            log = logging.getLogger("uvicorn.error")
            dirs = [str(d) for d in config.reload_dirs]
            log.info("Will watch for changes in these directories: %s", sorted(dirs))
            log.info("Uvicorn running on %s://%s:%d (Press CTRL+C to quit)", "http", config.host, config.port)
            log.info("Started reloader process [%d] using %s", os.getpid(), "StatReloader")
            reload.supervise("uvicorn", watch=dirs, include=list(config.reload_includes), exclude=list(config.reload_excludes))
        if reload.supervised():
            kw["reload"] = False
        return run0(app, **kw)

    m.run = run


def http_server(m):
    """python -m http.server (http.server.test): its handlers on wsgi.RawServer, one request at a time."""
    def test(HandlerClass=m.BaseHTTPRequestHandler, ServerClass=m.ThreadingHTTPServer, protocol="HTTP/1.0", port=8000,
             bind=None, tls_cert=None, tls_key=None, tls_password=None):
        if tls_cert:
            raise NotImplementedError("webpod's Python has no TLS servers: http.server --tls-cert")
        HandlerClass.protocol_version = protocol
        host = bind if bind is not None else "::"
        # The server object as its handlers see it (finish_request, server_address), not bound: node's is.
        httpd = ServerClass.__new__(ServerClass)
        httpd.RequestHandlerClass = HandlerClass
        srv = wsgi.RawServer(httpd, host, port)
        try:
            srv.listen()
        except OSError:
            if host != "::":
                raise
            host = "0.0.0.0"  # (a host without IPv6)
            srv = wsgi.RawServer(httpd, host, port)
            srv.listen()
        httpd.server_address = (host, srv.port)
        httpd.server_name, httpd.server_port = host, srv.port
        url_host = "[%s]" % host if ":" in host else host
        print("Serving HTTP on %s port %d (http://%s:%d/) ..." % (host, srv.port, url_host, srv.port))
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            print("\nKeyboard interrupt received, exiting.")
            sys.exit(0)

    m.test = test


HOOKS = {
    "http.server": http_server,
    "uvicorn.main": uvicorn_main,
    "werkzeug.debug": werkzeug_debug,
    "werkzeug.serving": werkzeug_serving,
    "django.core.servers.basehttp": django_basehttp,
    "django.utils.autoreload": django_autoreload,
    "wsgiref.simple_server": wsgiref_simple_server,
    "waitress": waitress,
    "gunicorn.arbiter": gunicorn_arbiter,
}
