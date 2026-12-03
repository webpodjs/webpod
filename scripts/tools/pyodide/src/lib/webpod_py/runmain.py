"""python -m <module> for a module whose main block calls a function hooks.py replaces (http.server's test): the
module's code run as __main__ (as runpy runs it) with that function, as it is defined, taken from the hooked module.
lib/runtime.mjs runs this as -m webpod_py.runmain <module> <args>."""
import builtins
import importlib
import importlib.util
import sys

# module: the names its main block calls that the hooked module has its own of
NAMES = {"http.server": ("test",)}


class _Namespace(dict):
    def __init__(self, hooked, names, **kw):
        super().__init__(**kw)
        self._hooked, self._names = hooked, names

    def __setitem__(self, k, v):
        if k in self._names:
            v = getattr(self._hooked, k)
        super().__setitem__(k, v)


def main():
    name = sys.argv[1]
    hooked = importlib.import_module(name)
    spec = importlib.util.find_spec(name)
    code = spec.loader.get_code(name)
    sys.argv = [spec.origin] + sys.argv[2:]
    g = _Namespace(hooked, NAMES.get(name, ()), __name__="__main__", __file__=spec.origin, __spec__=spec,
                   __loader__=spec.loader, __package__=spec.parent, __cached__=None, __builtins__=builtins)
    exec(code, g)


if __name__ == "__main__":
    main()
