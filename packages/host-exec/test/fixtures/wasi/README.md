WASI programs in host mode: node:wasi's stdin, /dev, the cwd convention, on real programs. The binaries are not here (several are GPL); put them next to the scripts, then run the commands natively and in host mode:

```sh
F=test/fixtures/wasi
curl -sL https://cdn.wasmer.io/packages/_/jq/jq-0.1.0.tar.gz | tar xzO jq-1.6/jq.wasm > $F/jq.wasm           # wasi_unstable
curl -sL https://cdn.wasmer.io/packages/_/sqlite/sqlite-0.2.2.tar.gz | tar xzO build/sqlite.wasm > $F/sqlite.wasm
cargo install ripgrep --target wasm32-wasip1 --root /tmp/rg && cp /tmp/rg/bin/rg.wasm $F/                         # 16.0.0
# rg-stdin.wasm: the same with webpod-tools' scripts/tools/ripgrep/wasi-stdin.patch applied to its grep-cli crate
curl -sLo /tmp/py.zip https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.15.2/python-3.15.2-wasi_sdk-33.zip && unzip -qd $F/cpython /tmp/py.zip
cp <git.wasm of webpod-tools' git 2.52.0 wasm32-wasip1 build, linked with crt-cwd.o> $F/git.wasm
node test/run.mjs --project $F $F/cmds.json
```

run.mjs runs one as a runner would: `/` alone preopened, the cwd as `$PWD` (git's build chdirs there; the others take absolute paths), the WASI its imports ask for. cmds.json: jq and sqlite3's shell reading a pipe, git's init, add, status, commit, log, diff (against /dev/null too), branch, checkout and fsck, ripgrep on a tree, ripgrep searching its stdin or not (fd 0's type: no stdin is /dev/null's, a character device; a pipe a socket), and CPython's input() and sys.stdin (compared by exit code: native node's WASI crashes on it; its output is native CPython's).
