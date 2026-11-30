#!/bin/sh
# Uploads one SDK version's preview origin files to the R2 bucket, under v<version>/, then deploys
# the Worker. Versions add up: older ones stay, for apps still on them.
# Usage: deploy/sandbox-webpod-top/deploy.sh <version> [<@webpodjs/sdk dist>] [--local]
#   <@webpodjs/sdk dist>: default packages/sdk/dist (npm run build, after scripts/release/version.mjs
#   for a release); a release's npm package works too (package/dist of webpod-sdk-<version>.tgz).
#   --local: into the local R2 that `wrangler dev` uses, without deploying.
# Needs `npx wrangler login` (or CLOUDFLARE_API_TOKEN) and the bucket:
#   npx wrangler r2 bucket create webpod-sandbox
set -eu
here=$(cd "$(dirname "$0")" && pwd)
version=${1:?usage: deploy.sh <version> [<sdk dist>] [--local]}
version=${version#v}
dist=$here/../../packages/sdk/dist
where=--remote
for a in "${2:-}" "${3:-}"; do
  case "$a" in
    --local) where=--local ;;
    "") ;;
    *) dist=$a ;;
  esac
done
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || { echo "not a version: $version" >&2; exit 1; }
for f in preview-relay.html preview-relay.js preview-serviceworker.js; do
  [ -f "$dist/$f" ] || { echo "no $f in $dist (build the SDK)" >&2; exit 1; }
done
# The SDK's VERSION must be this version: its default relay URL names the directory.
grep -q "VERSION = \"$version\"" "$dist/index.js" || echo "warning: $dist/index.js is not VERSION $version" >&2
cd "$here"
bucket=$(sed -n 's/^bucket_name = "\(.*\)"/\1/p' wrangler.toml)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Any app may embed these origins: their names are random per preview, and browsers partition
# their service workers by the embedding site.
printf '{ "hosts": ["*"] }\n' > "$tmp/webpod-preview.json"
put() { # put <file> <name> <type>
  echo "== r2 $bucket/v$version/$2"
  npx wrangler r2 object put "$bucket/v$version/$2" --file "$1" --content-type "$3" $where
}
put "$dist/preview-relay.html" preview-relay.html "text/html; charset=utf-8"
put "$dist/preview-relay.js" preview-relay.js "text/javascript; charset=utf-8"
put "$dist/preview-serviceworker.js" preview-serviceworker.js "text/javascript; charset=utf-8"
put "$tmp/webpod-preview.json" webpod-preview.json application/json
[ "$where" = --local ] && exit 0
npx wrangler deploy
