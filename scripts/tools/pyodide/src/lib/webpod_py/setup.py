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
    # (the variables the launcher set for Pyodide, as the program's environment had them)
    for k, v in dict(o.get("environ") or {}).items():
        if not isinstance(v, str):
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    if env:
        sys.prefix = sys.exec_prefix = env
    if not o.get("nosite"):
        import site
        if env:
            site.ENABLE_USER_SITE = False
        for d in site_dirs(env, o.get("nousersite")):
            if os.path.isdir(d):
                site.addsitedir(d)
    if o.get("warn"):
        import warnings
        sys.warnoptions.extend(o["warn"])
        warnings._processoptions(o["warn"])
    from . import compat
    compat.install()
