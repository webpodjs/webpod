#!/bin/sh
# Reproducible build of the QEMU-Wasm engine and the guest image.
#
#   engines/qemu-wasm/build.sh [OUT_DIR]      (default: engines/qemu-wasm/dist)
#
# Requires Docker with BuildKit. Set EXTRA_CA_DIR to a directory of *.crt files to trust inside the
# build containers (needed behind TLS-intercepting proxies).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/dist}
mkdir -p "$out/guest"
ca_ctx=""
if [ -n "${EXTRA_CA_DIR:-}" ]; then
  ca_ctx="--build-context extra-ca=$EXTRA_CA_DIR"
fi
# shellcheck disable=SC2086
docker buildx build $ca_ctx --output "type=local,dest=$out/guest" "$here/guest"
# shellcheck disable=SC2086
docker buildx build $ca_ctx --build-context "guest=$out/guest" --output "type=local,dest=$out" "$here"
ls -l "$out"
