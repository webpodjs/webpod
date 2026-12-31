#!/bin/sh
# The Linux side of a release's gate: the items below on this checkout (the candidate's
# commit: its test tree) and the candidate's assets, one after the other, a log each, and a summary table.
#   scripts/release/gate-linux.sh <assets dir> <out dir> [item...]
#   scripts/release/gate-linux.sh --summary <assets dir> <out dir> <item out dir>...
# <assets dir>: scripts/release/build-assets.sh's output or the GitHub release's files (SHA256SUMS, release.json, the
# engine, the npm tarballs), with webpodjs/webpod-images' release of the version (its release.sh's output: the images
# with their boot snapshots, the npm tree, images.json, and its SHA256SUMS as SHA256SUMS.images). Items (default: all,
# in this order):
#   sums         the assets against SHA256SUMS and SHA256SUMS.images (the images' file assets only where they are there)
#   versions     the sites' versions (webpodjs/webpod-sandbox's and webpodjs/webpod-exec's): every SDK version npm has
#                (a release, from the oldest listed on) is listed, as a deploy rebuilds each site from its list (and
#                would stop serving one it lacks)
#   tree         the checkout's own tests: cargo test, clippy (native, wasm32) and fmt of webpod-fs, webpod-net and
# webpod-agent (native only: the guest's agent); abi,
#                SDK and host-exec unit tests (builds the checkout first unless GATE_SKIP_BUILD=1); and whether the
#                assets' SDK, Workers and host-exec are this build's, file for file (said, not judged)
#   toolbuild    webpod-tools' scripts/tools/build.sh of the tool packages GATE_TOOLBUILD names ("all", or tools; default: each one
#                npm has not got at its tool.json version): a new one's contents (content-digest.mjs, the commit taken
#                out) against its reviewed build in GATE_TOOLS (its sha256 in GATE_TOOLS/SHA256SUMS when it was built at
#                this commit, else its tarball or its line in GATE_TOOLS/DIGESTS), one npm has against npm's;
#                publish.sh --dry-run of the new ones
#   harness      host-exec's browser harness (test/run.mjs) in the browsers, and --net in them; the checkout's
#                host-exec and net Worker builds, else (a fresh worktree) the assets'
#   harness-native  the harness's cases on this node (--native, --native --net), which must be node-version.json's,
#                as root (the node images' user)
#   fsw          the FS Worker's browser tests in the browsers, WebKit with a persistent profile too (PROFILE=1); the
#                checkout's FS Worker and SDK builds, else (a fresh worktree) the assets'
#   e2e          packages/e2e in the browsers, --workers=1: the assets' engine, base image with its boot snapshot, FS
#                and net Workers, SDK and host-exec; Pyodide staged for pyodide-pod (scripts/stage-pyodide.sh); every
#                spec but nodefast's and those of their own items (tools-pod, yarn-pod, preview-sandbox), and but
#                the published boot snapshot case (bsnap)
#   nodefast     the specs that need node in the guest, node-fast as images/base: guest-arith, pod-tabs, header-bytes,
#                host-exec (and -loops), pod-dns, host-listen, curl-pod and cpython-pod (those the tree has; their
#                packages as tools-local's, staged by scripts/stage-tool.sh)
#   tools-local  tools-pod.spec on tool tarballs: toolbuild's, else GATE_TOOLS', else npm's latest (the loop apart);
# yarn-pod.spec, which needs the same node-fast and npm tree
#   tools-npm    tools-pod.spec from registry.npmjs.org (WEBPOD_E2E_TOOLS_NPM=1): the published packages
# loop tools-pod.spec's 1000 git rev-parse in a guest shell's loop
#   bsnap        the published boot snapshot case: base's snapshot made again with --data 256 (webpod-build snapshot,
#                native qemu-system-x86_64), pod-boot.spec's case in Chromium and Firefox
#   resume       packages/e2e/scripts/resume-loop: one pod resumes the base image's boot snapshot 10 times, in Chromium
#                and in the stock Firefox (moz-firefox, WebDriver BiDi: GATE_FIREFOX, else firefox on PATH), which
#                Playwright's own Firefox is not: with its Remote Agent attached Firefox stops up to one engine start
#                in two (a Worker's new Worker() blocks; the SDK starts a fresh engine), which such boots must survive
#   upgrade      packages/e2e/scripts/upgrade-check: GATE_OLD's release (its assets), then this one, then GATE_OLD's
# p9 packages/e2e/scripts/p9-timing.mjs: a base pod of GATE_OLD's release and one of this one, the guest's
# metadata steps on /workspace, in the browsers, 3 rounds by turns: this one's median at most 1.05 of GATE_OLD's
# in each (no regression; p9-timing.mjs says why)
#   sandbox      preview-sandbox.spec: webpodjs/webpod-sandbox (WEBPOD_SANDBOX) built with its versions and this one, served by wrangler
#                dev; each version's relay with its SDK, and a vite dev server's HMR through this one
#   smoke        scripts/release/smoke.sh, the quick start (SMOKE_PREVIEW=app: the preview on the app's origin)
# --summary: the items' results of several out dirs (each a run of some items: an item in some browsers, a shard of
# it) as one: <out dir>/status.tsv and summary.md, an item's line from all of theirs (fail if one failed, else pass if
# one passed), its logs under each one's directory name.
# Env: GATE_BROWSERS (default "chromium firefox webkit"), GATE_E2E_SHARD (i/n: the i-th of n parts of each e2e item's
# specs, Playwright's --shard), GATE_OLD, GATE_TOOLS, GATE_TOOLBUILD, GATE_SKIP_BUILD, GATE_FIREFOX,
# GATE_KEEP_TMP (each item's TMPDIR, <out>/tmp/<item>, is removed after it: browsers leave profiles and files there),
# WEBPOD_TOOLS (a checkout of https://github.com/webpodjs/webpod-tools, the tool packages' recipes: toolbuild's and
# tools-local's list of tools; default ../webpod-tools beside this checkout), WEBPOD_SANDBOX and WEBPOD_EXEC (checkouts of
# https://github.com/webpodjs/webpod-sandbox and webpod-exec: versions' and sandbox's; default ../webpod-sandbox and
# ../webpod-exec).
# Needs what build-assets.sh needs for tree and toolbuild (Rust, wasm-bindgen, node 22), zstd, Playwright's browsers,
# nothing listening on the e2e ports (4173-4178: Playwright would use a server left running); bsnap needs
# qemu-system-x86_64; versions, toolbuild, tools-npm, upgrade, sandbox and smoke need the network.
# <out>/status.tsv: item, result (pass, fail, skip), what it counted, its log; <out>/summary.md: the table. An e2e item's
# WebKit run also says the most memory mappings a web process had, against vm.max_map_count (WebKit's page stops
# for good at that limit, a large heap's GC retrying an madvise that fails), and how many copies of new files
# (FileSystemWritableStream-*, createWritable's) it left in the item's TMPDIR.
set -u
ALL_ITEMS="sums versions tree toolbuild harness harness-native fsw e2e nodefast tools-local tools-npm loop bsnap resume upgrade p9 sandbox smoke"
summary=
[ "${1:-}" = --summary ] && summary=1 && shift
here=$(cd "$(dirname "$0")/../.." && pwd)
tools=${WEBPOD_TOOLS:-$here/../webpod-tools}/scripts/tools
sandbox=${WEBPOD_SANDBOX:-$here/../webpod-sandbox}
execsite=${WEBPOD_EXEC:-$here/../webpod-exec}
assets=$(cd "${1:?usage: gate-linux.sh <assets dir> <out dir> [item...]}" && pwd)
mkdir -p "${2:?usage: gate-linux.sh <assets dir> <out dir> [item...]}"
out=$(cd "$2" && pwd)
shift 2
items=${*:-$ALL_ITEMS}
[ -n "$summary" ] && items=
browsers=${GATE_BROWSERS:-chromium firefox webkit}
version=$(node -p "require('$assets/release.json').version")
target=${CARGO_TARGET_DIR:-$here/target}
e2e=$here/packages/e2e
stage=$out/stage
status=$out/status.tsv
# The items run again replace their lines: an out dir keeps every item's last result.
touch "$status"
for i in $items; do grep -v "^$i	" "$status" > "$status.tmp"; mv "$status.tmp" "$status"; done
log() { echo "[$(date -u +%H:%M:%S)] $*"; }
# record <item> <pass|fail|skip> <detail> <log>
record() { d=$(printf '%s' "$3" | sed "s#$out/##g"); printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$d" "${4#"$out/"}" >> "$status"; log "$1: $2 ($d)"; }
# Playwright's last lines: "N passed (time)", "N failed", "N skipped", "N flaky", "N did not run"
counts() { grep -E '^ +[0-9]+ (passed|failed|skipped|flaky|did not run|interrupted)' "$1" | sed 's/^ *//' | tr '\n' ',' | sed 's/,$//; s/,/, /g'; }
# the tests under "N failed" and "N flaky"
failures() { awk '/^ +[0-9]+ (failed|flaky|interrupted)/ { f = 1; next } /^ +[0-9]+ (passed|skipped|did not run)/ { f = 0 } f && /^ +\[/ { sub(/^ +/, ""); print }' "$1"; }
# the ports of <args> something listens on
busy() { node -e 'const n = require("net"); Promise.all(process.argv.slice(1).map((p) => new Promise((r) => { const s = n.connect(+p, "127.0.0.1", () => { s.destroy(); r(p); }); s.on("error", () => r(""));  }))).then((b) => console.log(b.filter(Boolean).join(" ")))' "$@"; }

# ---- staging: the assets unpacked (upgrade-check's stage.sh), and the e2e roots ----
staged=
stage_assets() {
  [ -n "$staged" ] && return 0
  # staged once per out dir (stage/.assets: which assets)
  if [ "$(cat "$stage/.assets" 2>/dev/null)" != "$assets $(sha256sum "$assets/SHA256SUMS" | cut -d' ' -f1)" ]; then
    log "staging $version in $stage"
    rm -rf "$stage"
    sh "$e2e/scripts/upgrade-check/stage.sh" "$assets" "$stage" > "$out/stage.log" 2>&1 || { cat "$out/stage.log"; return 1; }
    echo "$assets $(sha256sum "$assets/SHA256SUMS" | cut -d' ' -f1)" > "$stage/.assets"
  fi
  for r in full nf tools; do mkdir -p "$out/roots/$r/images"; done
  for r in full nf; do
    for d in engine fs-worker net-worker; do ln -sfn "$stage/$d" "$out/roots/$r/$d"; done
  done
  ln -sfn "$stage/images/base" "$out/roots/full/images/base"
  ln -sfn "$stage/images/node-fast" "$out/roots/nf/images/base"
  staged=1
}
# GATE_OLD's assets in <out>/upgrade-old (stage.sh), once per out dir (upgrade-old/.assets: which assets)
stage_old() {
  [ "$(cat "$out/upgrade-old/.assets" 2>/dev/null)" = "$GATE_OLD $(sha256sum "$GATE_OLD/SHA256SUMS" | cut -d' ' -f1)" ] && return 0
  log "staging GATE_OLD in $out/upgrade-old"
  rm -rf "$out/upgrade-old"
  sh "$e2e/scripts/upgrade-check/stage.sh" "$GATE_OLD" "$out/upgrade-old" > "$out/stage-old.log" 2>&1 || return 1
  echo "$GATE_OLD $(sha256sum "$GATE_OLD/SHA256SUMS" | cut -d' ' -f1)" > "$out/upgrade-old/.assets"
}
# The e2e server serves /host-exec from the checkout: the assets' host-exec while an e2e item runs.
swapped=
use_assets_host_exec() {
  [ -n "$swapped" ] && return 0
  d=$here/packages/host-exec/dist
  if [ -e "$d" ] && [ ! -L "$d" ]; then mv "$d" "$out/host-exec-dist.checkout"; fi
  rm -f "$d" && ln -s "$stage/host-exec" "$d"
  swapped=1
}
use_checkout_host_exec() {
  [ -n "$swapped" ] || return 0
  d=$here/packages/host-exec/dist
  rm -f "$d"
  [ -d "$out/host-exec-dist.checkout" ] && mv "$out/host-exec-dist.checkout" "$d"
  swapped=
}
cleanup() {
  use_checkout_host_exec
  [ -n "${wrangler:-}" ] && kill -- "-$wrangler" 2>/dev/null
  [ -n "${watcher:-}" ] && kill "$watcher" 2>/dev/null
  return 0
}
trap cleanup EXIT INT TERM

# The tool tarballs of tools-local, one per tool of webpod-tools' scripts/tools/: toolbuild's, else GATE_TOOLS', else npm's latest
# (downloaded once into <out>/npm-tools/). Staged once per run of the script.
tooled=
tool_pkgs() {
  [ -n "$tooled" ] && return 0
  p=$out/tool-pkgs
  rm -rf "$p" && mkdir -p "$p" "$out/npm-tools"
  : > "$p/from.txt"
  # (tj: the shell's variables are global, and nodefast's loop that calls this has a t)
  for tj in "$tools"/*/tool.json; do
    [ -f "$tj" ] || { echo "no webpod-tools checkout at $tools (WEBPOD_TOOLS): no tool packages" >&2; break; }
    tool=$(basename "$(dirname "$tj")")
    f= from=
    for d in "$out/toolbuild/out" "${GATE_TOOLS:-}" "$out/npm-tools"; do
      [ -n "$d" ] && f=$(ls "$d"/webpodjs-tool-"$tool"-[0-9]*.tgz 2>/dev/null | tail -1) && [ -n "$f" ] && from=$d && break
    done
    if [ -z "$f" ]; then
      # (a tool npm has not got at all, toolbuild's not built: its cases skip, "no <tool> package")
      (cd "$out/npm-tools" && npm pack -s "@webpodjs/tool-$tool" > /dev/null) || { echo "$tool none" >> "$p/from.txt"; continue; }
      f=$(ls "$out/npm-tools"/webpodjs-tool-"$tool"-[0-9]*.tgz | tail -1) from=$out/npm-tools
    fi
    cp "$f" "$p/" && echo "$(basename "$f") $from" >> "$p/from.txt"
  done
  # images/node-fast, images/node, tools/tree.bin (the assets' npm tree, the assets' wpm after it), tools/pkgs/
  sh "$e2e/scripts/stage-tools.sh" "$stage/images/node-fast" "$stage/host-exec/tree.bin" "$p" "$out/roots/tools" "$stage/images/node" > "$out/stage-tools.log" 2>&1 && tooled=1
}

item_sums() {
  l=$out/sums.log
  # (the images' files as assets of their own, webpod-image-<name>-<version>--<path>, from 0.4.0: the .tar.zst have them
  # too, so a directory without them is checked without them)
  (cd "$assets" && for s in SHA256SUMS SHA256SUMS.images; do [ ! -f "$s" ] || { grep -v '  webpod-image-[^ ]*--' "$s"; for f in $(sed -n 's/^[0-9a-f]*  \(webpod-image-[^ ]*--[^ ]*\)$//p' "$s"); do [ -f "$f" ] && grep "  $f\$" "$s"; done; } | sha256sum -c - || exit 1; done) > "$l" 2>&1 && record sums pass "$(grep -c ': OK$' "$l") files OK" "$l" || record sums fail "$(grep -vc ': OK$' "$l") not OK" "$l"
}

item_versions() {
  l=$out/versions.log
  # the check of the sites' check-versions.mjs (release/0.2.5), for every list
  node -e '
    const { readFileSync } = require("fs"), { execFileSync } = require("child_process");
    const n = (v) => v.split(".").map(Number), older = (a, b) => { const x = n(a), y = n(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
    const published = [].concat(JSON.parse(execFileSync("npm", ["view", "@webpodjs/sdk", "versions", "--json"], { encoding: "utf8" }))).filter((v) => !v.includes("-"));
    let bad = 0;
    for (const f of process.argv.slice(1)) {
      const listed = readFileSync(f, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
      const oldest = listed.reduce((a, v) => (older(v, a) ? v : a));
      const missing = published.filter((v) => !older(v, oldest) && !listed.includes(v));
      console.log(f.replace(/.*\/([^/]+\/versions)$/, "$1") + ": " + listed[0] + " to " + listed[listed.length - 1] + (missing.length ? ", lacks " + missing.join(", ") : ", every published version"));
      if (missing.length) bad++;
    }
    process.exit(bad ? 1 : 0);' "$sandbox/versions" "$execsite/versions" > "$l" 2>&1 && record versions pass "$(tr '\n' ';' < "$l" | sed 's/;$//; s/;/; /g')" "$l" \
    || record versions fail "$(tr '\n' ';' < "$l" | sed 's/;$//; s/;/; /g')" "$l"
}

item_tree() {
  l=$out/tree; mkdir -p "$l"
  use_checkout_host_exec
  if [ -z "${GATE_SKIP_BUILD:-}" ]; then
    log "tree: building the checkout"
    (cd "$here" && npm run build && sh packages/fs-worker/build.sh && sh packages/net-worker/build.sh && npm run build -w @webpodjs/host-exec \
      && cargo build -q -p webpod-agent -p webpod-relay) > "$l/build.log" 2>&1 || { record tree fail "the build failed" "$l/build.log"; return; }
  fi
  ok=1
  # (every crate's tests, a failure in one too)
  (cd "$here" && cargo test -q --no-fail-fast -p webpod-fs -p webpod-net -p webpod-agent) > "$l/cargo-test.log" 2>&1 || ok=
  detail="cargo test $(grep -o 'test result: [a-zA-Z]*\. [0-9]* passed; [0-9]* failed' "$l/cargo-test.log" | awk '{p += $4; f += $6} END {print p " passed, " f " failed"}')"
  # SIGHUP ignored (the script run under nohup) is inherited by the agent's children: webpod-agent's
  # children_get_default_signal_dispositions fails then (the agent resets only what pod-init's `&` ignores)
  case $(sed -n 's/^SigIgn:[[:space:]]*//p' /proc/$$/status 2>/dev/null) in
    *[13579bdfBDF]) detail="$detail (SIGHUP is ignored here, nohup's: webpod-agent's children_get_default_signal_dispositions fails so; run the script without nohup, e.g. under setsid)" ;;
  esac
  (cd "$here" && cargo clippy -q -p webpod-fs -p webpod-net -p webpod-agent --all-targets -- -D warnings && cargo clippy -q -p webpod-fs-wasm -p webpod-net-wasm --target wasm32-unknown-unknown -- -D warnings \
    && cargo fmt --check -p webpod-fs -p webpod-net -p webpod-agent) > "$l/clippy.log" 2>&1 && detail="$detail; clippy, fmt clean" || { ok=; detail="$detail; clippy or fmt not clean"; }
  for p in abi sdk host-exec; do
    (cd "$here/packages/$p" && WEBPOD_AGENT_BIN="$target/debug/webpod-agent" npm test) > "$l/$p.log" 2>&1 || ok=
    detail="$detail; $p $(grep -E '^# (pass|fail) ' "$l/$p.log" | awk '{print $3 " " $2}' | tr '\n' ' ' | sed 's/ $//')"
  done
  # the assets' packages against this build (a candidate's are its commit's build): their files but the npm tree, the
  # assets' version read as this tree's (scripts/release/version.mjs sets it for the build), source maps but mappings
  if stage_assets; then
    same=
    for p in sdk fs-worker net-worker host-exec; do
      n=$(node -e '
        const fs = require("fs"), path = require("path"), [a, b, v, mine, log] = process.argv.slice(1), bad = [];
        const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
        const files = new Set([...walk(a).map((f) => path.relative(a, f)), ...walk(b).map((f) => path.relative(b, f))]);
        for (const f of [...files].sort()) {
          if (f === "tree.bin") continue;
          const x = fs.existsSync(path.join(a, f)) ? fs.readFileSync(path.join(a, f)) : null, y = fs.existsSync(path.join(b, f)) ? fs.readFileSync(path.join(b, f)) : null;
          const same = (x, y) => x.equals(y) || x.toString("latin1") === y.toString("latin1").split(v).join(mine);
          // a source map: its mappings move with the version'"'"'s length
          const unmapped = (z) => { const m = JSON.parse(z); delete m.mappings; return Buffer.from(JSON.stringify(m)); };
          if (x && y && (same(x, y) || (f.endsWith(".map") && same(unmapped(x), unmapped(y))))) continue;
          bad.push(f + (x ? (y ? " differs" : " only in this build") : " only in the assets"));
        }
        fs.writeFileSync(log, bad.join("\n") + (bad.length ? "\n" : ""));
        console.log(bad.length);' "$here/packages/$p/dist" "$stage/$p" "$version" "$(node -p "require('$here/packages/sdk/package.json').version")" "$l/dist-$p.diff")
      [ "$n" = 0 ] && same="$same $p" || same="$same $p ($n files differ)"
    done
    detail="$detail; the assets' dists against this build:$same"
  fi
  [ -n "$ok" ] && record tree pass "$detail" "$l" || record tree fail "$detail" "$l"
}

# link_assets <item> <package>...: the assets' builds of those packages for the checkout's tests, where it has none of
# its own (a worktree made for the gate), into $linked; unlink_assets removes them and says so in $detail
link_assets() {
  la_item=$1; shift
  linked=
  # (not in $d or $i: stage_assets and the items' loop set them)
  for la_pkg in "$@"; do
    [ -e "$here/packages/$la_pkg/dist" ] && continue
    stage_assets || { record "$la_item" fail "staging failed" "$out/stage.log"; return 1; }
    ln -s "$stage/$la_pkg" "$here/packages/$la_pkg/dist" && linked="$linked $here/packages/$la_pkg/dist"
  done
}
unlink_assets() {
  # shellcheck disable=SC2086
  [ -n "$linked" ] && rm -f $linked && detail="$detail (the assets' $*)"
  linked=
}

item_harness() {
  l=$out/harness; mkdir -p "$l"
  use_checkout_host_exec
  # test/run.mjs runs packages/host-exec/dist, and packages/net-worker/dist for --net
  link_assets harness host-exec net-worker || return
  ok=1; detail=
  for b in $browsers; do
    (cd "$here/packages/host-exec" && BROWSERS=$b node test/run.mjs) > "$l/$b.log" 2>&1 || ok=
    detail="$detail$(grep -E "^$b: " "$l/$b.log" | tail -1); "
  done
  (cd "$here/packages/host-exec" && BROWSERS=$(echo $browsers | tr ' ' ,) node test/run.mjs --net) > "$l/net.log" 2>&1 || ok=
  detail="$detail--net: $(grep -E '^[a-z]+: [0-9]+/[0-9]+' "$l/net.log" | tr '\n' ' ' | sed 's/ $//')"
  unlink_assets host-exec and net Worker
  [ -n "$ok" ] && record harness pass "$detail" "$l" || record harness fail "$detail" "$l"
}

item_harness_native() {
  l=$out/harness-native; mkdir -p "$l"
  use_checkout_host_exec
  link_assets harness-native host-exec net-worker || return
  ok=1; detail=
  (cd "$here/packages/host-exec" && node test/run.mjs --native) > "$l/native.log" 2>&1 || ok=
  detail="$(grep -E '^native ' "$l/native.log" | tail -1)"
  (cd "$here/packages/host-exec" && node test/run.mjs --native --net) > "$l/native-net.log" 2>&1 || ok=
  detail="$detail; --native --net: $(grep -E '^native ' "$l/native-net.log" | tail -1)"
  # (the cases' expected output is of that node: another one fails some)
  want=$(node -p "require('$here/packages/host-exec/node-version.json').version")
  [ "$(node -p 'process.versions.node')" = "$want" ] || detail="$detail; this node is not node-version.json's v$want"
  # (as the node images' processes: stat-chmod-elsewhere gives a file to another user)
  [ "$(id -u)" = 0 ] || detail="$detail; not run as root"
  unlink_assets host-exec and net Worker
  [ -n "$ok" ] && record harness-native pass "$detail" "$l" || record harness-native fail "$detail" "$l"
}

# fsw_run <log> <browser> [env...]: test/browser.mjs in <browser>, into <log>.log, what it said in $said; WebKit's run
# once more when it fails (its page gone now and then), into <log>-again.log, which counts
fsw_run() {
  fl=$1 fb=$2; shift 2
  (cd "$here/packages/fs-worker" && env "$@" node test/browser.mjs "$fb") > "$l/$fl.log" 2>&1; rc=$?
  said="$(grep -c '^ok' "$l/$fl.log") ok, $(grep -c '^FAIL ' "$l/$fl.log") failed"
  [ $rc -ne 0 ] && [ "$fb" = webkit ] || return $rc
  (cd "$here/packages/fs-worker" && env "$@" node test/browser.mjs "$fb") > "$l/$fl-again.log" 2>&1; rc=$?
  said="$said, again $(grep -c '^ok' "$l/$fl-again.log") ok, $(grep -c '^FAIL ' "$l/$fl-again.log") failed"
  return $rc
}

item_fsw() {
  l=$out/fsw; mkdir -p "$l"
  use_checkout_host_exec
  # test/browser.mjs serves packages/fs-worker/dist and packages/sdk/dist
  link_assets fsw fs-worker sdk || return
  ok=1; detail=
  for b in $browsers; do
    fsw_run "$b" "$b" || ok=
    detail="$detail$b $said; "
  done
  case " $browsers " in *" webkit "*)
    fsw_run webkit-profile webkit PROFILE=1 || ok=
    detail="$detail""webkit, persistent profile $said" ;;
  esac
  unlink_assets FS Worker and SDK
  [ -n "$ok" ] && record fsw pass "$detail" "$l" || record fsw fail "$detail" "$l"
}

# maps_watch <file>: the most memory mappings a WebKit web process (WPEWebProcess) has had, into <file>, every 5 s
max_maps=$(cat /proc/sys/vm/max_map_count 2>/dev/null || echo "?")
maps_watch() {
  m=0
  while :; do
    for p in $(pgrep -x WPEWebProcess); do
      n=$(wc -l 2> /dev/null < "/proc/$p/maps") || continue
      [ "$n" -gt "$m" ] && m=$n && echo "$m" > "$1"
    done
    sleep 5
  done
}

# copies: the copies of new files WebKit's createWritable left in TMPDIR (Linux WebKit, whose quota is under 2 GiB,
# still writes new files so), "<files> <MB>"
copies() { find "$TMPDIR" -maxdepth 1 -name 'FileSystemWritableStream*' -type f -printf '%s\n' 2>/dev/null | awk '{ n++; s += $1 } END { printf "%d %d\n", n, s / 1048576 }'; }

# e2e_run <item> <roots> [env...] -- <playwright args>: each browser, --workers=1, its traces in <item>/results-<browser>
e2e_run() {
  name=$1 roots=$2; shift 2
  envs=
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs="$envs $1"; shift; done
  shift
  l=$out/$name; mkdir -p "$l"
  stage_assets || { record "$name" fail "staging failed" "$out/stage.log"; return; }
  use_assets_host_exec
  b=$(busy 4173 4174 4175 4176 4177 4178)
  [ -z "$b" ] || { record "$name" fail "port $b in use: a server left running (Playwright would use it)" ""; return; }
  ok=1; detail=${GATE_E2E_SHARD:+shard $GATE_E2E_SHARD: }
  : > "$l/failed.txt"
  for b in $browsers; do
    [ "$b" = webkit ] && { rm -f "$l/webkit-maps.txt"; maps_watch "$l/webkit-maps.txt" & watcher=$!; copies0=$(copies); }
    # shellcheck disable=SC2086
    env WEBPOD_E2E_POD=1 WEBPOD_E2E_ROOTS="$roots" WEBPOD_E2E_SDK="$stage/sdk" $envs sh -c 'cd "$1" && shift && npx playwright test "$@"' _ "$e2e" "$@" --project="$b" --workers=1 ${GATE_E2E_SHARD:+--shard="$GATE_E2E_SHARD"} --output="$l/results-$b" > "$l/$b.log" 2>&1 || ok=
    # (a shard can have no tests: Playwright's shards are of files)
    c=$(counts "$l/$b.log"); detail="$detail$b: ${c:-no tests}"
    if [ -n "${watcher:-}" ]; then
      kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; watcher=
      detail="$detail, a web process's most mappings $(cat "$l/webkit-maps.txt" 2>/dev/null || echo "?") (vm.max_map_count $max_maps)"
      c=$(copies); detail="$detail, $(( ${c%% *} - ${copies0%% *} )) createWritable copies left in TMPDIR (${c#* } MB in all)"
    fi
    detail="$detail; "
    failures "$l/$b.log" >> "$l/failed.txt"
  done
  [ -s "$l/failed.txt" ] && detail="$detail$(wc -l < "$l/failed.txt") listed in $name/failed.txt; "
  [ -n "${note:-}" ] && detail="$detail$note"; note=
  [ -n "$ok" ] && record "$name" pass "${detail%; }" "$l" || record "$name" fail "${detail%; }" "$l"
}

# The specs whose pods need node in the guest (node-fast as images/base): nodefast's; e2e runs the others on base.
NODEFAST_SPECS="guest-arith pod-tabs header-bytes host-exec host-exec-loops pod-dns host-listen curl-pod cpython-pod"

# (the published boot snapshot case needs base's snapshot made with --data 256: bsnap)
item_e2e() {
  stage_assets && use_assets_host_exec || { record e2e fail "staging failed" "$out/stage.log"; return; }
  # pyodide-pod.spec's Pyodide (the tool package, flask, fastapi and uvicorn from its pip) in the roots
  if [ -f "$e2e/tests/pyodide-pod.spec.ts" ] && [ ! -f "$out/roots/full/pyo/site.tar" ]; then
    tool_pkgs && sh "$e2e/scripts/stage-pyodide.sh" "$(ls "$out"/tool-pkgs/webpodjs-tool-pyodide-*.tgz)" "$out/roots/full" > "$out/stage-pyodide.log" 2>&1 \
      || { record e2e fail "staging Pyodide failed" "$out/stage-pyodide.log"; return; }
  fi
  # (tools-pod, yarn-pod and preview-sandbox: their own items)
  specs=
  for f in "$e2e"/tests/*.spec.ts; do
    n=$(basename "$f" .spec.ts)
    case " $NODEFAST_SPECS tools-pod yarn-pod preview-sandbox " in *" $n "*) ;; *) specs="$specs tests/$n.spec.ts" ;; esac
  done
  # shellcheck disable=SC2086
  e2e_run e2e "$out/roots/full" -- $specs --grep-invert "published boot snapshot"
}

item_nodefast() {
  stage_assets && use_assets_host_exec || { record nodefast fail "staging failed" "$out/stage.log"; return; }
  # curl-pod's and cpython-pod's package, <root>/<tool>/tool.tgz (scripts/stage-tool.sh): tool_pkgs' (toolbuild's)
  for t in curl cpython; do
    [ -f "$e2e/tests/$t-pod.spec.ts" ] && [ -f "$e2e/scripts/stage-tool.sh" ] || continue
    tool_pkgs || { record nodefast fail "staging the tool packages failed" "$out/stage-tools.log"; return; }
    f=$(ls "$out"/tool-pkgs/webpodjs-tool-"$t"-[0-9]*.tgz 2>/dev/null | tail -1)
    if [ -n "$f" ]; then sh "$e2e/scripts/stage-tool.sh" "$t" "$f" "$out/roots/nf" > /dev/null; note="${note:+$note, }$t-pod on $(basename "$f")"
    else note="${note:+$note, }no $t package for $t-pod"; fi
  done
  specs=
  for n in $NODEFAST_SPECS; do [ -f "$e2e/tests/$n.spec.ts" ] && specs="$specs tests/$n.spec.ts"; done
  # shellcheck disable=SC2086
  e2e_run nodefast "$out/roots/nf" -- $specs
}

item_toolbuild() {
  l=$out/toolbuild; mkdir -p "$l/npm"
  [ -f "$tools/build.sh" ] || { record toolbuild fail "no webpod-tools checkout at $tools (WEBPOD_TOOLS)" ""; return; }
  todo=
  for t in "$tools"/*/tool.json; do
    tool=$(basename "$(dirname "$t")")
    v=$(node -p "const t = require('$t'); t.version + '-wp.' + t.revision")
    case " ${GATE_TOOLBUILD:-} " in
      "  ") npm view "@webpodjs/tool-$tool@$v" version > /dev/null 2>&1 || todo="$todo $tool" ;;
      *" all "*|*" $tool "*) todo="$todo $tool" ;;
    esac
  done
  [ -n "$todo" ] || { record toolbuild skip "npm has every tool package at its tool.json version (GATE_TOOLBUILD=all builds them all)" ""; return; }
  rm -rf "$l/out"
  tooled= # (the tool tarballs staged again, with these)
  ok=1; detail=; new=
  for tool in $todo; do
    log "toolbuild: $tool"
    sh "$tools/build.sh" "$tool" "$l/out" > "$l/$tool.log" 2>&1 || { ok=; detail="$detail $tool: the build failed;"; continue; }
    f=$(ls "$l/out"/webpodjs-tool-"$tool"-[0-9]*.tgz | tail -1)
    v=$(basename "$f" .tgz); v=${v#webpodjs-tool-"$tool"-}
    b= why=
    if npm view "@webpodjs/tool-$tool@$v" version > /dev/null 2>&1; then
      want=$(cd "$l/npm" && npm pack -s "@webpodjs/tool-$tool@$v") && b=$(node "$tools/content-digest.mjs" "$l/npm/$want" | cut -d' ' -f1); from=npm
    else
      # the reviewed build: its sha256 in GATE_TOOLS/SHA256SUMS (built at this commit: the same bytes), its tarball in
      # GATE_TOOLS, or its line in GATE_TOOLS/DIGESTS (content-digest.mjs's output)
      new="$new $f"; from=reviewed
      sum=$(awk -v f="webpodjs-tool-$tool-$v.tgz" '$2 == f || $2 == "*" f { print $1 }' "${GATE_TOOLS:-/nonexistent}/SHA256SUMS" 2>/dev/null)
      if [ -n "$sum" ]; then
        got=$(sha256sum "$f" | cut -d' ' -f1)
        echo "$tool $v: built sha256 $got, reviewed $sum" >> "$l/digests.txt"
        if [ "$got" = "$sum" ]; then detail="$detail $tool $v: the reviewed build's sha256;"; continue; fi
        # another sha256: built at another commit (the tarball has it), or other contents; its tarball or DIGESTS
        # line says which
        why=", built at another commit (another sha256)"
      fi
      want=$(ls "${GATE_TOOLS:-/nonexistent}"/webpodjs-tool-"$tool-$v".tgz 2>/dev/null)
      if [ -n "$want" ]; then b=$(node "$tools/content-digest.mjs" "$want" | cut -d' ' -f1)
      elif [ -f "${GATE_TOOLS:-/nonexistent}/DIGESTS" ]; then b=$(awk -v f="webpodjs-tool-$tool-$v.tgz" '$2 == f { print $1 }' "$GATE_TOOLS/DIGESTS"); fi
      if [ -z "$b" ] && [ -n "$sum" ]; then ok=; detail="$detail $tool $v: sha256 not the reviewed build's, and no tarball or DIGESTS line of it to compare the contents with;"; continue; fi
    fi
    if [ -z "$b" ]; then ok=; detail="$detail $tool $v: no $from build to compare with;"; continue; fi
    a=$(node "$tools/content-digest.mjs" "$f" | cut -d' ' -f1)
    echo "$tool $v: built $a, $from $b" >> "$l/digests.txt"
    if [ "$a" = "$b" ]; then detail="$detail $tool $v: the $from build's contents${why:-};"
    else ok=; detail="$detail $tool $v: contents differ from the $from build's (content-digest.mjs --files);"; fi
  done
  if [ -n "$new" ]; then
    # shellcheck disable=SC2086
    sh "$tools/publish.sh" --dry-run "$l/out/SHA256SUMS" $new > "$l/publish.log" 2>&1 && detail="$detail publish.sh --dry-run ok" || { ok=; detail="$detail publish.sh --dry-run failed"; }
  else detail="$detail nothing new to publish"; fi
  [ -n "$ok" ] && record toolbuild pass "${detail# }" "$l" || record toolbuild fail "${detail# }" "$l"
}

