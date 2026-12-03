"""Reloading a development server when its files change (werkzeug's use_reloader: flask run --debug, app.run(debug=True);
Django's runserver; uvicorn --reload, fastapi dev). Their reloaders start the program again as a subprocess and watch
files from a thread; here the program asks lib/reload.mjs, a node supervisor that this process becomes once Python
has ended (supervise()), to run it again as its child and again after each change. The supervisor keeps the ports the
first child listened on and forwards them to the next ones (which listen on port 0: ports.py), so a preview or a
client meanwhile waits instead of being refused."""
import json
import os
import sys

import webpod_js


def supervised():
    return os.environ.get("WEBPOD_PY_SUPERVISED") == "1"


def restarted():
    return os.environ.get("WEBPOD_PY_RESTART", "0") != "0"


def supervise(style="werkzeug", watch=(), include=(), exclude=(), env=None):
    """Ends this program; the supervisor runs it again, with env added (WERKZEUG_RUN_MAIN, Django's RUN_MAIN), and
    once more when a file under watch (the working directory by default) whose name matches include (*.py) and not
    exclude changes. style: how it says so (werkzeug, django, uvicorn)."""
    webpod_js.supervise(json.dumps({
        "style": style,
        "watch": [os.path.abspath(d) for d in (watch or [os.getcwd()])],
        "include": list(include or ["*.py"]),
        "exclude": list(exclude or []),
        "env": dict(env or {}),
    }))
    for s in (sys.stdout, sys.stderr):
        try:
            s.flush()
        except Exception:
            pass
    os._exit(0)
