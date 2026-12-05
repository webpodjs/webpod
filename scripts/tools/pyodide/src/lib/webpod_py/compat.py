"""What Pyodide lacks that programs reach for, answered as a system without it (no threads, processes or signals of
its own), installed by setup.py before the program runs: asyncio's servers on node:net (nodeloop), a _multiprocessing
whose locks fail when made (hypercorn and others import multiprocessing.synchronize for what they do not use here),
pwd and grp of one user, the process's (gunicorn's util),
socket's SO_REUSEADDR and SO_REUSEPORT (set before bind()) and AF_UNIX (gunicorn's class attributes: no Unix sockets), os.getpid and getppid the process's, and anyio's worker threads run in the loop's thread
(Starlette and FastAPI's sync endpoints, StaticFiles, UploadFile: they block the loop while they run), the WSGI
servers' loops on node's http server (hooks.py), blocking sockets and TLS clients on node's (sockets.py, tls.py)."""
import errno
import importlib.abc
import importlib.machinery
import socket
import sys
import types

# module name: what to do to it once it is imported
_AFTER = {}


class _After(importlib.abc.MetaPathFinder):
    """Runs _AFTER's function for a module once it is imported (the real module, found by the other finders)."""

    def find_spec(self, name, path=None, target=None):
        if name not in _AFTER:
            return None
        for f in sys.meta_path:
            if f is self or not hasattr(f, "find_spec"):
                continue
            spec = f.find_spec(name, path, target)
            if spec is not None:
                break
        else:
            return None
        loader = spec.loader
        if loader is None or not hasattr(loader, "exec_module"):
            return spec
        run = loader.exec_module
        after = _AFTER[name]

        class Loader(importlib.abc.Loader):
            def create_module(self, s):
                return loader.create_module(s)

            def exec_module(self, module):
                run(module)
                after(module)

            def __getattr__(self, name):
                # (the rest is the module's loader's: runpy's get_code, importlib.resources' readers)
                return getattr(loader, name)

        spec.loader = Loader()
        return spec


def _anyio_to_thread(m):
    async def run_sync(func, *args, abandon_on_cancel=False, cancellable=None, limiter=None):
        return func(*args)

    m.run_sync = run_sync


def _pwd(m):
    """pwd as a system with one user: this process's (os.getuid(), $USER or root, $HOME, $SHELL)."""
    import collections
    import os
    fields = ("pw_name", "pw_passwd", "pw_uid", "pw_gid", "pw_gecos", "pw_dir", "pw_shell")
    m.struct_passwd = collections.namedtuple("struct_passwd", fields)

    def me():
        uid = os.getuid()
        name = os.environ.get("USER") or os.environ.get("LOGNAME") or ("root" if uid == 0 else "user")
        return m.struct_passwd(name, "x", uid, os.getgid(), name, os.path.expanduser("~"), os.environ.get("SHELL", "/bin/sh"))

    def getpwuid(uid):
        if int(uid) != me().pw_uid:
            raise KeyError("getpwuid(): uid not found: %d" % uid)
        return me()

    def getpwnam(name):
        if name != me().pw_name:
            raise KeyError("getpwnam(): name not found: %r" % name)
        return me()

    m.getpwuid, m.getpwnam, m.getpwall = getpwuid, getpwnam, lambda: [me()]


def _grp(m):
    import collections
    import os
    m.struct_group = collections.namedtuple("struct_group", ("gr_name", "gr_passwd", "gr_gid", "gr_mem"))

    def me():
        gid = os.getgid()
        return m.struct_group("root" if gid == 0 else "users", "x", gid, [])

    def getgrgid(gid):
        if int(gid) != me().gr_gid:
            raise KeyError("getgrgid(): gid not found: %d" % gid)
        return me()

    def getgrnam(name):
        if name != me().gr_name:
            raise KeyError("getgrnam(): name not found: %r" % name)
        return me()

    m.getgrgid, m.getgrnam, m.getgrall = getgrgid, getgrnam, lambda: [me()]