# where tool_pkgs took the packages from: "3 built here, 8 npm" (tool-pkgs/from.txt)
tools_from() { awk -v b="$out/toolbuild/out" -v g="${GATE_TOOLS:-}" '{ k = $2 == b ? "built here" : $2 == g ? "GATE_TOOLS" : $2 == "none" ? "missing" : "npm"; n[k]++ } END { s = ""; for (k in n) s = s (s ? ", " : "") n[k] " " k; print s }' "$out/tool-pkgs/from.txt"; }

item_tools_local() {
  stage_assets && use_assets_host_exec && tool_pkgs || { record tools-local fail "staging failed" "$out/stage-tools.log"; return; }
  note="packages: $(tools_from) (tool-pkgs/from.txt)"
  # yarn-pod needs the same roots: node-fast and the assets' npm tree, which has yarn 1
  y=; [ -f "$e2e/tests/yarn-pod.spec.ts" ] && y=tests/yarn-pod.spec.ts
  # shellcheck disable=SC2086
  e2e_run tools-local "$out/roots/full:$out/roots/tools" -- tests/tools-pod.spec.ts $y --grep-invert "1000 git rev-parse"
}

item_tools_npm() {
  stage_assets && use_assets_host_exec && tool_pkgs || { record tools-npm fail "staging failed" "$out/stage-tools.log"; return; }
  e2e_run tools-npm "$out/roots/full:$out/roots/tools" WEBPOD_E2E_TOOLS_NPM=1 -- tests/tools-pod.spec.ts --grep-invert "1000 git rev-parse"
}

