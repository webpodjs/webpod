"""What runs before CPython's main (lib/runtime.mjs): the environment's site-packages (a virtual environment's, else
the user's: emscripten's site module has no user site of its own), bytecode written as CPython writes it, and what
Pyodide lacks (compat)."""
import os
import sys

VERSION = "%d.%d" % sys.version_info[:2]


def user_site():
    return os.path.join(os.path.expanduser("~"), ".local", "lib", "python" + VERSION, "site-packages")


def env_site(env):
    return os.path.join(env, "lib", "python" + VERSION, "site-packages")


def venv_cfg(env):
    out = {}
    try:
        with open(os.path.join(env, "pyvenv.cfg")) as f:
            for line in f:
                k, sep, v = line.partition("=")
                if sep:
                    out[k.strip()] = v.strip()
    except OSError:
        pass
    return out


def site_dirs(env, nousersite):
    """The site-packages of this run, as CPython's site module adds them: a venv's (and the user's with
    include-system-site-packages), else the user's."""
    out = []
    if env:
        out.append(env_site(env))
        if venv_cfg(env).get("include-system-site-packages", "false").lower() != "true":
            return out
    if not nousersite:
        out.append(user_site())
    return out


def main(o):
    o = dict(o)
    env = o.get("env")
    sys.dont_write_bytecode = not o.get("bytecode")
    # CPython's buffering: stderr by lines, stdout by lines on a terminal (else by blocks), neither with -u.
    try:
        if o.get("unbuffered"):
            sys.stdout.reconfigure(write_through=True)
            sys.stderr.reconfigure(write_through=True)
        else:
            sys.stdout.reconfigure(line_buffering=sys.stdout.isatty())
            sys.stderr.reconfigure(line_buffering=True)
    except (AttributeError, ValueError):
        pass
    # (Pyodide's own "" first: CPython's main adds the program's sys.path[0] itself)
    if sys.path and sys.path[0] == "":
        del sys.path[0]
    # (the variables the launcher set for Pyodide, as the program's environment had them)
    for k, v in dict(o.get("environ") or {}).items():
        if not isinstance(v, str):
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    # CPython's line REPL on a terminal (PyREPL needs one in raw mode, which Pyodide's is not): PYTHON_BASIC_REPL for
    # CPython's main only, not in the program's os.environ nor its children's, unless the program's environment has it
    if "PYTHON_BASIC_REPL" not in os.environ:
        os.putenv("PYTHON_BASIC_REPL", "1")
    if env:
        sys.prefix = sys.exec_prefix = env
        base = venv_cfg(env).get("executable")
        if base:
            sys._base_executable = base
    dynlibs = []
    if not o.get("nosite"):
        import site
        if env:
            site.ENABLE_USER_SITE = False
        for d in site_dirs(env, o.get("nousersite")):
            if os.path.isdir(d):
                site.addsitedir(d)
                dynlibs += _dynlibs(d)
    if o.get("warn"):
        import warnings
        sys.warnoptions.extend(o["warn"])
        warnings._processoptions(o["warn"])
    # CPython 3.14.2's modules Pyodide leaves out (lib/stdlib: venv), and the time zones (tzdata's wheel), after the
    # environment's site-packages
    std = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "stdlib")
    sys.path.append(std)
    for f in sorted(os.listdir(std)):
        if f.endswith(".whl"):
            sys.path.append(os.path.join(std, f))
    script = o.get("script")
    if isinstance(script, str):
        # A console script: its path is argv[0], its directory sys.path[0] (it runs as -P -c).
        sys.argv[0] = script
        sys.path.insert(0, os.path.dirname(script))
    from . import compat
    compat.install()
    _exit_hooks()
    return sorted(set(dynlibs))


# sys.exit's code, for the end of CPython's Py_Exit (below)
_code = []
manual = []


def _exit_hooks():
    """sys.exit ends in CPython's Py_Exit, whose finalization can end in a fatal error after a stack switch (a server's
    loop): the last of atexit's functions (the first registered) flushes the streams and ends the process with
    sys.exit's code there (os._exit), as Py_Exit would; a bare raise SystemExit, whose code nothing records, has its
    finalization, the modules cleared and collected first (Pyodide's own CLI does the same; pyodide#6234). Not when
    lib/runtime.mjs runs atexit's functions itself at the end of a program (manual)."""
    import atexit
    import gc
    exit0 = sys.exit

    def exit(code=None):
        _code[:] = [code]
        exit0(code)

    exit.__doc__ = exit0.__doc__
    sys.exit = exit

    def last():
        if manual:
            return
        for s in (sys.stdout, sys.stderr):
            try:
                s.flush()
            except Exception:
                pass
        if _code:
            c = _code[0]
            if c is None:
                os._exit(0)
            if isinstance(c, int):
                os._exit(c & 0xFF)
            os._exit(1)  # (its message was printed: Py_Exit's caller did)
        sys.modules.clear()
        gc.collect()

    atexit.register(last)


def _dynlibs(site):
    """The shared libraries of Pyodide's that a site-packages' packages need (pip.py writes them down)."""
    import json
    try:
        with open(os.path.join(site, ".webpod-pyodide.json")) as f:
            return list(json.load(f).get("dynlibs", {}))
    except (OSError, ValueError):
        return []