def _multiprocessing(m):
    class SemLock:
        SEM_VALUE_MAX = 2**31 - 1

        def __init__(self, *a, **k):
            raise OSError(errno.ENOSYS, "no multiprocessing in Pyodide")

    m.SemLock = SemLock
    m.sem_unlink = lambda name: None
    m.flags = {}


# modules Pyodide has not got: what makes them (an empty module first)
_MISSING = {"_multiprocessing": _multiprocessing, "pwd": _pwd, "grp": _grp}


class _MissingFinder(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    def find_spec(self, name, path=None, target=None):
        if name not in _MISSING:
            return None
        for f in sys.meta_path:
            if f is not self and hasattr(f, "find_spec") and f.find_spec(name, path, target) is not None:
                return None
        return importlib.machinery.ModuleSpec(name, self)

    def create_module(self, spec):
        m = types.ModuleType(spec.name)
        _MISSING[spec.name](m)
        return m

    def exec_module(self, module):
        pass


def _sleep():
    """time.sleep through JSPI, as Pyodide's, but a signal Python handles ends it with its handler run there
    (signals.wait: ^C a KeyboardInterrupt out of it, as out of CPython's); and the loop that ran before runs after it
    (Pyodide's, an asyncio.sleep, leaves its WebLoop as the running loop: asyncio.run after it said "cannot be called
    from a running event loop", Django's ORM SynchronousOnlyOperation)."""
    import asyncio.events
    import functools
    import math
    import operator
    import time

    import webpod_node
    from pyodide.ffi import can_run_sync

    from . import signals

    sleep0 = time.sleep

    @functools.wraps(sleep0)
    def sleep(secs):
        # (CPython's errors for what is not a length of time)
        if not isinstance(secs, float):
            secs = operator.index(secs)
        elif math.isnan(secs):
            raise ValueError("Invalid value NaN (not a number)")
        if secs < 0:
            raise ValueError("sleep length must be non-negative")
        if not can_run_sync():
            return sleep0(secs)
        loop = asyncio.events._get_running_loop()
        end = time.monotonic() + secs
        try:
            # (a timer's longest; sleep(0) too lets node's callbacks run, as Pyodide's)
            while True:
                signals.wait(webpod_node.sleep(min(max(end - time.monotonic(), 0) * 1000, 2**31 - 1)))
                if time.monotonic() >= end:
                    return
        finally:
            asyncio.events._set_running_loop(loop)

    time.sleep = signals.hidden(sleep)


def install():
    import os
    import webpod_js
    # (emscripten's are 42 and 1: a server's log, a pid file)
    pid, ppid = int(webpod_js.pid), int(webpod_js.ppid)
    os.getpid = lambda: pid
    os.getppid = lambda: ppid
    for name, same in (("geteuid", "getuid"), ("getegid", "getgid")):
        if not hasattr(os, name) and hasattr(os, same):
            setattr(os, name, getattr(os, same))
    from . import nodeloop
    nodeloop.install()
    _sleep()
    from . import signals
    signals.install()
    for name, value in (("SO_REUSEADDR", 2), ("SO_REUSEPORT", 15), ("AF_UNIX", 1)):
        if not hasattr(socket, name):
            setattr(socket, name, value)
    from . import procs, sockets, tls
    sockets.install()
    tls.install()
    procs.install()
    # (urllib3 on emscripten sends its requests by fetch: here its sockets are sockets.py's, as on CPython)
    _AFTER["urllib3.contrib.emscripten"] = lambda m: setattr(m, "inject_into_urllib3", lambda: None)
    _AFTER["anyio.to_thread"] = _anyio_to_thread
    from . import hooks
    _AFTER.update(hooks.HOOKS)
    sys.meta_path.insert(0, _After())
    sys.meta_path.append(_MissingFinder())
