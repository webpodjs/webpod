"""python -m venv: CPython's venv module (lib/stdlib/venv, CPython 3.14.2's: pyvenv.cfg, bin/activate and the
others, the directories), its interpreter and pip node launchers of this package (Pyodide has no binary to link,
and no ensurepip: pip is this package's, webpod_py.pip)."""
import os
import sys
import venv

from . import launchers

VERSION = "%d.%d" % sys.version_info[:2]


class EnvBuilder(venv.EnvBuilder):
    def ensure_directories(self, env_dir):
        context = super().ensure_directories(env_dir)
        # (what CPython makes on a 64-bit Linux: lib64, a link to lib)
        link = os.path.join(context.env_dir, "lib64")
        if not os.path.lexists(link):
            try:
                os.symlink("lib", link)
            except OSError:
                pass
        return context

    def setup_python(self, context):
        # (and CPython 3.14's 𝜋thon)
        for name in ("python", "python3", "python" + VERSION, "\U0001d70bthon"):
            launchers.write_python(os.path.join(context.bin_path, name), context.env_dir, name)

    def _setup_pip(self, context):
        for name in ("pip", "pip3", "pip" + VERSION):
            launchers.write_pip(os.path.join(context.bin_path, name), context.env_dir, name)

    def upgrade_dependencies(self, context):
        pass


def main(args=None):
    venv.EnvBuilder = EnvBuilder
    venv.main(args)


if __name__ == "__main__":
    rc = 1
    try:
        main()
        rc = 0
    except Exception as e:
        print("Error: %s" % e, file=sys.stderr)
    sys.exit(rc)
