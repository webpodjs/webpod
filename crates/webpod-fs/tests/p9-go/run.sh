#!/bin/sh
# Runs the 9P2000.L server example against an independent Go client (hugelgupf/p9).
# Requires Go and network access for the module download.
set -eu
cd "$(dirname "$0")"
sock=$(mktemp -u /tmp/webpod-p9.XXXXXX.sock)
cargo build -q -p webpod-fs --example p9_serve
../../../../target/debug/examples/p9_serve "$sock" 2>/dev/null &
srv=$!
trap 'kill $srv 2>/dev/null; rm -f "$sock"' EXIT
while [ ! -S "$sock" ]; do sleep 0.1; done
go mod tidy >/dev/null 2>&1
go run . "$sock"
