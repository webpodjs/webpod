# The standard library of a WASI build as one zip (lib/python3XY.zip, which getpath puts on sys.path): fewer files to
# install than its 4000, each module's source with its bytecode next to it as an unchecked-hash .pyc (PEP 552:
# zipimport takes it without comparing times with the source's), entries in name order and of one time (the same zip
# from the same tree). Run by the build's own Python (the bytecode is its version's).
#   python stdlib-zip.py <lib/python3.XY> <out.zip>
import importlib._bootstrap_external as be
import importlib.util
import os
import sys
import zipfile

src, out = sys.argv[1:3]
# Not of use on WASI, or not the library: the tests, IDLE and Tk, the bundled pip (no network), the static library's
# config directory, site-packages (a directory of its own, next to the zip).
SKIP_TOP = {"test", "idlelib", "tkinter", "turtledemo", "turtle.py", "ensurepip", "site-packages", "lib-dynload", "__pycache__"}
SKIP_DIRS = {"__pycache__", "tests", "idle_test"}

files = []
for dirpath, dirnames, filenames in os.walk(src):
    rel = os.path.relpath(dirpath, src)
    top = rel.split(os.sep)[0]
    dirnames[:] = sorted(d for d in dirnames if not (rel == "." and d in SKIP_TOP) and d not in SKIP_DIRS and not d.startswith("config-"))
    for f in sorted(filenames):
        if rel == "." and f in SKIP_TOP:
            continue
        files.append(os.path.normpath(os.path.join(rel, f)))

def info(name):
    zi = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    zi.compress_type = zipfile.ZIP_DEFLATED
    zi.external_attr = 0o644 << 16
    return zi

n = 0
with zipfile.ZipFile(out, "w") as z:
    for rel in sorted(files):
        data = open(os.path.join(src, rel), "rb").read()
        z.writestr(info(rel), data, compresslevel=9)
        if rel.endswith(".py"):
            code = compile(data, rel, "exec", dont_inherit=True)
            pyc = be._code_to_hash_pyc(code, importlib.util.source_hash(data), checked=False)
            z.writestr(info(rel[:-3] + ".pyc"), bytes(pyc), compresslevel=9)
            n += 1
print(out + ": " + str(len(files)) + " files, " + str(n) + " modules")
