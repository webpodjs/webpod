Directory walks and WASI programs' files in host mode: git and ripgrep (wasm32-wasip1) on a work tree of 2000
files in 40 directories, node's readdir and lstat of each entry, and the counter-example, a few stats in a directory of
20,000. The binaries are the wasi fixture's (`../wasi/README.md`: git.wasm, rg.wasm); copy them here, then:

```sh
F=test/fixtures/wasi-perf
PROJECT_SKIP='^/repo' node test/run.mjs --project $F $F/cmds.json          # gen, walk, git init/add/commit/status/grep/checkout, rg; x3
PROJECT_SKIP='^/repo' node test/run.mjs --project $F $F/cmds-status.json   # git status and rg, x9
PROJECT_SKIP='^/big' node test/run.mjs --project $F $F/cmds-big.json       # 20,000 entries: 3 stats after a readdir, without, WASI's
```

A command's env `WEBPOD_HOST_STATS=1` adds its processes' 9P messages by type and the stat cache's counts to the result
(prefetches, prefetched, aheadReads: `src/p9-vfs.js`).
