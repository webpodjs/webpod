"""Signals as CPython has them. What the program does with one (handled below: its handler, signal.signal's or a
loop's add_signal_handler's; nothing, SIG_IGN; the default action): lib/runtime.mjs asks when node's SIGINT, SIGTERM or
SIGHUP comes, delivers it to a handler through Pyodide's interrupt buffer, and for the default action ends the process
by it, as CPython's does. And Python's waits through JSPI (time.sleep, a socket's, a child's, a server's: wait()
below), which such a signal ends with its handler run there, as CPython's blocking calls end with EINTR and run it: ^C
is a KeyboardInterrupt out of the wait; after a handler that returns, the wait goes on (PEP 475)."""
import signal
import sys
import types

from pyodide.ffi import run_sync

# The frames of the waits and of what waits in CPython's stead (compat.py's time.sleep): left out of a traceback as it
# is printed (install below), where CPython's blocking calls, in C, have none.
HIDDEN = set()


def hidden(f):
    HIDDEN.add(f.__code__)
    return f


def handled(num):
    """What the program does with signal num: 1, its handler runs (signal.signal, a loop's add_signal_handler; SIGINT's
    default one raises KeyboardInterrupt); 0, nothing (SIG_IGN); -1, the default action, the end of the process."""
    try:
        h = signal.getsignal(num)
    except (ValueError, OSError):
        return -1
    return 1 if callable(h) else 0 if h == signal.SIG_IGN else -1


@hidden
def run(num):
    """The program's handler of signal num, here (SIGINT's default one raises KeyboardInterrupt), given the frame the
    signal came in."""
    h = signal.getsignal(num)
    if callable(h):
        f = sys._getframe()
        while f is not None and f.f_code in HIDDEN:
            f = f.f_back
        h(num, f)


@hidden
def wait(promise):
    """run_sync(promise), where a signal Python handles that comes as it waits runs its handler (run)."""
    import webpod_node
    while True:
        r = run_sync(webpod_node.interruptible(promise))
        if not r[0]:
            return r[1]
        run(int(r[1]))


def later(num):
    """A signal Python handles that came as it waits for a loop (asyncio.run): its handler in the loop, whose
    KeyboardInterrupt comes out of asyncio.run (nodeloop.py). False: no loop waits."""
    from . import nodeloop
    if not nodeloop.waiting:
        return False
    nodeloop.waiting[-1].call_soon(run, num)
    return True


def install():
    """sys.excepthook: the exception's traceback without HIDDEN's frames, as it is printed."""
    shown = sys.excepthook

    def excepthook(t, v, tb):
        frames, x = [], tb
        while x is not None:
            frames.append(x)
            x = x.tb_next
        keep = [x for x in frames if x.tb_frame.f_code not in HIDDEN]
        if len(keep) < len(frames) and isinstance(v, BaseException) and v.__traceback__ is tb:
            tb = None
            for x in reversed(keep):
                tb = types.TracebackType(tb, x.tb_frame, x.tb_lasti, x.tb_lineno)
            v.with_traceback(tb)
        shown(t, v, tb)

    sys.excepthook = excepthook
