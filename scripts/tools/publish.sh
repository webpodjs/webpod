#!/bin/sh
# Publishes reviewed tool packages (@webpodjs/tool-<name>, scripts/tools/README.md) to npm:
#   scripts/tools/publish.sh [--dry-run] [--otp <code>] <SHA256SUMS> <tgz>...
# Each tarball must be the one built for npm: its sha256 is checked against its line in SHA256SUMS ("<sha256>  <file>",
# as scripts/tools/build.sh writes it: develop's build, which content-digest.mjs compares with the reviewed one), and its
# package.json is an @webpodjs/tool-* package with a webpod manifest whose name and version match the file's name. Its
# sources must be in the sources repository (TOOL_SOURCES_REPO, https://github.com/mirrorange/webpod-tool-sources):
# a directory <tool>/<version>/ there (<tool>: the name after @webpodjs/tool-, <version>: the package's), which the
# package's webpod.source names (its tree/main/<tool>/<version> URL): a GPL package's source offer. Then, for each one
# that npm has not got at that version:
#   npm publish <tgz> --access public --tag latest
# (a -wp.N version is a prerelease to npm, which publishes one only with --tag), all of them first (one OTP, or npm's
# own prompt for one when --otp is not given), and then npm view checks dist.shasum (the tarball's sha1) and
# dist.integrity (its sha512) of each, waiting up to 5 minutes for a new package to show (npm takes a while). A version npm has already is not published again:
# its shasum must be this tarball's, else it stops. --dry-run checks and runs npm publish --dry-run. npm's own login
# (npm whoami) is the publisher's; this script reads no token.
set -eu
dry=
otp=
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) dry=--dry-run; shift ;;
    --otp) otp="--otp=$2"; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] || { echo "usage: $0 [--dry-run] [--otp <code>] <SHA256SUMS> <tgz>..." >&2; exit 2; }
sums=$1
shift
[ -f "$sums" ] || { echo "no $sums" >&2; exit 2; }
sha() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }
sha1() { { sha1sum "$1" 2>/dev/null || shasum -a 1 "$1"; } | cut -d' ' -f1; }
sri() { printf 'sha512-%s' "$(openssl dgst -sha512 -binary "$1" | openssl base64 -A)"; }
repo=${TOOL_SOURCES_REPO:-https://github.com/mirrorange/webpod-tool-sources}
# The sources repository's tree, without its files' contents (git's partial clone): the directories looked up below.
sources=$(mktemp -d)
trap 'rm -rf "$sources"' EXIT
git clone -q --depth 1 --filter=blob:none --no-checkout "$repo.git" "$sources" || { echo "cannot read the sources repository $repo" >&2; exit 1; }
[ -n "$dry" ] || npm whoami > /dev/null || { echo "npm whoami failed: log in to npm first (npm login)" >&2; exit 1; }

# 1. Every tarball first: its sum and its package, before anything is published.
for tgz in "$@"; do
  f=$(basename "$tgz")
  want=$(awk -v f="$f" '$2 == f || $2 == "*" f { print $1 }' "$sums")
  [ -n "$want" ] || { echo "$f: not in $sums" >&2; exit 1; }
  got=$(sha "$tgz")
  [ "$got" = "$want" ] || { echo "$f: sha256 $got, $sums says $want" >&2; exit 1; }
  pj=$(tar -xzOf "$tgz" package/package.json)
  dir=$(printf '%s' "$pj" | node -e '
    const p = JSON.parse(require("fs").readFileSync(0, "utf8")), [f, repo] = process.argv.slice(1);
    if (!/^@webpodjs\/tool-[a-z0-9][a-z0-9.-]*$/.test(p.name ?? "")) throw new Error(f + ": " + p.name + " is not an @webpodjs/tool-* package");
    if (f !== p.name.slice(1).replace("/", "-") + "-" + p.version + ".tgz") throw new Error(f + ": its package is " + p.name + "@" + p.version);
    if (!p.webpod || typeof p.webpod !== "object") throw new Error(f + ": no webpod manifest");
    if (p.scripts && Object.keys(p.scripts).some((k) => /install|prepare/.test(k))) throw new Error(f + ": has install scripts");
    const dir = p.name.slice("@webpodjs/tool-".length) + "/" + p.version, url = repo + "/tree/main/" + dir;
    if (p.webpod.source !== url && !String(p.webpod.source ?? "").startsWith(url + "/")) throw new Error(f + ": its webpod.source is " + p.webpod.source + ", not its sources in " + url);
    console.log(dir);
  ' "$f" "$repo")
  [ "$(git -C "$sources" ls-tree -d --name-only HEAD "$dir")" = "$dir" ] || { echo "$f: no $dir/ in $repo (its sources go there before it is published)" >&2; exit 1; }
  echo "ok   $f  sha256 $got, sources $repo/tree/main/$dir"
done

# 2. Publish every one npm has not got (it may not show a package published a moment ago: npm answers that it has it).
published=
for tgz in "$@"; do
  f=$(basename "$tgz")
  # a path npm takes for a file (not a GitHub shorthand: user/repo)
  tgz=$(cd "$(dirname "$tgz")" && pwd)/$f
  id=$(tar -xzOf "$tgz" package/package.json | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(p.name + "@" + p.version)')
  have=$(npm view "$id" dist.shasum 2>/dev/null || true)
  if [ -n "$have" ]; then
    [ "$have" = "$(sha1 "$tgz")" ] || { echo "$id is on npm already, with another tarball (shasum $have)" >&2; exit 1; }
    echo "skip $id: on npm already, this tarball"
    continue
  fi
  # npm's log (stderr) kept to read its error; its stdout stays the terminal, where npm asks for an OTP without --otp
  log=$(mktemp)
  st=0
  # shellcheck disable=SC2086
  npm publish "$tgz" --access public --tag latest $dry $otp 2> "$log" || st=$?
  cat "$log" >&2
  if [ "$st" -ne 0 ]; then
    if grep -qi 'previously published\|cannot publish over' "$log"; then
      echo "$id: npm has it already (it does not show it yet)"
    else
      rm -f "$log"
      echo "$id: npm publish failed (above); run this again (with a new --otp): what is published is skipped" >&2
      exit 1
    fi
  fi
  rm -f "$log"
  published="$published $tgz"
done
[ -z "$dry" ] || exit 0

# 3. What npm serves, once it shows each one.
late=
for tgz in $published; do
  f=$(basename "$tgz")
  id=$(tar -xzOf "$tgz" package/package.json | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(p.name + "@" + p.version)')
  shasum=
  i=0
  while [ $i -lt 30 ]; do
    shasum=$(npm view "$id" dist.shasum 2>/dev/null || true)
    [ -z "$shasum" ] || break
    i=$((i + 1))
    sleep 10
  done
  if [ -z "$shasum" ]; then
    echo "$id: published, npm does not show it after 5 minutes: run this again later, it checks it then"
    late=1
    continue
  fi
  integrity=$(npm view "$id" dist.integrity)
  [ "$shasum" = "$(sha1 "$tgz")" ] || { echo "$id: npm's shasum $shasum is not $f's" >&2; exit 1; }
  [ "$integrity" = "$(sri "$tgz")" ] || { echo "$id: npm's integrity $integrity is not $f's" >&2; exit 1; }
  echo "published $id  shasum $shasum"
done
[ -z "$late" ] || exit 1
