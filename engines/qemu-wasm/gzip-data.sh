#!/bin/sh
# Writes the gzip copy of an engine dist's guest package (engine-manifest.json's data, webpod-guest.data: 22 MB, 5.9
# gzipped) next to it and lists it in the manifest as `dataGzip`: CDNs do not compress application/octet-stream, so
# engine-worker.js fetches the copy where the browser has DecompressionStream, and the package itself otherwise.
# gzip (RFC 1952) with the package's size in the header's extra field, subfield "WP" (8 bytes, little-endian), as the
# SDK reads such copies; the ROM package's (romsData) too, as `romsDataGzip`. build.sh runs it; it also gives an
# engine dist built before one (rerunning it is harmless).
#
#   engines/qemu-wasm/gzip-data.sh DIST
set -eu
dist=${1:?usage: gzip-data.sh DIST}
python3 - "$dist" <<'PY'
import json, os, struct, sys, zlib
dist = sys.argv[1]
path = f"{dist}/engine-manifest.json"
m = json.load(open(path))
for key in ("data", "romsData"):
    if key not in m:
        continue
    data = open(f"{dist}/{m[key]}", "rb").read()
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    deflated = c.compress(data) + c.flush()
    extra = b"WP" + struct.pack("<HQ", 8, len(data))
    # FLG FEXTRA, MTIME 0, XFL 2 (the slowest), OS 255 (unknown)
    header = b"\x1f\x8b\x08\x04" + b"\x00" * 4 + b"\x02\xff" + struct.pack("<H", len(extra)) + extra
    trailer = struct.pack("<II", zlib.crc32(data) & 0xFFFFFFFF, len(data) & 0xFFFFFFFF)
    name = m[key] + ".gz"
    with open(f"{dist}/{name}", "wb") as f:
        f.write(header + deflated + trailer)
    m[key + "Gzip"] = name
    print(f"{name}: {len(data)} -> {len(header) + len(deflated) + len(trailer)} bytes")
json.dump(m, open(path, "w"), indent=2)
PY