item_loop() {
  grep -q '1000 git rev-parse' "$e2e/tests/tools-pod.spec.ts" || { record loop skip "the tree's tools-pod.spec has no loop (test/t334-pod-loop)" ""; return; }
  stage_assets && use_assets_host_exec && tool_pkgs || { record loop fail "staging failed" "$out/stage-tools.log"; return; }
  e2e_run loop "$out/roots/full:$out/roots/tools" -- tests/tools-pod.spec.ts -g "1000 git rev-parse"
}

item_bsnap() {
  command -v qemu-system-x86_64 > /dev/null || { record bsnap skip "no qemu-system-x86_64" ""; return; }
  stage_assets || { record bsnap fail "staging failed" "$out/stage.log"; return; }
  l=$out/bsnap; mkdir -p "$l" "$out/roots/bsnap/images"
  wb=$target/release/webpod-build
  (cd "$here" && cargo build -q --release -p webpod-build) > "$l/build.log" 2>&1 || { record bsnap fail "cargo build -p webpod-build failed" "$l/build.log"; return; }
  rm -rf "$out/bsnap-base" && cp -a "$stage/images/base" "$out/bsnap-base" && rm -rf "$out/bsnap-base/boot"
  log "bsnap: webpod-build snapshot --data 256"
  "$wb" snapshot "$out/bsnap-base" --engine "$stage/engine" --data 256 > "$l/snapshot.log" 2>&1 || { record bsnap fail "webpod-build snapshot failed" "$l/snapshot.log"; return; }
  for d in engine fs-worker net-worker; do ln -sfn "$stage/$d" "$out/roots/bsnap/$d"; done
  ln -sfn "$out/bsnap-base" "$out/roots/bsnap/images/base"
  saved=$browsers; browsers=$(echo " $browsers " | sed 's/ webkit / /') # (its WebKit case is fixme)
  e2e_run bsnap "$out/roots/bsnap" -- tests/pod-boot.spec.ts -g "published boot snapshot"
  browsers=$saved
}

