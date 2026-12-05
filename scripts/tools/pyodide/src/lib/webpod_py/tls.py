"""TLS clients for sockets.py's sockets: ssl.SSLContext.wrap_socket's handshake is node's (tls.connect over the
connection), with what the context was given: its verify mode and check_hostname (of server_hostname, an IP address's
too), the CAs it loaded and only those, as OpenSSL's (load_verify_locations'; load_default_certs' and
set_default_verify_paths': SSL_CERT_FILE / SSL_CERT_DIR, else the system's bundle, else node's roots and
NODE_EXTRA_CA_CERTS'), load_cert_chain's client certificate, set_alpn_protocols. The socket it returns
reads and writes the plaintext, and answers getpeercert, cipher, version, selected_alpn_protocol as ssl's do. Pyodide's
_ssl is a stub (no OpenSSL): no TLS servers, no other sockets' TLS."""
import os
import ssl
import time

from pyodide.ffi import to_js

import webpod_sock as js

from . import signals, sockets

_VERIFY = {"UNABLE_TO_VERIFY_LEAF_SIGNATURE": "unable to get local issuer certificate",
           "UNABLE_TO_GET_ISSUER_CERT_LOCALLY": "unable to get local issuer certificate",
           "SELF_SIGNED_CERT_IN_CHAIN": "self-signed certificate in certificate chain",
           "DEPTH_ZERO_SELF_SIGNED_CERT": "self-signed certificate",
           "CERT_HAS_EXPIRED": "certificate has expired",
           "CERT_NOT_YET_VALID": "certificate is not yet valid",
           "ERR_TLS_CERT_ALTNAME_INVALID": None}


def _state(ctx):
    st = ctx.__dict__.get("_webpod")
    if st is None:
        st = ctx.__dict__["_webpod"] = {"ca": [], "defaults": False, "cert": None, "key": None, "password": None, "alpn": []}
    return st


def _pem(path):
    with open(path, "rb") as f:
        return f.read().decode("latin-1")


class SSLSocket(sockets.socket):
    """A TLS client's connection over a node:net one (the plaintext is what recv and send see)."""

    def _start(self, ctx, hostname):
        st = _state(ctx)
        verify = ctx.verify_mode != ssl.CERT_NONE
        ca, node_roots = list(st["ca"]), False
        if st["defaults"]:
            found = _default_cas()
            if found is None:
                node_roots = True
            else:
                ca += found
        opts = {"servername": hostname if hostname and not _is_ip(hostname) else "", "hostname": hostname or "",
                "verify": verify, "checkHostname": bool(ctx.check_hostname and verify), "alpn": st["alpn"], "ca": ca,
                "nodeRoots": node_roots,
                "cert": st["cert"] or "", "key": st["key"] or "", "passphrase": st["password"] or ""}
        r = signals.wait(js.startTLS(self._id, to_js(opts, dict_converter=__import__("js").Object.fromEntries)))
        e = getattr(r, "error", None)
        if e is not None:
            code = str(getattr(e, "code", "") or "")
            msg = str(getattr(e, "message", e))
            if code in _VERIFY:
                why = _VERIFY[code] or ("%s mismatch, certificate is not valid for '%s'." % ("IP address" if _is_ip(hostname or "") else "Hostname", hostname))
                err = ssl.SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: %s (_ssl.c:1032)" % why)
                err.verify_code, err.verify_message, err.reason, err.library = 0, why, "CERTIFICATE_VERIFY_FAILED", "SSL"
                raise err
            if code in sockets._CODES:
                raise sockets._oserror(e)
            raise ssl.SSLError(1, "[SSL] %s (_ssl.c:1032)" % msg)
        self.context, self.server_hostname, self.server_side = ctx, hostname, False
        self._tls = r.to_py()
        return self

    def getpeercert(self, binary_form=False):
        c = self._tls.get("cert")
        if not c:
            return None if binary_form else {}
        if binary_form:
            return bytes(c["raw"]) if c.get("raw") is not None else None
        if self.context.verify_mode == ssl.CERT_NONE:
            return {}
        out = {"subject": _name(c.get("subject")), "issuer": _name(c.get("issuer")), "version": 3,
               "serialNumber": str(c.get("serialNumber") or ""), "notBefore": _date(c.get("valid_from")),
               "notAfter": _date(c.get("valid_to"))}
        san = c.get("subjectaltname")
        if san:
            out["subjectAltName"] = tuple(tuple(x.strip().split(":", 1)) for x in san.split(","))
        return out

    def cipher(self):
        ci = self._tls.get("cipher") or {}
        return (ci.get("standardName") or ci.get("name"), ci.get("version"), 256 if "256" in str(ci.get("name")) else 128)

    def version(self):
        return self._tls.get("protocol")

    def selected_alpn_protocol(self):
        return self._tls.get("alpn") or None

    def selected_npn_protocol(self):
        return None

    def shared_ciphers(self):
        return None

    def compression(self):
        return None

    def pending(self):
        return 0

    def do_handshake(self, block=False):
        pass

    def unwrap(self):
        raise NotImplementedError("webpod's TLS cannot end TLS on a connection that goes on (SSLSocket.unwrap)")

    def __repr__(self):
        return "<ssl.SSLSocket [node] fd=%d, server_hostname=%r>" % (self.fileno(), self.server_hostname)


