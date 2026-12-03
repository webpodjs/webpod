#!/bin/sh
# Builds dist/ (build.sh: every version in versions, plus <version> from its release assets), uploads the new
# version's images to the R2 bucket, then deploys the Worker with dist/public as its static assets. Versions add up:
# older ones stay, for apps still on them; their images are in R2 from their own deploy.
# Usage: deploy/webpodexec-top/deploy.sh [<version> <release assets dir>] [--local]
#   --local: build, and the images into the local R2 of `wrangler dev`, without deploying.
# Needs `npx wrangler login` (or CLOUDFLARE_API_TOKEN), gh logged in (older versions' assets) and the bucket:
#   npx wrangler r2 bucket create webpod-exec
set -eu
cd "$(dirname "$0")"
where=--remote
args=""
for a in "$@"; do
  case "$a" in
    --local) where=--local ;;
    *) args="$args $a" ;;
  esac
done
# A deploy rebuilds the site from versions: every SDK version published from the oldest one listed on must be there.
# shellcheck disable=SC2086
[ "$where" = --local ] || node ../check-versions.mjs versions $args
# shellcheck disable=SC2086
sh build.sh $args
bucket=$(sed -n 's/^bucket_name = "\(.*\)"/\1/p' wrangler.toml)
ctype() {
  case "$1" in
    *.json) echo application/json ;;
    *) echo application/octet-stream ;;
  esac
}
(cd dist/r2 && find . -type f | sed 's|^\./||' | sort) | while read -r key; do
  echo "== r2 $bucket/$key ($(du -h "dist/r2/$key" | cut -f1))"
  npx wrangler r2 object put "$bucket/$key" --file "dist/r2/$key" --content-type "$(ctype "$key")" $where
done
[ "$where" = --local ] && exit 0
npx wrangler deploy
# shellcheck disable=SC2086
set -- $args
if [ -n "${1:-}" ]; then
  v=${1#v}
  grep -qx "$v" versions || { echo "$v" >> versions && echo "== added $v to versions: commit it"; }
fi
