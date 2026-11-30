#!/bin/sh
# Uploads dist/r2 (build.sh) to the R2 bucket, then deploys the Worker with dist/public as its
# static assets. Usage: deploy/webpod-top/deploy.sh [--local]
#   --local: into the local R2 that `wrangler dev` uses (.wrangler/state), without deploying.
# Needs `npx wrangler login` (or CLOUDFLARE_API_TOKEN) and the bucket: npx wrangler r2 bucket create webpod-demo
set -eu
cd "$(dirname "$0")"
bucket=$(sed -n 's/^bucket_name = "\(.*\)"/\1/p' wrangler.toml)
where=--remote
[ "${1:-}" = --local ] && where=--local
[ -d dist/r2 ] && [ -d dist/public ] || { echo "run build.sh first" >&2; exit 1; }
ctype() {
  case "$1" in
    *.json) echo application/json ;;
    *.wasm) echo application/wasm ;;
    *.js) echo "text/javascript; charset=utf-8" ;;
    *) echo application/octet-stream ;;
  esac
}
(cd dist/r2 && find . -type f | sed 's|^\./||' | sort) | while read -r key; do
  echo "== r2 $bucket/$key ($(du -h "dist/r2/$key" | cut -f1))"
  npx wrangler r2 object put "$bucket/$key" --file "dist/r2/$key" --content-type "$(ctype "$key")" $where
done
[ "$where" = --local ] && exit 0
npx wrangler deploy
