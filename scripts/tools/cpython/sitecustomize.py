# @webpodjs/tool-cpython: CPython's line REPL on a terminal. PyREPL needs termios, which WASI has not, and
# said "warning: can't use pyrepl: No module named 'termios'" before it fell back to the line REPL. PYTHON_BASIC_REPL
# for CPython's main only (its C getenv, os.putenv's), not in the program's os.environ, as @webpodjs/tool-pyodide
# sets it; one the program's environment has is kept.
import os

if "PYTHON_BASIC_REPL" not in os.environ:
    os.putenv("PYTHON_BASIC_REPL", "1")
