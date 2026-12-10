#!/bin/sh
# Reproducible build of the QEMU-Wasm engine and the guest image.
#
#   engines/qemu-wasm/build.sh [OUT_DIR]      (default: engines/qemu-wasm/dist)
#
# Requires Docker with BuildKit, and cargo with the x86_64-unknown-linux-musl target for the guest
# agent (rustup target add x86_64-unknown-linux-musl); without it the guest is built without the
# agent. Set EXTRA_CA_DIR to a directory of *.crt files to trust inside the build containers
# (needed behind TLS-intercepting proxies). BUILDX_CACHE=gha caches both builds in the GitHub
# Actions cache (one scope each). ENGINE_COROUTINES=fiber builds the Asyncify fiber coroutines
# instead of the default thread coroutines (no Asyncify). TB_REGIONS=N sets the default number
# of TBs per region (tb-regions.js, default 16; 0 = one wasm module per TB).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
out=${1:-$here/dist}
mkdir -p "$out/guest" "$out/agent"
cache() {
  if [ "${BUILDX_CACHE:-}" = gha ]; then
    echo "--cache-from type=gha,scope=$1 --cache-to type=gha,scope=$1,mode=max"
  fi
}
ca_ctx=""
if [ -n "${EXTRA_CA_DIR:-}" ]; then
  ca_ctx="--build-context extra-ca=$EXTRA_CA_DIR"
fi
musl=x86_64-unknown-linux-musl
if command -v cargo >/dev/null 2>&1 && rustup target list --installed 2>/dev/null | grep -qx $musl; then
  (cd "$repo" && cargo build -p webpod-agent --release --target $musl)
  cp "$repo/target/$musl/release/webpod-agent" "$out/agent/webpod-agent"
else
  echo "build.sh: no cargo/$musl target, building the guest without webpod-agent" >&2
  rm -f "$out/agent/webpod-agent"
fi
# shellcheck disable=SC2086
docker buildx build $(cache webpod-guest) $ca_ctx --build-context "agent=$out/agent" --output "type=local,dest=$out/guest" "$here/guest"
# shellcheck disable=SC2086
docker buildx build $(cache webpod-engine) $ca_ctx ${EXTRA_LDFLAGS:+--build-arg "EXTRA_LDFLAGS=$EXTRA_LDFLAGS"} --build-arg "ENGINE_COROUTINES=${ENGINE_COROUTINES:-threads}" \
  ${TB_REGIONS:+--build-arg TB_REGIONS=$TB_REGIONS} --build-context "guest=$out/guest" --output "type=local,dest=$out" "$here"
# The file packager output as an ES module: the engine Worker imports it instead of eval'ing it.
sh "$here/guest-load-module.sh" "$out"
# The guest package's gzip copy, which the engine Worker fetches instead where the browser decodes gzip.
sh "$here/gzip-data.sh" "$out"
# Bind the manifest to this build: snapshots record these and refuse to restore elsewhere.
commit=$(git -C "$repo" rev-parse HEAD 2>/dev/null || echo unknown)
dirty=$(git -C "$repo" status --porcelain -- engines crates/webpod-agent crates/webpod-agent-proto 2>/dev/null | head -c1)
python3 - "$out" "$commit${dirty:+-dirty}" <<'PY'
import hashlib, json, sys
out, commit = sys.argv[1], sys.argv[2]
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
path = f"{out}/engine-manifest.json"
m = json.load(open(path))
m["build"] = {"commit": commit, "wasm": sha(f"{out}/{m['wasm']}")}
m["kernel"] = {"vmlinux": sha(f"{out}/guest/vmlinux"), "initramfs": sha(f"{out}/guest/initramfs.cpio")}
# The guest's initramfs holds before the data disk for the host's go line (guest/init): feature hold.
m["features"] = sorted(set(m.get("features", [])) | {"hold"})
json.dump(m, open(path, "w"), indent=2)
PY
ls -l "$out"
