"""Building wheels for pip (pip.py) from a project directory, an sdist or an editable project (PEP 517, PEP 660), in
this process: the build backend's requirements installed into a build environment of their own (as pip's build
isolation: ~/.cache/webpod-python/build-env/<their hash>), the backend imported from it and its hooks called in the
source tree. Pure Python projects only (setuptools, hatchling, flit-core, poetry-core, pdm-backend ...): a wheel with
a platform's tag (C extensions, which would need a compiler for emscripten) is refused."""
import hashlib
import importlib
import os
import shutil
import sys
import tarfile
import tempfile
import zipfile

DEFAULT_REQUIRES = ["setuptools>=40.8.0"]
DEFAULT_BACKEND = "setuptools.build_meta:__legacy__"


class BuildError(Exception):
    pass


def _cache(*parts):
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "webpod-python", *parts)


def build_system(src):
    """pyproject.toml's [build-system]: (requires, backend, backend-path), PEP 518's defaults without one."""
    p = os.path.join(src, "pyproject.toml")
    bs = {}
    if os.path.exists(p):
        import tomllib
        with open(p, "rb") as f:
            bs = tomllib.load(f).get("build-system", {})
    if not bs.get("build-backend") and not os.path.exists(os.path.join(src, "setup.py")) and not bs:
        raise BuildError("%s is not a Python project (no pyproject.toml or setup.py)" % src)
    requires = bs.get("requires", DEFAULT_REQUIRES if not bs else [])
    return list(requires), bs.get("build-backend") or DEFAULT_BACKEND, bs.get("backend-path") or []


def unpack(archive, into):
    """An sdist's top directory, unpacked into into."""
    if archive.endswith(".zip"):
        with zipfile.ZipFile(archive) as z:
            z.extractall(into)
    else:
        with tarfile.open(archive) as t:
            t.extractall(into, filter="data")
    tops = [d for d in os.listdir(into) if os.path.isdir(os.path.join(into, d))]
    return os.path.join(into, tops[0]) if len(tops) == 1 else into


class _Isolated:
    """sys.path with the build environment first, the working directory the source tree's, the backend's output kept
    (shown if it fails, as pip shows it); afterwards as before (the modules the build imported dropped: setuptools
    patches distutils; logging's handlers it added)."""

    def __init__(self, paths, cwd):
        self.paths, self.cwd = paths, cwd

    def __enter__(self):
        import io
        import logging
        self._path, self._cwd, self._mods, self._argv = sys.path[:], os.getcwd(), set(sys.modules), sys.argv[:]
        self._io = sys.stdout, sys.stderr
        self._log = logging.root.handlers[:], logging.root.level
        self.output = io.StringIO()
        sys.stdout = sys.stderr = self.output
        # (as pip's isolation: the environment, then no site-packages of the target's or Pyodide's, only the standard
        # library's and this package's paths)
        sys.path[:] = self.paths + [p for p in self._path if "site-packages" not in p and "dist-packages" not in p]
        os.chdir(self.cwd)
        importlib.invalidate_caches()
        return self

    def __exit__(self, t, v, tb):
        import logging
        sys.stdout, sys.stderr = self._io
        logging.root.handlers[:], _ = self._log[0], logging.root.setLevel(self._log[1])
        os.chdir(self._cwd)
        sys.path[:] = self._path
        sys.argv[:] = self._argv
        for m in set(sys.modules) - self._mods:
            del sys.modules[m]
        importlib.invalidate_caches()
        if t is not None and not issubclass(t, BuildError):
            out = self.output.getvalue()
            hint = ("\n(it builds C extensions, which need a compiler for emscripten: webpod's pip has none)"
                    if "build_ext" in out or "extension" in out and "building '" in out else "")
            raise BuildError("its build backend failed: %s: %s%s%s" % (t.__name__, v, ("\n" + out.rstrip()) if out.strip() else "", hint)) from v


def _pinned(requires):
    import re
    return all(re.fullmatch(r"[A-Za-z0-9._-]+(\[[^\]]*\])?\s*===?\s*[^,;\s]+", r.strip()) for r in requires)


async def _environment(requires, install):
    """A build environment with requires installed (install(requirements, target): pip's): kept by their hash when
    they are all pinned (==), else made afresh, as pip's, so that what it resolves is today's. Made in a directory of
    its own and renamed into place, so that another pip's build does not see it half made."""
    if _pinned(requires):
        env = _cache("build-env", hashlib.sha256("\n".join(sorted(requires)).encode()).hexdigest()[:16])
        if os.path.exists(os.path.join(env, ".done")):
            return env
    else:
        env = os.path.join(tempfile.mkdtemp(prefix="webpod-pip-build-env-"), "env")
    part = env + ".part-%d" % os.getpid()
    shutil.rmtree(part, ignore_errors=True)
    os.makedirs(part)
    if requires:
        await install(requires, part)
    open(os.path.join(part, ".done"), "w").close()
    if os.path.isdir(env) and not os.path.exists(os.path.join(env, ".done")):
        shutil.rmtree(env, ignore_errors=True)  # (one left half made)
    try:
        os.rename(part, env)
    except OSError:
        # (another pip's, made meanwhile: that one)
        shutil.rmtree(part, ignore_errors=True)
        if not os.path.exists(os.path.join(env, ".done")):
            raise
    return env


def _backend(name):
    mod, _, attr = name.partition(":")
    obj = importlib.import_module(mod)
    for a in attr.split(".") if attr else []:
        obj = getattr(obj, a)
    return obj


async def build(src, out_dir, install, editable=False, say=None):
    """The wheel of the project at src (editable: PEP 660's), into out_dir: its path."""
    src = os.path.abspath(src)
    requires, backend_name, backend_path = build_system(src)
    env = await _environment(requires, install)
    os.makedirs(out_dir, exist_ok=True)
    paths = [os.path.join(src, p) for p in backend_path] + [env]
    with _Isolated(paths, src):
        try:
            backend = _backend(backend_name)
        except ImportError as e:
            raise BuildError("cannot import the build backend %s: %s" % (backend_name, e))
        hook = "get_requires_for_build_editable" if editable else "get_requires_for_build_wheel"
        more = getattr(backend, hook, None)
        extra = list(more({}) or []) if more else []
    if extra:
        env = await _environment(sorted(set(requires) | set(extra)), install)
        paths = [os.path.join(src, p) for p in backend_path] + [env]

    with _Isolated(paths, src):
        backend = _backend(backend_name)
        if editable:
            if not hasattr(backend, "build_editable"):
                raise BuildError("the build backend %s cannot make an editable install (no PEP 660 build_editable)" % backend_name)
            name = backend.build_editable(out_dir, {}, None)
        else:
            name = backend.build_wheel(out_dir, {}, None)
    path = os.path.join(out_dir, name)
    if say:
        say("  Building %s for %s (pyproject.toml) ... done" % ("editable" if editable else "wheel", name.split("-")[0]))
    tags = name[:-4].split("-")[-3:]
    if tags[1:] != ["none", "any"]:
        raise BuildError("%s builds a wheel for a platform (%s): its C extensions would need a compiler for emscripten, which webpod's pip has not got" % (os.path.basename(src), "-".join(tags)))
    return path


def tempdir():
    d = tempfile.mkdtemp(prefix="webpod-pip-build-")
    return d