item_upgrade() {
  [ -n "${GATE_OLD:-}" ] || { record upgrade skip "GATE_OLD (the release before: its assets) not set" ""; return; }
  stage_assets || { record upgrade fail "staging failed" "$out/stage.log"; return; }
  l=$out/upgrade; mkdir -p "$l"
  stage_old || { record upgrade fail "staging GATE_OLD failed" "$out/stage-old.log"; return; }
  b=$(busy 4173)
  [ -z "$b" ] || { record upgrade fail "port 4173 in use" ""; return; }
  (cd "$e2e" && node scripts/upgrade-check/run.mjs --old "$out/upgrade-old" --new "$stage" --out "$l/results" --browsers "$(echo $browsers | tr ' ' ,)") > "$l/run.log" 2>&1 \
    && record upgrade pass "$(head -1 "$l/run.log" | sed 's#.*: same#same#'); $(tail -1 "$l/run.log")" "$l" \
    || record upgrade fail "$(head -1 "$l/run.log" | sed 's#.*: same#same#'); $(tail -1 "$l/run.log")" "$l"
}

item_resume() {
  [ -f "$e2e/scripts/resume-loop/run.mjs" ] || { record resume skip "the tree has no resume-loop" ""; return; }
  stage_assets || { record resume fail "staging failed" "$out/stage.log"; return; }
  l=$out/resume; mkdir -p "$l"
  b=$(busy 4174)
  [ -z "$b" ] || { record resume fail "port 4174 in use" ""; return; }
  ff=${GATE_FIREFOX:-$(command -v firefox || true)}
  (cd "$e2e" && node scripts/resume-loop/run.mjs --rel "$stage" --browsers "chromium${ff:+,moz-firefox}" ${ff:+--firefox "$ff"} --out "$l/results.json") > "$l/run.log" 2>&1
  rc=$?
  d="$(grep -E '^[a-z-]+: [0-9]+ boots' "$l/run.log" | tr '\n' ';' | sed 's/;$//; s/;/; /g')${ff:-; no stock Firefox (GATE_FIREFOX)}"
  [ $rc -eq 0 ] && record resume pass "$d" "$l" || record resume fail "$d" "$l"
}

