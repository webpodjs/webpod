#!/bin/sh
# Runs the feature probe in Mobile Safari on an iOS Simulator. There is no JS
# bridge, so the probe page POSTs its result to the fixture server
# (?report=<id>) and this script polls /__report/<id>.
#
#   sh scripts/macos/ios-sim-probe.sh [-d DEVICE] [-b BASE_URL] [-p PATH] [-t SECONDS] [-o OUT.json] [-k]
#
#   -d  device name or UDID (default: first available iPhone on the newest iOS runtime)
#   -b  fixture server base URL (default http://localhost:$PORT, PORT=4173);
#       the simulator shares the host network, so localhost works.
#   -p  page path (default /probe.html)
#   -t  timeout in seconds (default 120)
#   -o  write the JSON result to this file
#   -k  keep the simulator booted (default: shut down if this script booted it)
#
# Starts the fixture server if it is not reachable. Hold the "simulator" mac
# lock while this runs (scripts/macos/mac-lock.sh run simulator <you> <purpose> -- ...).

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
DEVICE='' BASE="http://localhost:${PORT:-4173}" PAGE=/probe.html TIMEOUT=120 OUT='' KEEP=0
while getopts d:b:p:t:o:k opt; do
  case $opt in
    d) DEVICE=$OPTARG ;;
    b) BASE=$OPTARG ;;
    p) PAGE=$OPTARG ;;
    t) TIMEOUT=$OPTARG ;;
    o) OUT=$OPTARG ;;
    k) KEEP=1 ;;
    *) sed -n '2,20p' "$0" >&2; exit 2 ;;
  esac
done

SERVER_PID='' BOOTED=0 UDID=''
cleanup() {
  if [ "$BOOTED" = 1 ] && [ "$KEEP" = 0 ]; then xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true; fi
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

if ! curl -sf -o /dev/null "$BASE/probe.html"; then
  node "$HERE/../../server.mjs" &
  SERVER_PID=$!
  i=0
  until curl -sf -o /dev/null "$BASE/probe.html"; do
    i=$((i + 1))
    [ $i -lt 50 ] || { echo "fixture server did not start" >&2; exit 1; }
    sleep 0.2
  done
fi

# Resolve the device: prints "<udid>\t<state>\t<runtime>\t<name>".
DEV=$(xcrun simctl list devices available -j | node -e '
  const want = process.argv[1];
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const all = Object.entries(JSON.parse(s).devices)
      .filter(([rt]) => rt.includes("iOS"))
      .flatMap(([rt, ds]) => ds.map((d) => ({ ...d, rt: rt.replace(/.*SimRuntime\./, "") })));
    const ver = (rt) => rt.replace(/^iOS-/, "").split("-").map(Number);
    all.sort((a, b) => { const x = ver(b.rt), y = ver(a.rt); return x[0] - y[0] || (x[1] ?? 0) - (y[1] ?? 0); });
    const d = want ? all.find((d) => d.udid === want || d.name === want) : all.find((d) => d.name.startsWith("iPhone"));
    if (!d) { console.error("no matching iOS simulator device" + (want ? ": " + want : "")); process.exit(1); }
    console.log([d.udid, d.state, d.rt, d.name].join("\t"));
  });' "$DEVICE")
UDID=$(printf '%s' "$DEV" | cut -f1)
STATE=$(printf '%s' "$DEV" | cut -f2)
RUNTIME=$(printf '%s' "$DEV" | cut -f3)
NAME=$(printf '%s' "$DEV" | cut -f4)
echo "device: $NAME ($RUNTIME) $UDID [$STATE]" >&2

[ "$STATE" = Booted ] || BOOTED=1
xcrun simctl bootstatus "$UDID" -b >/dev/null

ID="ios-$(date +%s)-$$"
case $PAGE in *\?*) URL="$BASE$PAGE&report=$ID" ;; *) URL="$BASE$PAGE?report=$ID" ;; esac
xcrun simctl openurl "$UDID" "$URL"

deadline=$(($(date +%s) + TIMEOUT))
until RESULT=$(curl -sf "$BASE/__report/$ID"); do
  [ "$(date +%s)" -lt "$deadline" ] || { echo "no report from the simulator within ${TIMEOUT}s" >&2; exit 1; }
  sleep 1
done

LABEL="ios-sim-$RUNTIME"
JSON=$(printf '%s' "$RESULT" | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () =>
    console.log(JSON.stringify({ browser: process.argv[1], device: process.argv[2], ...JSON.parse(s) }, null, 2)));' "$LABEL" "$NAME")
if [ -n "$OUT" ]; then
  mkdir -p "$(dirname "$OUT")"
  printf '%s\n' "$JSON" >"$OUT"
fi
printf '%s\n' "$JSON"
