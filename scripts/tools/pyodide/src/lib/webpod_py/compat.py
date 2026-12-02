"""What Pyodide lacks that programs reach for, answered as a system without it (no threads, processes or signals of
its own), installed by setup.py before the program runs: asyncio's servers on node:net (nodeloop), a _multiprocessing
whose locks fail when made (hypercorn and others import multiprocessing.synchronize for what they do not use here),
socket's SO_REUSEADDR and SO_REUSEPORT (set before bind()), os.getpid and getppid the process's, and anyio's worker threads run in the loop's thread
(Starlette and FastAPI's sync endpoints, StaticFiles, UploadFile: they block the loop while they run)."""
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

        spec.loader = Loader()
        return spec


def _anyio_to_thread(m):
    async def run_sync(func, *args, abandon_on_cancel=False, cancellable=None, limiter=None):
        return func(*args)

    m.run_sync = run_sync


class _MultiprocessingFinder(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    def find_spec(self, name, path=None, target=None):
        if name != "_multiprocessing":
            return None
        for f in sys.meta_path:
            if f is not self and hasattr(f, "find_spec") and f.find_spec(name, path, target) is not None:
                return None
        return importlib.machinery.ModuleSpec(name, self)

    def create_module(self, spec):
        m = types.ModuleType("_multiprocessing")

        class SemLock:
            SEM_VALUE_MAX = 2**31 - 1

            def __init__(self, *a, **k):
                raise OSError(errno.ENOSYS, "no multiprocessing in Pyodide")

        m.SemLock = SemLock
        m.sem_unlink = lambda name: None
        m.flags = {}
        return m

    def exec_module(self, module):
        pass


def install():
    import os
    import webpod_js
    # (emscripten's are 42 and 1: a server's log, a pid file)
    pid, ppid = int(webpod_js.pid), int(webpod_js.ppid)
    os.getpid = lambda: pid
    os.getppid = lambda: ppid
    from . import nodeloop
    nodeloop.install()
    for name, value in (("SO_REUSEADDR", 2), ("SO_REUSEPORT", 15)):
        if not hasattr(socket, name):
            setattr(socket, name, value)
    _AFTER["anyio.to_thread"] = _anyio_to_thread
    sys.meta_path.insert(0, _After())
    sys.meta_path.append(_MultiprocessingFinder())