item_p9() {
  [ -n "${GATE_OLD:-}" ] || { record p9 skip "GATE_OLD (the release before: its assets) not set" ""; return; }
  [ -f "$e2e/scripts/p9-timing.mjs" ] || { record p9 skip "the tree has no p9-timing.mjs" ""; return; }
  stage_assets || { record p9 fail "staging failed" "$out/stage.log"; return; }
  stage_old || { record p9 fail "staging GATE_OLD failed" "$out/stage-old.log"; return; }
  l=$out/p9; mkdir -p "$l"
  b=$(busy 4179)
  [ -z "$b" ] || { record p9 fail "port 4179 in use" ""; return; }
  (cd "$e2e" && node scripts/p9-timing.mjs --old "$out/upgrade-old" --new "$stage" --browsers "$(echo $browsers | tr ' ' ,)" --rounds 3 --out "$l/results.json") > "$l/run.log" 2>&1 \
    && record p9 pass "$(grep -E '^[a-z]+: ' "$l/run.log" | tr '\n' ';' | sed 's/;$//; s/;/; /g')" "$l" \
    || record p9 fail "$(grep -E '^[a-z]+: ' "$l/run.log" | tr '\n' ';' | sed 's/;$//; s/;/; /g')" "$l"
}

item_sandbox() {
  stage_assets && use_assets_host_exec && tool_pkgs || { record sandbox fail "staging failed" "$out/stage-tools.log"; return; }
  l=$out/sandbox; mkdir -p "$l" "$out/roots/sdks"
  d=$sandbox
  [ -f "$d/build.sh" ] || { record sandbox fail "no webpod-sandbox checkout at $d (WEBPOD_SANDBOX)" ""; return; }
  [ -x "$d/node_modules/.bin/wrangler" ] || (cd "$d" && npm ci --no-audit --no-fund) > "$l/npm.log" 2>&1
  (cd "$d" && sh build.sh "$version" "$stage/sdk") > "$l/build.log" 2>&1 || { record sandbox fail "build.sh failed" "$l/build.log"; return; }
  sdks=
  for v in $(grep -v '^#' "$d/versions") "$version"; do
    rm -rf "$out/roots/sdks/$v" && mkdir -p "$out/roots/sdks/$v"
    if [ "$v" = "$version" ]; then cp -R "$stage/sdk/." "$out/roots/sdks/$v/"
    else (cd "$out/roots/sdks" && npm pack -s "@webpodjs/sdk@$v" > /dev/null && tar -xzf "webpodjs-sdk-$v.tgz" -C "$v" --strip-components=2 package/dist && rm "webpodjs-sdk-$v.tgz"); fi
    sdks="$sdks,$v"
  done
  b=$(busy 8787)
  [ -z "$b" ] || { record sandbox fail "port 8787 in use" ""; return; }
  # its own process group (npx, wrangler, workerd, esbuild), ended as one
  (cd "$d" && exec setsid npx wrangler dev --var DOMAIN:localhost --port 8787 --local-upstream 0123456789abcdef0123456789abcdef.localhost:8787) > "$l/wrangler.log" 2>&1 &
  wrangler=$!
  i=0; while [ $i -lt 60 ] && [ -z "$(busy 8787)" ]; do sleep 1; i=$((i + 1)); done
  e2e_run sandbox "$out/roots/full:$out/roots/tools:$out/roots" "WEBPOD_E2E_SANDBOX=http://{id}.localhost:8787" "WEBPOD_E2E_SDKS=${sdks#,}" -- tests/preview-sandbox.spec.ts
  kill -- "-$wrangler" 2>/dev/null; wrangler=
}

