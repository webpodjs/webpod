"""subprocess for Pyodide: Popen on node's child_process (lib/procs.mjs), its pipes read and its exit waited for
through JSPI (run_sync), so that subprocess.run, check_output, call, Popen.communicate, a pipe read as it comes,
os.system and os.popen work as on CPython (in webpod's host mode the pod's processes: git, node, the guest's tools,
python itself). Not: preexec_fn, pass_fds, a child's stdio on a file descriptor of Python's (a file object's output
is written there once the child has ended), process groups and sessions."""
import errno
import io
import os
import signal
import subprocess
import sys
import time

from pyodide.ffi import JsException, run_sync, to_js

import webpod_procs as js

from . import signals

PIPE, STDOUT, DEVNULL = subprocess.PIPE, subprocess.STDOUT, subprocess.DEVNULL
_SIGNALS = {getattr(signal, n): n for n in ("SIGINT", "SIGTERM", "SIGKILL", "SIGHUP", "SIGQUIT", "SIGUSR1", "SIGUSR2") if hasattr(signal, n)}
_NUMS = {n: s for s, n in _SIGNALS.items()}


class _PipeIn(io.RawIOBase):
    """A child's stdout or stderr: what it wrote, waiting for more."""

    def __init__(self, proc, which):
        self._p, self._which = proc, which

    def readable(self):
        return True

    def readinto(self, b):
        m = memoryview(b).cast("B")
        while True:
            d = js.read(self._p._id, self._which, len(m))
            if d == 0:
                return 0
            if d != -1:
                data = d.to_bytes()
                m[:len(data)] = data
                return len(data)
            signals.wait(js.wait(self._p._id, "e" if self._which == 2 else "r", -1))

    def fileno(self):
        raise io.UnsupportedOperation("a child's pipe has no file descriptor here")


class _PipeOut(io.RawIOBase):
    """A child's stdin."""

    def __init__(self, proc):
        self._p = proc

    def writable(self):
        return True

    def write(self, b):
        b = bytes(b)
        js.write(self._p._id, to_js(b))
        return len(b)

    def close(self):
        if not self.closed:
            js.closeStdin(self._p._id)
        super().close()

    def fileno(self):
        raise io.UnsupportedOperation("a child's pipe has no file descriptor here")


def _io(raw, mode, text, encoding, errors, bufsize):
    f = io.BufferedReader(raw) if mode == "r" else io.BufferedWriter(raw)
    if text:
        return io.TextIOWrapper(f, encoding=encoding or "utf-8", errors=errors or "strict", line_buffering=(mode == "w" and bufsize == 1), write_through=mode == "w")
    return f


