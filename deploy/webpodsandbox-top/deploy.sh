#!/bin/sh
# Builds the static assets (build.sh: every version in versions, plus <version> if given) and
# deploys the Worker with them. Versions add up: older ones stay, for apps still on them.
# Usage: deploy/webpodsandbox-top/deploy.sh [<version> [<@webpodjs/sdk dist>]] [--local]
#   --local: only build, for `wrangler dev` (README.md, "Local check").
# Needs `npx wrangler login` (or CLOUDFLARE_API_TOKEN). A new version is added to versions once it
# is deployed: commit that file.
set -eu
cd "$(dirname "$0")"
local=""
args=""
for a in "$@"; do
  case "$a" in
    --local) local=1 ;;
    *) args="$args $a" ;;
  esac
done
# A deploy rebuilds the site from versions: every SDK version published from the oldest one listed on must be there.
# shellcheck disable=SC2086
[ -n "$local" ] || node ../check-versions.mjs versions $args
# shellcheck disable=SC2086
sh build.sh $args
[ -n "$local" ] && exit 0
npx wrangler deploy
# shellcheck disable=SC2086
set -- $args
if [ -n "${1:-}" ]; then
  v=${1#v}
  grep -qx "$v" versions || { echo "$v" >> versions && echo "== added $v to versions: commit it"; }
fi