item_smoke() {
  l=$out/smoke.log
  SMOKE_PREVIEW=${SMOKE_PREVIEW:-app} sh "$here/scripts/release/smoke.sh" "$assets" > "$l" 2>&1 && record smoke pass "$(grep -E '^\{"bootMs"' "$l" | tail -1 | cut -c1-200)" "$l" \
    || record smoke fail "$(tail -1 "$l" | cut -c1-200)" "$l"
}

log "gate $version: $items (browsers: $browsers) on $(git -C "$here" rev-parse --short HEAD), into $out; vm.max_map_count $max_maps"
for i in $items; do
  export TMPDIR="$out/tmp/$i"
  rm -rf "$TMPDIR" && mkdir -p "$TMPDIR"
  case $i in
    sums|versions|tree|harness|fsw|e2e|nodefast|toolbuild|loop|bsnap|resume|upgrade|p9|sandbox|smoke) "item_$i" ;;
    harness-native) item_harness_native ;;
    tools-local) item_tools_local ;;
    tools-npm) item_tools_npm ;;
    *) echo "unknown item $i" >&2 ;;
  esac
  [ -n "${GATE_KEEP_TMP:-}" ] || rm -rf "$TMPDIR"
done
use_checkout_host_exec
# --summary: the out dirs' lines of each item as one line
if [ -n "$summary" ]; then
  : > "$status"
  for i in $ALL_ITEMS; do
    for d in "$@"; do
      [ -f "$d/status.tsv" ] && awk -F'\t' -v i="$i" -v d="$(basename "$d")" '$1 == i { print $2 "\t" $3 "\t" ($4 == "" ? "" : d "/" $4) }' "$d/status.tsv"
    done | awk -F'\t' -v i="$i" '
      { r[$1] = 1; t = t (t == "" ? "" : "; ") $2; if ($3 != "") g = g (g == "" ? "" : ", ") $3 }
      END { if (NR) print i "\t" (r["fail"] ? "fail" : r["pass"] ? "pass" : "skip") "\t" t "\t" g }' >> "$status"
  done
fi
{
  echo "# Linux gate of $version on $(git -C "$here" rev-parse --short HEAD) ($(date -u +%Y-%m-%d); vm.max_map_count $max_maps)"
  echo
  echo "| Item | Result | | Log |"
  echo "|---|---|---|---|"
  # in the order of the items' list
  for i in $ALL_ITEMS; do
    grep "^$i	" "$status" | while IFS='	' read -r item res detail lg; do printf '| %s | **%s** | %s | %s |\n' "$item" "$res" "$detail" "${lg:+\`$lg\`}"; done
  done
} > "$out/summary.md"
cat "$out/summary.md"
! grep -q '	fail	' "$status"
