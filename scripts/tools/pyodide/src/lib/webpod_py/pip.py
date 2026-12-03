"""pip for Pyodide (pip, pip3, python -m pip): micropip's resolver and downloads (PyPI's wheels, and Pyodide's builds
of the packages in its lock from Pyodide's CDN for this version, sha256-checked), installed as pip installs them
into a real directory: the --target, the --prefix, the active virtual environment, else the user's site-packages
(~/.local: Pyodide's own site-packages is in memory). Wheels only: an sdist, a project directory or a binary wheel
of another platform is refused. Downloads are cached by their sha256 in ~/.cache/webpod-python/wheels."""
import asyncio
import base64
import csv
import hashlib
import io
import json
import os
import re
import shutil
import sys
import zipfile
from importlib.metadata import Distribution, PathDistribution

import webpod_js

from . import launchers
from .setup import VERSION, env_site, user_site, venv_cfg

CDN = "https://cdn.jsdelivr.net/pyodide/v%s/full/"
PIP_VERSION = "0.11.1"  # (micropip's)
STATE = ".webpod-pyodide.json"  # a site-packages' shared libraries of Pyodide's (loaded at start: setup.py)


class PipError(Exception):
    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


def canonical(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def say(o, *lines):
    if o.quiet <= 0:
        for line in lines:
            print(line)


def warn(text):
    print("WARNING: " + text, file=sys.stderr)


# --- where ---------------------------------------------------------------------------------------------------------

class Scheme:
    """Where an install goes: site (purelib and platlib), bin (scripts), data (the prefix), the environment (a venv
    directory or None) and where installed distributions are looked for."""

    def __init__(self, site, bin, data, env=None, paths=None, user=False):
        self.site, self.bin, self.data, self.env, self.user = site, bin, data, env, user
        self.paths = paths or [site]


def in_venv():
    return sys.prefix != sys.base_prefix and os.path.exists(os.path.join(sys.prefix, "pyvenv.cfg"))


def scheme_for(o, installing=True):
    if getattr(o, "target", None):
        t = os.path.abspath(o.target)
        return Scheme(t, os.path.join(t, "bin"), t)
    if getattr(o, "prefix", None):
        p = os.path.abspath(o.prefix)
        return Scheme(env_site(p), os.path.join(p, "bin"), p)
    if in_venv():
        if getattr(o, "user", False):
            raise PipError("Can not perform a '--user' install. User site-packages are not visible in this virtualenv.")
        paths = [env_site(sys.prefix)]
        if venv_cfg(sys.prefix).get("include-system-site-packages", "false").lower() == "true":
            paths.append(user_site())
        return Scheme(paths[0], os.path.join(sys.prefix, "bin"), sys.prefix, env=sys.prefix, paths=paths)
    home = os.path.join(os.path.expanduser("~"), ".local")
    return Scheme(user_site(), os.path.join(home, "bin"), home, paths=[user_site()], user=True)


def inactive_venv_hint():
    """A .venv (pyvenv.cfg) in the working directory or above that is not active: pip does not use it by itself."""
    d = os.getcwd()
    while True:
        for name in (".venv", "venv"):
            v = os.path.join(d, name)
            if os.path.isfile(os.path.join(v, "pyvenv.cfg")):
                return v
        up = os.path.dirname(d)
        if up == d:
            return None
        d = up


# --- installed distributions ---------------------------------------------------------------------------------------

def installed(paths):
    """{canonical name: PathDistribution} of the dist-info directories in paths (the first one wins)."""
    out = {}
    for p in paths:
        try:
            names = sorted(os.listdir(p))
        except OSError:
            continue
        for n in names:
            if n.endswith(".dist-info") and os.path.isdir(os.path.join(p, n)):
                d = PathDistribution(__import__("pathlib").Path(p, n))
                name = d.metadata["Name"] if d.metadata else None
                if name and canonical(name) not in out:
                    out[canonical(name)] = d
    return out


def dist_dir(d):
    return str(d._path)


def dist_site(d):
    return os.path.dirname(dist_dir(d))


def remove_dist(d, scheme, o, quiet_found=False):
    """pip uninstall of one distribution: the files of its RECORD (and the dist-info), the directories left empty."""
    name, version = d.metadata["Name"], d.version
    say(o, "Found existing installation: %s %s" % (name, version)) if not quiet_found else None
    site = dist_site(d)
    files = set()
    try:
        rows = list(csv.reader(io.StringIO(d.read_text("RECORD") or "")))
    except Exception:
        rows = []
    for row in rows:
        if row:
            files.add(os.path.normpath(os.path.join(site, row[0])))
    base = dist_dir(d)
    for f in os.listdir(base):
        files.add(os.path.join(base, f))
    dirs = set()
    for f in sorted(files):
        if f.endswith(".py"):
            # (its bytecode)
            c = os.path.join(os.path.dirname(f), "__pycache__")
            stem = os.path.basename(f)[:-3]
            if os.path.isdir(c):
                for x in os.listdir(c):
                    if x.startswith(stem + "."):
                        try:
                            os.unlink(os.path.join(c, x))
                        except OSError:
                            pass
        try:
            os.unlink(f)
        except OSError:
            pass
        dirs.add(os.path.dirname(f))
    # Empty directories, deepest first, inside the site (or the scheme's other directories).
    roots = [os.path.normpath(r) for r in (site, scheme.bin, scheme.data)]
    for dd in sorted(dirs, key=len, reverse=True):
        while dd and not any(dd == r for r in roots) and any(dd.startswith(r + os.sep) for r in roots):
            pc = os.path.join(dd, "__pycache__")
            if os.path.isdir(pc) and not os.listdir(pc):
                os.rmdir(pc)
            try:
                os.rmdir(dd)
            except OSError:
                break
            dd = os.path.dirname(dd)
    try:
        os.rmdir(base)
    except OSError:
        shutil.rmtree(base, ignore_errors=True)
    state_drop(site, canonical(name))
    return name, version


# --- a site-packages' state (Pyodide's shared libraries) -------------------------------------------------------------

def state_load(site):
    try:
        with open(os.path.join(site, STATE)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def state_save(site, st):
    p = os.path.join(site, STATE)
    if not st.get("dynlibs"):
        if os.path.exists(p):
            os.unlink(p)
        return
    with open(p, "w") as f:
        json.dump(st, f, indent=1, sort_keys=True)


def state_drop(site, name):
    st = state_load(site)
    libs = st.get("dynlibs", {})
    for lib in list(libs):
        libs[lib] = [x for x in libs[lib] if x != name]
        if not libs[lib]:
            del libs[lib]
    state_save(site, st)


# --- requirements --------------------------------------------------------------------------------------------------

class Reqs:
    def __init__(self):
        self.items = []  # requirement strings (or emfs: / https: wheel URLs)
        self.constraints = []
        self.hashes = {}  # canonical name: {sha256}
        self.index_url = None
        self.extra_index_urls = []
        self.find_links = []
        self.pre = False
        self.top = set()  # canonical names asked for
        self.builds = []  # (a project directory, an sdist's path or URL, editable): built by build.py


def _req_name(r):
    m = re.match(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)", r)
    return canonical(m.group(1)) if m else None


def add_requirement(reqs, text, base_dir, hashes=()):
    text = text.strip()
    if not text:
        return
    path = text if os.path.isabs(text) else os.path.join(base_dir, text)
    if text.endswith(".whl") and "://" not in text:
        if not os.path.isfile(path):
            raise PipError("Could not install requirement %s: [Errno 2] No such file or directory: %r" % (text, os.path.abspath(path)))
        name = canonical(os.path.basename(text).split("-")[0])
        reqs.items.append("emfs:" + os.path.abspath(path))
        reqs.top.add(name)
    elif " @ file://" in text or text.startswith("file://"):
        add_requirement(reqs, text.split("file://", 1)[1], base_dir, hashes)
    elif "://" in text and " @ " not in text and not text.split("#")[0].endswith(".whl"):
        if text.startswith(("git+", "hg+", "svn+", "bzr+")):
            raise PipError("Cannot install %s: webpod's pip does not install from version control yet (clone it, then pip install the directory)" % text)
        reqs.builds.append((text, False))
    elif "/" in text.split(";")[0] or text.startswith(".") or (text.endswith((".tar.gz", ".zip", ".tar.bz2")) and os.path.exists(path)):
        # (as pip: a path has a separator or starts with a dot; a bare name is a project's, even if a directory has it)
        if not os.path.exists(path):
            raise PipError("ERROR: Invalid requirement: %r: It looks like a path. File %r does not exist." % (text, text))
        reqs.builds.append((os.path.abspath(path), False))
    else:
        reqs.items.append(text)
        n = _req_name(text)
        if n:
            reqs.top.add(n)
            if hashes:
                reqs.hashes.setdefault(n, set()).update(hashes)


def read_requirements(reqs, file, constraint=False, seen=None):
    seen = seen or set()
    file = os.path.abspath(file)
    if file in seen:
        return
    seen.add(file)
    try:
        with open(file, encoding="utf-8") as f:
            text = f.read()
    except OSError as e:
        raise PipError("Could not open requirements file: [Errno %d] %s: %r" % (2 if e.errno == 44 else e.errno, e.strerror, file))
    base = os.path.dirname(file)
    lines = re.sub(r"\\\n", " ", text).splitlines()
    for raw in lines:
        line = re.sub(r"(^|\s)#.*$", "", raw).strip()
        if not line:
            continue
        parts = line.split()
        if parts[0] in ("-r", "--requirement", "-c", "--constraint") and len(parts) > 1:
            read_requirements(reqs, os.path.join(base, parts[1]), constraint=parts[0] in ("-c", "--constraint"), seen=seen)
            continue
        if parts[0].startswith(("-r", "--requirement=")) and parts[0] not in ("-r",):
            v = parts[0].split("=", 1)[1] if "=" in parts[0] else parts[0][2:]
            read_requirements(reqs, os.path.join(base, v), seen=seen)
            continue
        if parts[0] in ("-i", "--index-url") and len(parts) > 1:
            reqs.index_url = parts[1]
            continue
        if parts[0].startswith("--index-url="):
            reqs.index_url = parts[0].split("=", 1)[1]
            continue
        if parts[0] == "--extra-index-url" and len(parts) > 1:
            reqs.extra_index_urls.append(parts[1])
            continue
        if parts[0] in ("-f", "--find-links") and len(parts) > 1:
            reqs.find_links.append(os.path.join(base, parts[1]))
            continue
        if parts[0] == "--pre":
            reqs.pre = True
            continue
        if parts[0] in ("-e", "--editable") and len(parts) > 1:
            reqs.builds.append((os.path.abspath(os.path.join(base, parts[1])), True))
            continue
        if parts[0].startswith("-"):
            continue  # (--no-binary, --only-binary, --prefer-binary, --trusted-host ...)
        hashes = [h.split(":", 1)[1] for h in re.findall(r"--hash[=\s]+(\S+)", line) if h.startswith("sha256:")]
        spec = re.sub(r"\s--\S+(?:[=\s]+\S+)?", "", " " + line).strip()
        if constraint:
            reqs.constraints.append(spec)
        else:
            add_requirement(reqs, spec, base, hashes)


# --- micropip, as pip ----------------------------------------------------------------------------------------------

def cache_dir():
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "webpod-python", "wheels")


class _Ctx:
    """What a transaction (resolve()'s) resolves for: pip's options, the scheme's installed distributions, the
    requirements' hashes and find-links; its Pyodide shared libraries as it finds them."""

    def __init__(self, o, scheme, reqs):
        self.o, self.scheme, self.reqs = o, scheme, reqs
        self.have = installed(scheme.paths)
        self.upgrade = set(reqs.top) if o.upgrade else set()
        self.dynlibs = {}


_NO_CACHE = [False]
_PATCHED = []


def _patch_micropip():
    """micropip's Transaction as pip resolves (each transaction's _Ctx is its _wp): the installed distributions of the
    scheme's paths (not Pyodide's own site-packages in memory), Pyodide's lock packages as wheels from its CDN
    (installed as files, not loaded into this process), find-links' wheels, an sdist built (build.py) when the index
    has no wheel for the requirement, downloads cached by sha256."""
    from micropip import transaction as T
    from micropip import wheelinfo as W
    from micropip._compat import compatibility_layer as compat
    if _PATCHED:
        return T, compat
    _PATCHED.append(1)
    lock = compat.lockfile_packages
    cdn = CDN % webpod_js.pyodide_version

    def check_version_satisfied(self, req, *, allow_reinstall=False):
        x = self._wp
        name = canonical(req.name)
        ver = None
        d = x.have.get(name)
        if d is not None:
            ver = d.version
        if name in self.locked:
            ver = self.locked[name].version
        if not ver:
            return False, ""
        if name in self.locked:
            return req.specifier.contains(ver, prereleases=True), ver
        if x.o.force_reinstall or name in x.upgrade:
            return False, ""
        if req.specifier.contains(ver, prereleases=True):
            return True, ver
        return False, ""

    async def from_lock(self, req):
        x = self._wp
        p = lock.get(req.name) or lock.get(canonical(req.name))
        if not p or not req.specifier.contains(p["version"], prereleases=True) or p.get("package_type") != "package":
            return False
        # (a requirement with hashes takes its files from the index, whose hashes they are, unless the lock's matches)
        allowed = x.reqs.hashes.get(canonical(req.name))
        if (allowed or x.o.require_hashes) and p["sha256"] not in (allowed or ()):
            return False
        wheel = W.WheelInfo.from_url(cdn + p["file_name"])
        wheel.sha256 = p["sha256"]
        libs = [d for d in p.get("depends", []) if lock.get(d, {}).get("package_type") == "shared_library"]
        if libs:
            x.dynlibs[canonical(wheel.name)] = libs
        await self.add_wheel(wheel, req.extras, specifier=str(req.specifier))
        return True

    async def from_find_links(self, req):
        best = None
        for d in self._wp.reqs.find_links:
            try:
                names = os.listdir(d)
            except OSError:
                continue
            for n in names:
                if not n.endswith(".whl"):
                    continue
                try:
                    w = W.WheelInfo.from_url("emfs:" + os.path.abspath(os.path.join(d, n)))
                except Exception:
                    continue
                if canonical(w.name) == canonical(req.name) and req.specifier.contains(w.version, prereleases=True) and w.best_tag_index is not None:
                    if best is None or w.version > best.version:
                        best = w
        if best is None:
            return False
        await self.add_wheel(best, req.extras, specifier=str(req.specifier))
        return True

    orig_index = T.Transaction._add_requirement_from_package_index

    async def from_index(self, req):
        x = self._wp
        if x.reqs.find_links and await from_find_links(self, req):
            return
        if x.o.no_index:
            raise ValueError("no index")
        try:
            await orig_index(self, req)
        except ValueError as e:
            if "Can't find a pure Python 3 wheel" not in str(e):
                raise
            # Only an sdist (or other platforms' wheels): the newest sdist that satisfies it, built.
            built = await _build_sdist(x, req, self.index_urls)
            if built is None:
                raise
            w = W.WheelInfo.from_url("emfs:" + built[0])
            w._webpod_sdist_sha256 = built[1]
            await self.add_wheel(w, req.extras, specifier=str(req.specifier))

    T.Transaction.check_version_satisfied = check_version_satisfied
    T.Transaction._add_requirement_from_pyodide_lock = from_lock
    T.Transaction._add_requirement_from_package_index = from_index

    orig_fetch = W.WheelInfo._fetch_bytes

    async def fetch(self, url, kwargs, compat_layer):
        if url != self.url or not self.sha256 or _NO_CACHE[0]:
            return await orig_fetch(self, url, kwargs, compat_layer)
        return await _cached(self.sha256, ".whl", lambda: orig_fetch(self, url, kwargs, compat_layer))

    W.WheelInfo._fetch_bytes = fetch

    # (micropip takes any answer's body as the file: a CDN's 502 page ended in BadZipFile's traceback)
    orig_bytes = compat.fetch_bytes

    async def fetch_bytes(url, kwargs):
        if not url.startswith(("http://", "https://")):
            return await orig_bytes(url, kwargs)
        from pyodide.http import pyfetch
        try:
            r = await pyfetch(url, **kwargs)
        except Exception as e:
            raise _HTTPError("Could not connect to %s: %s" % (url.split("/")[2], e)) from None
        if not r.ok:
            raise _HTTPError("HTTP error %d while getting %s" % (r.status, url))
        return await r.bytes()

    compat.fetch_bytes = staticmethod(fetch_bytes)

    # (an index micropip cannot reach is one without the package: "from versions: none", as pip says too, after its
    # warning that it could not connect)
    async def fetch_string_and_headers(url, kwargs):
        from pyodide.http import pyfetch
        try:
            r = await pyfetch(url, **kwargs)
        except Exception as e:
            print("WARNING: Could not connect to %s: %s: %s" % (url.split("/")[2], e, re.sub(r"(?<!:)//+", "/", url)), file=sys.stderr)
            raise
        r.raise_for_status()
        return await r.string(), r.headers

    compat.fetch_string_and_headers = staticmethod(fetch_string_and_headers)
    return T, compat


class _HTTPError(Exception):
    """A download's failure as pip says it (an HTTP status, no connection); not an OSError, which micropip's
    _fetch_bytes says is CORS's."""


async def _cached(sha256, ext, get):
    """A download by its sha256: from the cache, else get()'s (checked) into it."""
    f = os.path.join(cache_dir(), sha256 + ext)
    try:
        with open(f, "rb") as fh:
            data = fh.read()
        if hashlib.sha256(data).hexdigest() == sha256:
            return data
    except OSError:
        pass
    data = await get()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise PipError("ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE INDEX: expected sha256 %s" % sha256)
    try:
        os.makedirs(os.path.dirname(f), exist_ok=True)
        with open(f + ".tmp", "wb") as fh:
            fh.write(data)
        os.replace(f + ".tmp", f)
    except OSError:
        pass
    return data


# --- building (build.py) -------------------------------------------------------------------------------------------

def _builder(x):
    """build.py's install(requirements, target): a build environment's packages, by this pip."""
    async def install(requirements, target):
        # (no hash checking for a build's requirements: pip's build isolation does none)
        o2 = argparse_namespace(x.o, target=target, reqs=list(requirements), requirement=None, constraint=None,
                                editable=None, quiet=x.o.quiet + 2, upgrade=False, force_reinstall=False,
                                no_deps=False, dry_run=False, no_warn_script_location=True, user=False, prefix=None,
                                require_hashes=False)
        await cmd_install(o2)
    return install


def argparse_namespace(o, **kw):
    import argparse
    n = argparse.Namespace(**vars(o))
    for k, v in kw.items():
        setattr(n, k, v)
    return n


async def _build_sdist(x, req, index_urls):
    """The newest sdist of req's on the index (its simple JSON API: PyPI's), downloaded (sha256-checked, cached) and
    built into a wheel: its path, or None when there is none."""
    from micropip._vendored.packaging.src.packaging.version import InvalidVersion, Version
    from pyodide.http import pyfetch
    name = canonical(req.name)
    found = []
    for base in index_urls:
        url = "https://pypi.org/simple/%s/" % name if "{package_name}" in base or "pypi.org/pypi" in base else base.rstrip("/") + "/" + name + "/"
        try:
            r = await pyfetch(url, headers={"Accept": "application/vnd.pypi.simple.v1+json"})
            if not r.ok:
                continue
            files = (await r.json()).get("files", [])
        except Exception:
            continue
        for f in files:
            fn = f.get("filename", "")
            m = re.match(r"(.+)-([^-]+)\.(tar\.gz|zip)$", fn)
            if not m or canonical(m.group(1)) != name or f.get("yanked"):
                continue
            try:
                v = Version(m.group(2))
            except InvalidVersion:
                continue
            if req.specifier.contains(v, prereleases=x.o.pre or None):
                found.append((v, f))
        if found:
            break
    if not found:
        return None
    v, f = max(found, key=lambda t: t[0])
    sha = (f.get("hashes") or {}).get("sha256")
    say(x.o, "Collecting %s (an sdist: %s)" % (req, f["filename"]))

    async def get():
        r = await pyfetch(f["url"])
        return await r.bytes()

    data = await _cached(sha, "." + f["filename"].split(".", 1)[1], get) if sha else await get()
    # (the sdist's hash is the one a requirement's --hash names: check_hashes)
    return await _build_path(x, data, f["filename"]), hashlib.sha256(data).hexdigest()


async def _build_path(x, data, filename):
    from . import build
    tmp = build.tempdir()
    archive = os.path.join(tmp, filename)
    with open(archive, "wb") as fh:
        fh.write(data)
    src = build.unpack(archive, os.path.join(tmp, "src"))
    try:
        return await build.build(src, os.path.join(tmp, "dist"), _builder(x), say=lambda m: say(x.o, m))
    except build.BuildError as e:
        raise PipError("ERROR: cannot build %s: %s" % (filename, e))


def _index_urls(o, reqs):
    from micropip import package_index
    index = o.index_url or reqs.index_url or os.environ.get("PIP_INDEX_URL")
    extra = list(o.extra_index_url or []) + reqs.extra_index_urls + (os.environ.get("PIP_EXTRA_INDEX_URL", "").split() if not o.extra_index_url else [])
    if not index and not extra:
        return package_index.DEFAULT_INDEX_URLS
    if index and index.rstrip("/") in ("https://pypi.org/simple", "https://pypi.python.org/simple"):
        index = None
    return ([index] if index else package_index.DEFAULT_INDEX_URLS) + extra


def _not_found(e, reqs):
    m = str(e)
    if "Can't find a pure Python 3 wheel" in m:
        name = re.search(r"for:? '([^']+)'", m)
        n = name.group(1) if name else "the requirement"
        return ("ERROR: Could not find a version of %s with a wheel for Pyodide (CPython %s on emscripten): only source "
                "distributions, or binary wheels for other platforms, which webpod's pip cannot install" % (n, VERSION))
    if "Can't fetch metadata" in m or "no index" in m or "Not Found" in m or "404" in m:
        name = re.search(r"for '([^']+)'", m)
        n = name.group(1) if name else "the requirement"
        return "ERROR: Could not find a version that satisfies the requirement %s (from versions: none)\nERROR: No matching distribution found for %s" % (n, n)
    return "ERROR: " + m.strip()


async def resolve(o, scheme, reqs):
    from micropip._vendored.packaging.src.packaging.markers import default_environment
    T, compat = _patch_micropip()
    x = _Ctx(o, scheme, reqs)
    _NO_CACHE[0] = bool(o.no_cache_dir)
    o._dynlibs = x.dynlibs
    tr = T.Transaction(
        _compat_layer=compat, ctx=default_environment(), ctx_extras=[], keep_going=False, deps=not o.no_deps,
        pre=o.pre or reqs.pre, fetch_kwargs={}, index_urls=_index_urls(o, reqs), verbose=None,
        constraints=reqs.constraints, reinstall=True,
    )
    tr._wp = x
    try:
        await tr.gather_requirements(reqs.items)
    except ValueError as e:
        raise PipError(_not_found(e, reqs))
    except _HTTPError as e:
        raise PipError("ERROR: %s" % e)
    except OSError as e:
        raise PipError("ERROR: Could not download a package (%s): it needs the network" % e)
    for w in tr.wheels:
        try:
            w._data or await w.download({}, compat)
        except (OSError, _HTTPError) as e:
            raise PipError("ERROR: %s" % e)
    return tr.wheels, x.have


def check_hashes(o, reqs, wheels):
    need = o.require_hashes or bool(reqs.hashes)
    if not need:
        return
    for w in wheels:
        allowed = reqs.hashes.get(canonical(w.name))
        got = getattr(w, "_webpod_sdist_sha256", None) or hashlib.sha256(w._data).hexdigest()
        if not allowed:
            raise PipError("ERROR: In --require-hashes mode, all requirements must have their versions pinned with ==. These do not:\n    %s==%s --hash=sha256:%s" % (w.name, w.version, got))
        if got not in allowed:
            raise PipError("ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE.\n    %s from %s:\n        Expected sha256 %s\n             Got        %s" % (w.name, w.url, "\n             or         ".join(sorted(allowed)), got))


# --- installing a wheel ---------------------------------------------------------------------------------------------

def _record_hash(data):
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()


def install_wheel(w, scheme, requested, direct_url=None):
    """A wheel's files into the scheme (PEP 427: <name>.data/ by its scheme), its RECORD rewritten, its console
    scripts as node launchers."""
    site = scheme.site
    os.makedirs(site, exist_ok=True)
    zf = zipfile.ZipFile(io.BytesIO(w._data))
    names = zf.namelist()
    info = next((n.split("/")[0] for n in names if n.split("/")[0].endswith(".dist-info") and n.endswith("/METADATA")), None)
    if info is None:
        raise PipError("ERROR: %s is not a wheel (no .dist-info/METADATA)" % w.filename)
    data_dir = info[: -len(".dist-info")] + ".data"
    dests = {"purelib": site, "platlib": site, "scripts": scheme.bin, "data": scheme.data,
             "headers": os.path.join(scheme.data, "include", "site", "python" + VERSION, w.name)}
    record = []
    rel = lambda p: os.path.relpath(p, site)
    for n in names:
        if n.endswith("/"):
            continue
        if n.startswith(data_dir + "/"):
            kind, _, rest = n[len(data_dir) + 1:].partition("/")
            dest = os.path.join(dests.get(kind, site), rest)
        else:
            dest = os.path.join(site, n)
        dest = os.path.normpath(dest)
        if not dest.startswith(os.path.normpath(scheme.data) + os.sep) and not dest.startswith(os.path.normpath(site) + os.sep):
            raise PipError("ERROR: %s has a file outside its directories: %s" % (w.filename, n))
        if n == info + "/RECORD":
            continue
        body = zf.read(n)
        if n.startswith(data_dir + "/scripts/") and body.startswith(b"#!python"):
            body = b"#!" + os.path.join(scheme.bin, "python").encode() + body[len(b"#!python"):]
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(body)
        mode = (zf.getinfo(n).external_attr >> 16) & 0o777
        if mode & 0o111 or n.startswith(data_dir + "/scripts/"):
            os.chmod(dest, 0o755)
        record.append((rel(dest), _record_hash(body), str(len(body))))
    dist_info = os.path.join(site, info)
    extra = {"INSTALLER": b"pip\n"}
    if requested:
        extra["REQUESTED"] = b""
    if direct_url:
        extra["direct_url.json"] = json.dumps(direct_url, sort_keys=True).encode()
    for k, v in extra.items():
        with open(os.path.join(dist_info, k), "wb") as f:
            f.write(v)
        record.append((rel(os.path.join(dist_info, k)), _record_hash(v), str(len(v))))
    # Console scripts: entry_points.txt's console_scripts and gui_scripts.
    ep = os.path.join(dist_info, "entry_points.txt")
    scripts = []
    if os.path.exists(ep):
        import configparser
        cp = configparser.ConfigParser(delimiters=("=",), interpolation=None)
        cp.optionxform = str
        cp.read(ep, encoding="utf-8")
        for section in ("console_scripts", "gui_scripts"):
            if cp.has_section(section):
                for name, entry in cp.items(section):
                    entry = re.sub(r"\s*\[.*\]\s*$", "", entry.strip()).replace(" ", "")
                    p = os.path.join(scheme.bin, name)
                    launchers.write_script(p, entry, scheme.env)
                    with open(p, "rb") as f:
                        b = f.read()
                    record.append((rel(p), _record_hash(b), str(len(b))))
                    scripts.append(name)
    # Bytecode, as pip compiles it (warnings of the compiler not shown: a module's SyntaxWarning at its first import)
    import importlib.util
    import py_compile
    import warnings
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for row in list(record):
            p = os.path.join(site, row[0])
            if p.endswith(".py") and os.path.normpath(p).startswith(os.path.normpath(site) + os.sep):
                try:
                    c = py_compile.compile(p, cfile=importlib.util.cache_from_source(p), doraise=True, quiet=2)
                except (py_compile.PyCompileError, OSError, ValueError):
                    continue
                if c:
                    record.append((rel(c), "", ""))
    record.append((rel(os.path.join(dist_info, "RECORD")), "", ""))
    with open(os.path.join(dist_info, "RECORD"), "w", newline="") as f:
        csv.writer(f, lineterminator="\n").writerows(record)
    return scripts


def _on_path(d):
    return any(os.path.normpath(p) == os.path.normpath(d) for p in os.environ.get("PATH", "").split(os.pathsep) if p)


# --- commands ------------------------------------------------------------------------------------------------------

async def cmd_install(o):
    scheme = scheme_for(o)
    if scheme.user and not o.user and o.quiet <= 0:
        print("Defaulting to user installation because normal site-packages is not writeable")
        hint = inactive_venv_hint()
        if hint:
            print("note: %s is a virtual environment that is not active: . %s/bin/activate (or %s/bin/pip) installs into it" % (hint, hint, hint), file=sys.stderr)
    reqs = Reqs()
    reqs.find_links = [os.path.abspath(f) for f in (o.find_links or [])]
    for r in o.requirement or []:
        read_requirements(reqs, r)
    for c in o.constraint or []:
        read_requirements(reqs, c, constraint=True)
    for e in o.editable or []:
        reqs.builds.append((os.path.abspath(e) if "://" not in e else e, True))
    for r in o.reqs:
        add_requirement(reqs, r, os.getcwd())
    direct = await _builds(o, scheme, reqs)
    if not reqs.items:
        raise PipError("ERROR: You must give at least one requirement to install (see \"pip help install\")")
    wheels, have = await resolve(o, scheme, reqs)
    check_hashes(o, reqs, wheels)
    if o.dry_run:
        say(o, "Would install " + " ".join("%s-%s" % (w.name, w.version) for w in wheels))
        return 0
    if wheels:
        say(o, "Installing collected packages: " + ", ".join(w.name for w in wheels))
    done = []
    warn_scripts = []
    st = state_load(scheme.site)
    for w in wheels:
        old = have.get(canonical(w.name))
        if old is not None and os.path.normpath(dist_site(old)) == os.path.normpath(scheme.site):
            say(o, "  Attempting uninstall: %s" % old.metadata["Name"])
            o.quiet += 1
            name, ver = remove_dist(old, scheme, o, quiet_found=False)
            o.quiet -= 1
            say(o, "    Found existing installation: %s %s" % (name, ver), "    Uninstalling %s-%s:" % (name, ver), "      Successfully uninstalled %s-%s" % (name, ver))
        scripts = install_wheel(w, scheme, canonical(w.name) in reqs.top, direct.get(canonical(w.name)))
        libs = o._dynlibs.get(canonical(w.name))
        if libs:
            st = state_load(scheme.site)
            for lib in libs:
                st.setdefault("dynlibs", {}).setdefault(lib, [])
                if canonical(w.name) not in st["dynlibs"][lib]:
                    st["dynlibs"][lib].append(canonical(w.name))
            state_save(scheme.site, st)
        if scripts and not _on_path(scheme.bin) and not o.target and not scheme.env:
            warn_scripts += scripts
        done.append("%s-%s" % (w.name, w.version))
    import importlib
    importlib.invalidate_caches()
    if warn_scripts and not o.no_warn_script_location:
        s = warn_scripts
        warn(("The script %s is" % s[0] if len(s) == 1 else "The scripts %s are" % ", ".join(s)) + " installed in '%s' which is not on PATH.\n  Consider adding this directory to PATH or, if you prefer to suppress this warning, use --no-warn-script-location." % scheme.bin)
    if done:
        say(o, "Successfully installed " + " ".join(done))
    return 0


async def _builds(o, scheme, reqs):
    """The projects and sdists asked for, built into wheels that the transaction installs: {canonical name: their
    direct_url.json (PEP 610: a directory, editable or not, or an archive)}."""
    from . import build
    direct = {}
    x = _Ctx(o, scheme, reqs)
    for where, editable in reqs.builds:
        if "://" in where:
            from pyodide.http import pyfetch
            say(o, "Collecting %s" % where)
            r = await pyfetch(where)
            if not r.ok:
                raise PipError("ERROR: Could not download %s: HTTP %d" % (where, r.status))
            data = await r.bytes()
            path = await _build_path(x, data, where.rsplit("/", 1)[-1].split("#")[0])
            info = {"url": where, "archive_info": {"hashes": {"sha256": hashlib.sha256(data).hexdigest()}}}
        elif os.path.isdir(where):
            say(o, ("Obtaining file://%s" if editable else "Processing %s") % where)
            try:
                path = await build.build(where, os.path.join(build.tempdir(), "dist"), _builder(x), editable=editable, say=lambda m: say(o, m))
            except build.BuildError as e:
                raise PipError("ERROR: cannot build %s: %s" % (where, e))
            info = {"url": "file://" + where, "dir_info": {"editable": True} if editable else {}}
        else:
            if editable:
                raise PipError("ERROR: %s is not a directory: an editable install is of a project's directory" % where)
            say(o, "Processing %s" % where)
            with open(where, "rb") as fh:
                data = fh.read()
            path = await _build_path(x, data, os.path.basename(where))
            info = {"url": "file://" + where, "archive_info": {"hashes": {"sha256": hashlib.sha256(data).hexdigest()}}}
        name = canonical(os.path.basename(path).split("-")[0])
        reqs.items.append("emfs:" + path)
        reqs.top.add(name)
        direct[name] = info
    return direct


async def cmd_download(o):
    reqs = Reqs()
    for r in o.requirement or []:
        read_requirements(reqs, r)
    for r in o.reqs:
        add_requirement(reqs, r, os.getcwd())
    scheme = Scheme(os.path.abspath(o.dest), "", "", paths=[])
    wheels, _ = await resolve(o, scheme, reqs)
    os.makedirs(o.dest, exist_ok=True)
    for w in wheels:
        p = os.path.join(o.dest, w.filename)
        with open(p, "wb") as f:
            f.write(w._data)
        say(o, "Saved %s" % (os.path.relpath(p) if not os.path.isabs(o.dest) else p))
    if wheels:
        say(o, "Successfully downloaded " + " ".join(w.name for w in wheels))
    return 0


def cmd_uninstall(o):
    scheme = scheme_for(o, installing=False)
    names = list(o.reqs)
    for r in o.requirement or []:
        reqs = Reqs()
        read_requirements(reqs, r)
        names += reqs.items
    if not names:
        raise PipError("ERROR: You must give at least one requirement to uninstall (see \"pip help uninstall\")")
    have = installed(scheme.paths)
    for n in names:
        key = _req_name(n)
        d = have.get(key)
        if d is None:
            warn("Skipping %s as it is not installed." % n)
            continue
        say(o, "Found existing installation: %s %s" % (d.metadata["Name"], d.version))
        if not o.yes:
            sys.stdout.write("Proceed (Y/n)? ")
            sys.stdout.flush()
            a = sys.stdin.readline().strip().lower()
            if a not in ("", "y", "yes"):
                continue
        say(o, "Uninstalling %s-%s:" % (d.metadata["Name"], d.version))
        o.quiet += 1
        name, ver = remove_dist(d, scheme, o, quiet_found=True)
        o.quiet -= 1
        say(o, "  Successfully uninstalled %s-%s" % (name, ver))
    return 0


SKIP = {"pip", "setuptools", "wheel", "distribute"}


def _listed(o):
    scheme = scheme_for(o, installing=False)
    paths = scheme.paths if not getattr(o, "path", None) else [os.path.abspath(p) for p in o.path]
    if getattr(o, "user", False) and not in_venv():
        paths = [user_site()]
    return sorted(installed(paths).values(), key=lambda d: canonical(d.metadata["Name"]))


def cmd_list(o):
    dists = [d for d in _listed(o) if canonical(d.metadata["Name"]) not in set(map(canonical, o.exclude or []))]
    rows = [(d.metadata["Name"], d.version) for d in dists]
    if o.format == "freeze":
        for n, v in rows:
            print("%s==%s" % (n, v))
    elif o.format == "json":
        print(json.dumps([{"name": n, "version": v} for n, v in rows]))
    else:
        if not rows:
            return 0
        w0 = max(len("Package"), *(len(n) for n, _ in rows))
        w1 = max(len("Version"), *(len(v) for _, v in rows))
        print(("%-*s %s" % (w0, "Package", "Version")).rstrip())
        print("%s %s" % ("-" * w0, "-" * w1))
        for n, v in rows:
            print(("%-*s %s" % (w0, n, v)).rstrip())
    return 0


def _direct(d):
    try:
        return json.loads(d.read_text("direct_url.json") or "null")
    except ValueError:
        return None


def cmd_freeze(o):
    for d in _listed(o):
        n = d.metadata["Name"]
        if not (o.all or canonical(n) not in SKIP) or canonical(n) in set(map(canonical, o.exclude or [])):
            continue
        u = _direct(d)
        if u and u.get("dir_info", {}).get("editable"):
            print("# Editable install with no version control (%s==%s)" % (n, d.version))
            print("-e " + u["url"][len("file://"):] if u["url"].startswith("file://") else "-e " + u["url"])
        elif u and u.get("url"):
            print("%s @ %s" % (n, u["url"]))
        else:
            print("%s==%s" % (n, d.version))
    return 0


def cmd_show(o):
    scheme = scheme_for(o, installing=False)
    have = installed(scheme.paths)
    found = False
    out = []
    for n in o.reqs:
        d = have.get(canonical(n))
        if d is None:
            continue
        found = True
        m = d.metadata
        requires = sorted({_req_name(r) and re.match(r"[A-Za-z0-9._-]+", r).group(0) for r in (d.requires or []) if "extra ==" not in r})
        req_by = sorted(x.metadata["Name"] for x in have.values() if any(_req_name(r) == canonical(m["Name"]) and "extra ==" not in r for r in (x.requires or [])))
        home = m.get("Home-page") or ""
        if not home:
            for u in m.get_all("Project-URL") or []:
                k, _, v = u.partition(",")
                if k.strip().lower() in ("homepage", "home", "home-page"):
                    home = v.strip()
        lines = ["Name: " + m["Name"], "Version: " + d.version, "Summary: " + (m.get("Summary") or ""), "Home-page: " + home,
                 "Author: " + (m.get("Author") or ""), "Author-email: " + (m.get("Author-email") or ""),
                 "License: " + (m.get("License") or m.get("License-Expression") or ""), "Location: " + dist_site(d),
                 "Requires: " + ", ".join(requires), "Required-by: " + ", ".join(req_by)]
        if o.files:
            lines.append("Files:")
            for row in csv.reader(io.StringIO(d.read_text("RECORD") or "")):
                if row:
                    lines.append("  " + row[0])
        out.append("\n".join(lines))
    if out:
        print("\n---\n".join(out))
    if not found:
        warn("Package(s) not found: " + ", ".join(o.reqs))
        return 1
    return 0


def parser():
    import argparse

    class P(argparse.ArgumentParser):
        def error(self, message):
            print(self.format_usage().rstrip() + "\n\nno such option: " + message if "unrecognized" in message else "ERROR: " + message, file=sys.stderr)
            sys.exit(2)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("-q", "--quiet", action="count", default=0)
    common.add_argument("-v", "--verbose", action="count", default=0)
    for f in ("--disable-pip-version-check", "--no-color", "--no-input", "--isolated", "--require-virtualenv", "--no-python-version-warning"):
        common.add_argument(f, action="store_true")
    common.add_argument("--no-cache-dir", action="store_true")
    for f in ("--cache-dir", "--root-user-action", "--progress-bar", "--timeout", "--retries", "--proxy", "--log", "--trusted-host", "--python"):
        common.add_argument(f)
    p = P(prog="pip", add_help=False, parents=[common])
    p.add_argument("-V", "--version", action="store_true")
    p.add_argument("-h", "--help", action="store_true")
    sub = p.add_subparsers(dest="cmd")

    def resolver(s):
        s.add_argument("-r", "--requirement", action="append")
        s.add_argument("-c", "--constraint", action="append")
        s.add_argument("--no-deps", action="store_true")
        s.add_argument("--pre", action="store_true")
        s.add_argument("-i", "--index-url")
        s.add_argument("--extra-index-url", action="append")
        s.add_argument("--no-index", action="store_true")
        s.add_argument("-f", "--find-links", action="append")
        s.add_argument("--require-hashes", action="store_true")
        for f in ("--only-binary", "--no-binary", "--platform", "--implementation", "--abi", "--python-version", "--upgrade-strategy"):
            s.add_argument(f)
        for f in ("--prefer-binary", "--no-build-isolation", "--no-clean", "--use-pep517", "--no-use-pep517", "--ignore-requires-python"):
            s.add_argument(f, action="store_true")
        s.add_argument("reqs", nargs="*")

    i = sub.add_parser("install", parents=[common], add_help=False)
    resolver(i)
    i.add_argument("-U", "--upgrade", action="store_true")
    i.add_argument("--force-reinstall", action="store_true")
    i.add_argument("-I", "--ignore-installed", action="store_true")
    i.add_argument("-t", "--target")
    i.add_argument("--prefix")
    i.add_argument("--root")
    i.add_argument("--user", action="store_true")
    i.add_argument("-e", "--editable", action="append")
    i.add_argument("--dry-run", action="store_true")
    i.add_argument("--no-warn-script-location", action="store_true")
    for f in ("--break-system-packages", "--no-compile", "--compile", "--no-warn-conflicts", "--force"):
        i.add_argument(f, action="store_true")
    d = sub.add_parser("download", parents=[common], add_help=False)
    resolver(d)
    d.add_argument("-d", "--dest", default=".")
    u = sub.add_parser("uninstall", parents=[common], add_help=False)
    u.add_argument("-r", "--requirement", action="append")
    u.add_argument("-y", "--yes", action="store_true")
    u.add_argument("--break-system-packages", action="store_true")
    u.add_argument("reqs", nargs="*")
    for name in ("list", "freeze"):
        s = sub.add_parser(name, parents=[common], add_help=False)
        s.add_argument("--format", default="columns")
        s.add_argument("--user", action="store_true")
        s.add_argument("--path", action="append")
        s.add_argument("--exclude", action="append")
        s.add_argument("--all", action="store_true")
        s.add_argument("-l", "--local", action="store_true")
        for f in ("--not-required", "--exclude-editable", "--include-editable", "-o", "--outdated", "-u", "--uptodate", "--editable", "-e"):
            s.add_argument(f, action="store_true")
    s = sub.add_parser("show", parents=[common], add_help=False)
    s.add_argument("-f", "--files", action="store_true")
    s.add_argument("reqs", nargs="+")
    sub.add_parser("help", parents=[common], add_help=False).add_argument("topic", nargs="?")
    return p


USAGE = """
Usage:
  pip <command> [options]

Commands:
  install                     Install packages.
  download                    Download packages.
  uninstall                   Uninstall packages.
  freeze                      Output installed packages in requirements format.
  list                        List installed packages.
  show                        Show information about installed packages.
  help                        Show help for commands.

webpod's pip (@webpodjs/tool-pyodide): micropip's resolver; wheels from PyPI and Pyodide's builds, into the active
virtual environment, --target, --prefix, else the user's site-packages (~/.local).
"""


async def main_async(argv):
    o = parser().parse_args(argv)
    for k in ("upgrade", "force_reinstall", "target", "prefix", "user", "no_deps", "pre", "index_url", "extra_index_url",
              "no_index", "find_links", "require_hashes", "requirement", "constraint", "editable", "dry_run", "reqs",
              "no_warn_script_location", "yes", "format", "path", "exclude", "all", "files"):
        if not hasattr(o, k):
            setattr(o, k, None)
    if o.version:
        print("pip %s (webpod's, micropip %s) from %s (python %s)" % (PIP_VERSION, PIP_VERSION, os.path.dirname(os.path.abspath(__file__)), VERSION))
        return 0
    if o.cmd is None or o.cmd == "help" or o.help:
        print(USAGE.strip("\n"))
        return 0
    o.quiet = o.quiet - o.verbose
    o.reqs = o.reqs or []
    try:
        if o.cmd == "install":
            return await cmd_install(o)
        if o.cmd == "download":
            return await cmd_download(o)
        if o.cmd == "uninstall":
            return cmd_uninstall(o)
        if o.cmd == "list":
            return cmd_list(o)
        if o.cmd == "freeze":
            return cmd_freeze(o)
        if o.cmd == "show":
            return cmd_show(o)
    except PipError as e:
        m = str(e)
        print(m if m.startswith("ERROR") else "ERROR: " + m, file=sys.stderr)
        return e.code
    return 0


def main(argv=None):
    return asyncio.run(main_async(sys.argv[1:] if argv is None else argv))


if __name__ == "__main__":
    sys.exit(main())