_KEYS = {"CN": "commonName", "O": "organizationName", "OU": "organizationalUnitName", "C": "countryName",
         "ST": "stateOrProvinceName", "L": "localityName", "emailAddress": "emailAddress"}


def _name(d):
    if not d:
        return ()
    return tuple(((_KEYS.get(k, k), v),) for k, vs in d.items() for v in (vs if isinstance(vs, list) else [vs]))


def _date(s):
    if not s:
        return ""
    t = time.strptime(" ".join(str(s).split()), "%b %d %H:%M:%S %Y %Z")
    return time.strftime("%b %e %H:%M:%S %Y GMT", t)


# (OpenSSL's default bundle on the usual systems: Alpine's and Debian's, Fedora's, macOS's)
_BUNDLES = ("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem")


def _default_cas():
    """The default verify paths' certificates (SSL_CERT_FILE, SSL_CERT_DIR, else the system's bundle), or None when
    there are none: node's roots then."""
    out = []
    f, d = os.environ.get("SSL_CERT_FILE"), os.environ.get("SSL_CERT_DIR")
    for p in [f] if f else ([] if d else [b for b in _BUNDLES if os.path.isfile(b)][:1]):
        try:
            out.append(_pem(p))
        except OSError:
            pass
    if d:
        for x in d.split(os.pathsep):
            if os.path.isdir(x):
                for n in sorted(os.listdir(x)):
                    p = os.path.join(x, n)
                    if os.path.isfile(p) and (n.endswith((".pem", ".crt")) or n[-2:-1] == "."):
                        try:
                            out.append(_pem(p))
                        except OSError:
                            pass
    return out or (None if not (f or d) else out)


def _is_ip(h):
    import ipaddress
    try:
        ipaddress.ip_address(h.strip("[]"))
        return True
    except ValueError:
        return False


def install():
    C = ssl.SSLContext
    wrap0, verify0, chain0, alpn0 = C.wrap_socket, C.load_verify_locations, C.load_cert_chain, C.set_alpn_protocols
    defaults0, load_defaults0 = C.set_default_verify_paths, C.load_default_certs

    # (Pyodide's ssl's load_default_certs does not call set_default_verify_paths, as CPython's does)
    def load_default_certs(self, purpose=ssl.Purpose.SERVER_AUTH):
        _state(self)["defaults"] = True
        return load_defaults0(self, purpose)

    def set_default_verify_paths(self):
        _state(self)["defaults"] = True
        try:
            defaults0(self)
        except Exception:
            pass

    def load_verify_locations(self, cafile=None, capath=None, cadata=None):
        st = _state(self)
        if cafile:
            st["ca"].append(_pem(os.fspath(cafile)))
        if capath:
            for n in sorted(os.listdir(capath)):
                p = os.path.join(capath, n)
                if os.path.isfile(p):
                    try:
                        st["ca"].append(_pem(p))
                    except OSError:
                        pass
        if cadata:
            st["ca"].append(cadata if isinstance(cadata, str) else ssl.DER_cert_to_PEM_cert(bytes(cadata)))
        try:
            verify0(self, cafile, capath, cadata)
        except Exception:
            pass

    def load_cert_chain(self, certfile, keyfile=None, password=None):
        st = _state(self)
        st["cert"] = _pem(os.fspath(certfile))
        st["key"] = _pem(os.fspath(keyfile)) if keyfile else st["cert"]
        st["password"] = password() if callable(password) else password
        if isinstance(st["password"], bytes):
            st["password"] = st["password"].decode()
        try:
            chain0(self, certfile, keyfile, password)
        except Exception:
            pass

    def set_alpn_protocols(self, protocols):
        _state(self)["alpn"] = [str(p) for p in protocols]
        try:
            alpn0(self, protocols)
        except Exception:
            pass

    def wrap_socket(self, sock, server_side=False, do_handshake_on_connect=True, suppress_ragged_eofs=True,
                    server_hostname=None, session=None):
        if not isinstance(sock, sockets.socket) or isinstance(sock, SSLSocket):
            return wrap0(self, sock, server_side, do_handshake_on_connect, suppress_ragged_eofs, server_hostname, session)
        if server_side:
            raise NotImplementedError("webpod's Python has no TLS servers (wrap_socket(server_side=True))")
        if self.check_hostname and not server_hostname:
            raise ValueError("check_hostname requires server_hostname")
        s = SSLSocket(sock.family, sock.type)
        s._id, s._timeout, s._nodelay = sock._id, sock._timeout, sock._nodelay
        sock._id = None
        sock.close()
        return s._start(self, server_hostname)

    C.set_default_verify_paths = set_default_verify_paths
    C.load_default_certs = load_default_certs
    C.load_verify_locations = load_verify_locations
    C.load_cert_chain = load_cert_chain
    C.set_alpn_protocols = set_alpn_protocols
    C.wrap_socket = wrap_socket
    ssl.SSLSocket = SSLSocket
