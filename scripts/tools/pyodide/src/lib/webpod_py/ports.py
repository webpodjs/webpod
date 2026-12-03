"""A server's port under reload's supervisor (lib/reload.mjs): the port it asks for, which the supervisor holds and
forwards, becomes port 0; each port listened on goes to it on the process's IPC channel ("<asked> <got>": the
supervisor learns from the first child which ports to hold). Without the supervisor a port is itself."""
import errno
import os

_CODES = {"EADDRINUSE": errno.EADDRINUSE, "ECONNREFUSED": errno.ECONNREFUSED, "ECONNRESET": errno.ECONNRESET,
          "EADDRNOTAVAIL": errno.EADDRNOTAVAIL, "EACCES": errno.EACCES, "ETIMEDOUT": errno.ETIMEDOUT,
          "EPIPE": errno.EPIPE, "ENOTFOUND": errno.ENOENT, "EHOSTUNREACH": errno.EHOSTUNREACH}
_MESSAGES = {"EADDRINUSE": "Address already in use", "EACCES": "Permission denied",
             "EADDRNOTAVAIL": "Cannot assign requested address", "ECONNREFUSED": "Connection refused"}


def oserror(e):
    code = str(getattr(e, "code", "") or "")
    return OSError(_CODES.get(code, errno.EIO), _MESSAGES.get(code) or str(getattr(e, "message", e)))


def oserror_text(err):
    """An OSError's strerror as the socket module's (node's "EADDRINUSE: listen EADDRINUSE: ..." as "Address already in
    use")."""
    for code, text in _MESSAGES.items():
        if _CODES[code] == err.errno:
            return text
    return err.strerror or str(err)


def _held():
    return {int(p) for p in os.environ.get("WEBPOD_PY_PORTS", "").split(",") if p.strip().isdigit()}


def remap(port):
    return 0 if int(port) in _held() else int(port)


def report(asked, got):
    if os.environ.get("WEBPOD_PY_SUPERVISED"):
        import webpod_js
        webpod_js.report("%d %d" % (int(asked), int(got)))