class Popen:
    def __init__(self, args, bufsize=-1, executable=None, stdin=None, stdout=None, stderr=None, preexec_fn=None,
                 close_fds=True, shell=False, cwd=None, env=None, universal_newlines=None, startupinfo=None,
                 creationflags=0, restore_signals=True, start_new_session=False, pass_fds=(), *, user=None,
                 group=None, extra_groups=None, encoding=None, errors=None, text=None, umask=-1, pipesize=-1,
                 process_group=None):
        self.args = args
        self.returncode = None
        self.stdin = self.stdout = self.stderr = None
        self._id = None
        self._files = {}
        self.text_mode = bool(text or universal_newlines or encoding or errors)
        self._encoding, self._errors = encoding, errors
        self._comm = None
        self._released = False
        if isinstance(args, (str, bytes, os.PathLike)):
            argv = ["/bin/sh", "-c", os.fsdecode(args)] if shell else [os.fsdecode(args)]
        else:
            argv = [os.fsdecode(a) for a in args]
            if shell:
                argv = ["/bin/sh", "-c"] + argv
        if executable is not None:
            argv[0] = os.fsdecode(executable)
        if preexec_fn is not None:
            raise NotImplementedError("webpod's subprocess has no preexec_fn")

        def spec(v, n):
            if v is None:
                return "inherit"
            if v == PIPE:
                return "pipe"
            if v == DEVNULL:
                return "ignore"
            if v == STDOUT and n == 2:
                return "stdout"
            if n == 0:
                return "pipe"  # (a file of Python's: its data written to the child)
            self._files[n] = v
            return "pipe"

        io_ = [spec(stdin, 0), spec(stdout, 1), spec(stderr, 2)]
        if io_[2] == "stdout" and 1 in self._files:
            self._files.pop(1)
            io_[2], io_[1] = "stdout", "pipe"
            self._files[1] = stdout
        environ = dict(os.environ if env is None else env)
        r = run_sync(js.spawn(argv[0], to_js(argv[1:]), os.fspath(cwd) if cwd is not None else os.getcwd(), to_js(list(environ.items())), to_js(io_)))
        err = getattr(r, "error", None)
        if err is not None:
            code = str(getattr(err, "code", ""))
            n = {"ENOENT": errno.ENOENT, "EACCES": errno.EACCES, "ENOTDIR": errno.ENOTDIR}.get(code, errno.EIO)
            raise OSError(n, os.strerror(n), argv[0])
        self._id, self.pid = int(r.id), int(r.pid)
        if stdin == PIPE:
            self.stdin = _io(_PipeOut(self), "w", self.text_mode, encoding, errors, bufsize)
        elif stdin not in (None, DEVNULL):
            data = stdin.read() if hasattr(stdin, "read") else os.read(stdin, 1 << 30)
            js.write(self._id, to_js(data if isinstance(data, bytes) else data.encode()))
            js.closeStdin(self._id)
        if stdout == PIPE:
            self.stdout = _io(_PipeIn(self, 1), "r", self.text_mode, encoding, errors, bufsize)
        if stderr == PIPE:
            self.stderr = _io(_PipeIn(self, 2), "r", self.text_mode, encoding, errors, bufsize)

    def __repr__(self):
        return "<Popen: returncode: %s args: %r>" % (self.returncode, self.args)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        for f in (self.stdout, self.stderr):
            if f:
                f.close()
        try:
            if self.stdin:
                self.stdin.close()
        finally:
            self.wait()

    def _status(self):
        st = js.status(self._id)
        if st is None:
            return None
        code, sig = st.to_py()
        self.returncode = -_NUMS.get(sig, 9) if sig else int(code if code is not None else 1)
        self._drain_files()
        return self.returncode

    def _drain_files(self):
        """A file object's output, the child's whole (files of Python's are not the child's descriptors)."""
        for n, f in list(self._files.items()):
            raw = _PipeIn(self, n)
            data = b""
            while True:
                b = bytearray(65536)
                k = raw.readinto(b)
                if not k:
                    break
                data += bytes(b[:k])
            if hasattr(f, "write"):
                try:
                    f.write(data)
                except TypeError:
                    f.write(data.decode())
                f.flush()
            else:
                os.write(f, data)
            del self._files[n]

    def poll(self):
        if self.returncode is None:
            self._status()
        return self.returncode

    def wait(self, timeout=None):
        if self.returncode is not None:
            return self.returncode
        if not signals.wait(js.wait(self._id, "x", -1 if timeout is None else int(timeout * 1000))):
            raise subprocess.TimeoutExpired(self.args, timeout)
        return self._status()

    def communicate(self, input=None, timeout=None):
        """The pipes read to their ends and the exit waited for, within timeout (TimeoutExpired with what came so
        far; a later communicate goes on), as CPython's."""
        if self._comm is None:
            self._comm = {1: bytearray(), 2: bytearray()}
            if self.stdin:
                if input:
                    try:
                        self.stdin.write(input)
                    except BrokenPipeError:
                        pass
                try:
                    self.stdin.close()
                except BrokenPipeError:
                    pass
        deadline = None if timeout is None else time.monotonic() + timeout
        left = lambda: None if deadline is None else deadline - time.monotonic()

        def expired():
            out, err = bytes(self._comm[1]), bytes(self._comm[2])
            raise subprocess.TimeoutExpired(self.args, timeout, output=out if self.stdout else None, stderr=err if self.stderr else None)

        want = {1: self.stdout is not None and not self.stdout.closed, 2: self.stderr is not None and not self.stderr.closed}
        while want[1] or want[2]:
            for n in (1, 2):
                while want[n]:
                    d = js.read(self._id, n, 1 << 16)
                    if d == 0:
                        want[n] = False
                    elif d == -1:
                        break
                    else:
                        self._comm[n] += d.to_bytes()
            if not (want[1] or want[2]):
                break
            t = left()
            if t is not None and t <= 0:
                expired()
            signals.wait(js.waitPipes(self._id, want[1], want[2], -1 if t is None else int(t * 1000)))
        t = left()
        if self.returncode is None and not signals.wait(js.wait(self._id, "x", -1 if t is None else max(0, int(t * 1000)))):
            expired()
        self._status()
        for f in (self.stdout, self.stderr):
            if f:
                f.close()

        def value(n, f):
            if f is None:
                return None
            data = bytes(self._comm[n])
            if self.text_mode:
                data = data.decode(self._encoding or "utf-8", self._errors or "strict").replace("\r\n", "\n").replace("\r", "\n")
            return data

        out, err = value(1, self.stdout), value(2, self.stderr)
        self._release()
        return out, err

    def _release(self):
        """The child's record in procs.mjs (its pipes' data): dropped once it is done with."""
        if not self._released and self._id is not None and self.returncode is not None:
            self._released = True
            js.release(self._id)

    def __del__(self):
        try:
            if self.returncode is None and self._id is not None and not self._released:
                self._status()
            self._release()
        except Exception:
            pass

    def send_signal(self, sig):
        if self.returncode is None:
            js.kill(self._id, _SIGNALS.get(sig, "SIGTERM"))

    def terminate(self):
        self.send_signal(signal.SIGTERM)

    def kill(self):
        self.send_signal(signal.SIGKILL)


def system(command):
    """os.system: the command by /bin/sh, its output this process's; a wait status (exit code << 8)."""
    sys.stdout.flush()
    sys.stderr.flush()
    p = Popen(command, shell=True)
    code = p.wait()
    return (code & 0xFF) << 8 if code >= 0 else -code


def install():
    subprocess.Popen = Popen
    subprocess._USE_POSIX_SPAWN = False
    subprocess._can_fork_exec = True
    os.system = system
