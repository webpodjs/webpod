#!/bin/sh
# Advisory lock for the shared macOS machine. All agents log in as the same
# user, so a lock directory in /tmp is visible to everyone.
#
#   mac-lock.sh acquire <resource> <owner> <purpose...> [--wait SECONDS]
#   mac-lock.sh release <resource> <owner>
#   mac-lock.sh status  [resource]
#   mac-lock.sh run     <resource> <owner> <purpose> -- <command...>
#
# Resources: safari (safaridriver / real Safari window), simulator (iOS
# Simulator), gui (anything that takes focus or the screen). Headless
# Playwright runs need no lock. A lock older than WEBPOD_MAC_LOCK_TTL seconds
# (default 3600) is stale and may be taken over; that is logged to stderr.
# Also announce in the session: "LOCK mac:<resource> <purpose>" / "UNLOCK mac:<resource>".

set -eu

DIR=${WEBPOD_MAC_LOCK_DIR:-/tmp/webpod-mac-locks}
TTL=${WEBPOD_MAC_LOCK_TTL:-3600}

die() { printf 'mac-lock: %s\n' "$*" >&2; exit 2; }
now() { date +%s; }

check_resource() {
  case ${1:-} in safari | simulator | gui) ;; *) die "resource must be safari, simulator or gui" ;; esac
}

lock_path() { printf '%s/%s.lock' "$DIR" "$1"; }

show() {
  info="$(lock_path "$1")/owner"
  if [ -f "$info" ]; then
    owner='' purpose='' since=0 pid='' host=''
    # shellcheck disable=SC1090 # owner file written by try_acquire
    . "$info"
    printf '%s: held by %s since %s (%ss) pid %s on %s: %s\n' "$1" "$owner" "$(date -r "$since" '+%F %T' 2>/dev/null || echo "$since")" "$(($(now) - since))" "$pid" "$host" "$purpose"
  else
    printf '%s: free\n' "$1"
  fi
}

try_acquire() {
  res=$1 who=$2 why=$3
  path=$(lock_path "$res")
  mkdir -p "$DIR"
  if mkdir "$path" 2>/dev/null; then
    # Quote values so the file can be sourced.
    {
      printf "owner='%s'\n" "$(printf '%s' "$who" | tr -d "'")"
      printf "purpose='%s'\n" "$(printf '%s' "$why" | tr -d "'")"
      printf "since=%s\npid=%s\nhost='%s'\n" "$(now)" "$$" "$(hostname)"
    } >"$path/owner"
    return 0
  fi
  if [ -f "$path/owner" ]; then
    since=$(sed -n 's/^since=//p' "$path/owner")
    if [ -n "$since" ] && [ $(($(now) - since)) -gt "$TTL" ]; then
      printf 'mac-lock: taking over stale lock: ' >&2
      show "$res" >&2
      rm -rf "$path"
      try_acquire "$@"
      return
    fi
  fi
  return 1
}

cmd=${1:-status}
[ $# -gt 0 ] && shift
case $cmd in
  acquire)
    [ $# -ge 3 ] || die "usage: acquire <resource> <owner> <purpose...> [--wait SECONDS]"
    res=$1 who=$2
    shift 2
    wait=0 why=''
    while [ $# -gt 0 ]; do
      case $1 in
        --wait) wait=${2:?--wait needs seconds}; shift 2 ;;
        *) why="${why:+$why }$1"; shift ;;
      esac
    done
    check_resource "$res"
    deadline=$(($(now) + wait))
    until try_acquire "$res" "$who" "$why"; do
      if [ "$(now)" -ge "$deadline" ]; then
        show "$res" >&2
        exit 1
      fi
      sleep 5
    done
    show "$res"
    ;;
  release)
    [ $# -eq 2 ] || die "usage: release <resource> <owner>"
    check_resource "$1"
    path=$(lock_path "$1")
    [ -f "$path/owner" ] || { echo "$1: not locked"; exit 0; }
    holder=$(sed -n "s/^owner='\(.*\)'$/\1/p" "$path/owner")
    [ "$holder" = "$2" ] || die "$1 is held by $holder, not $2"
    rm -rf "$path"
    echo "$1: released"
    ;;
  status)
    if [ $# -gt 0 ]; then check_resource "$1"; show "$1"; else for r in safari simulator gui; do show "$r"; done; fi
    ;;
  run)
    if [ $# -lt 5 ] || [ "$4" != -- ]; then die "usage: run <resource> <owner> <purpose> -- <command...>"; fi
    res=$1 who=$2 why=$3
    shift 4
    "$0" acquire "$res" "$who" "$why" --wait "${WEBPOD_MAC_LOCK_WAIT:-600}" >/dev/null
    trap '"$0" release "$res" "$who" >/dev/null' EXIT INT TERM
    "$@"
    ;;
  *) die "unknown command: $cmd" ;;
esac
