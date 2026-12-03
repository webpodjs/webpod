#!/bin/sh
# Builds dist/public, the static assets of *.webpodsandbox.top: for every SDK version in versions,
# v<version>/ with preview-relay.html, preview-relay.js and preview-serviceworker.js (from that
# version's @webpodjs/sdk on npm) and webpod-preview.json; and _headers (headers.mjs). With <version>,
# also that version from <@webpodjs/sdk dist> (deploy.sh adds it to versions once it is deployed).
# Usage: deploy/webpodsandbox-top/build.sh [<version> [<@webpodjs/sdk dist>]]
#   <@webpodjs/sdk dist>: default packages/sdk/dist (npm run build, after scripts/release/version.mjs
#   for a release); a release's npm package works too (package/dist of webpodjs-sdk-<version>.tgz).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
new=${1:-}
new=${new#v}
dist=${2:-$here/../../packages/sdk/dist}
out=$here/dist/public
rm -rf "$here/dist"
mkdir -p "$out"
is_version() { echo "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; }
put() { # put <version> <directory with the SDK's files>
  mkdir -p "$out/v$1"
  for f in preview-relay.html preview-relay.js preview-serviceworker.js; do
    [ -f "$2/$f" ] || { echo "no $f in $2 (version $1)" >&2; exit 1; }
    cp "$2/$f" "$out/v$1/$f"
  done
  # Any app may embed these origins: their names are random per preview, and browsers partition
  # their service workers by the embedding site.
  printf '{ "hosts": ["*"] }\n' > "$out/v$1/webpod-preview.json"
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for v in $(grep -v '^#' "$here/versions"); do
  is_version "$v" || { echo "versions: not a version: $v" >&2; exit 1; }
  [ "$v" = "$new" ] && continue
  mkdir "$tmp/$v"
  (cd "$tmp/$v" && npm pack --silent "@webpodjs/sdk@$v" > /dev/null && tar -xzf "webpodjs-sdk-$v.tgz")
  put "$v" "$tmp/$v/package/dist"
done
if [ -n "$new" ]; then
  is_version "$new" || { echo "not a version: $new" >&2; exit 1; }
  # The SDK's VERSION must be this version: its default relay URL names the directory.
  # (dist/version.js; before 0.1.4 dist/index.js)
  grep -qs "VERSION = \"$new\"" "$dist/version.js" "$dist/index.js" || echo "warning: $dist/version.js is not VERSION $new" >&2
  put "$new" "$dist"
fi
# _headers, with the rules of the versions from 0.3.0 on (headers.mjs)
node "$here/headers.mjs" $(cd "$out" && ls -d v* | sed 's/^v//') > "$out/_headers"
echo "== dist/public: $(find "$out" -type f | wc -l) files, versions $(cd "$out" && ls -d v* | tr '\n' ' ')"
