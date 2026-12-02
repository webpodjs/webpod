"""The node launchers this package writes: a virtual environment's bin/python and bin/pip (venv.py), a package's
console scripts (pip.py). Each runs this package's bin/python.mjs (or bin/pip.mjs) with what it knows of itself
(--webpod-exe, --webpod-venv, --webpod-script and --webpod-entry); when that file is gone (another version of the
package installed instead), the interpreter the environment was made with (pyvenv.cfg's executable)."""
import json
import os
import sys

import webpod_js

TEMPLATE = """#!/usr/bin/env node
// webpod:python %(kind)s (@webpodjs/tool-pyodide %(version)s)
"use strict";
const path = require("path"), fs = require("fs");
const main = %(main)s;
const args = ["--webpod-as", %(name)s, "--webpod-exe", %(exe)s%(more)s];
if (fs.existsSync(main)) {
  process.argv.splice(2, 0, ...args);
  // (host mode's ERR_WEBPOD_HOST_UNSUPPORTED uncaught: the process starts again in the guest)
  import(require("url").pathToFileURL(main).href).catch((e) => { if (e?.code === "ERR_WEBPOD_HOST_UNSUPPORTED") throw e; console.error(e); process.exit(1); });
} else {
  const r = require("child_process").spawnSync(%(base)s, [...args.slice(2), ...process.argv.slice(2)], { stdio: "inherit" });
  if (r.error) { console.error(%(name)s + ": " + main + " is gone, and so is " + %(base)s + ": python -m venv --clear makes the environment again"); process.exit(127); }
  process.exit(r.status ?? 1);
}
"""


def _version():
    try:
        with open(os.path.join(webpod_js.pkg, "package.json")) as f:
            return json.load(f)["version"]
    except (OSError, ValueError, KeyError):
        return "?"


def _write(path, kind, main, name, exe, more, base):
    text = TEMPLATE % {
        "kind": kind, "version": _version(), "main": json.dumps(main), "name": json.dumps(name),
        "exe": exe, "more": "".join(", " + m for m in more), "base": json.dumps(base),
    }
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.lexists(path):
        os.unlink(path)
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, 0o755)


def _bin(name):
    return os.path.join(webpod_js.pkg, "bin", name)


# (the launcher's own path, at run time: node resolves the links to it)
_SELF = "__filename"
_VENV = "\"--webpod-venv\", path.dirname(path.dirname(__filename))"


def write_python(path, env_dir, name):
    _write(path, "venv " + name, _bin("python.mjs"), name, _SELF, [_VENV], sys._base_executable)


def write_pip(path, env_dir, name):
    _write(path, "venv " + name, _bin("pip.mjs"), name, json.dumps(os.path.join(env_dir, "bin", "python")), [_VENV], sys._base_executable)


def write_script(path, entry, env_dir):
    """A console script (entry: "module:attr"), for the environment env_dir (None: the user's site, or a target)."""
    exe = json.dumps(os.path.join(env_dir, "bin", "python")) if env_dir else json.dumps(sys.executable)
    more = ([_VENV] if env_dir else []) + ['"--webpod-script", __filename', '"--webpod-entry", ' + json.dumps(entry)]
    _write(path, "script " + entry, _bin("python.mjs"), "python3", exe, more, sys._base_executable)
