"""Whether the program handles a signal itself (signal.signal, a loop's add_signal_handler): lib/runtime.mjs asks
when node's SIGINT, SIGTERM or SIGHUP comes, and delivers it through Pyodide's interrupt buffer if so; else the
process ends by it, as CPython's default action does."""
import signal


def handled(num):
    try:
        h = signal.getsignal(num)
    except (ValueError, OSError):
        return False
    return callable(h)
