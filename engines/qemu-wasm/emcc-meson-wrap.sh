#!/bin/bash
# emscripten ignores some -s flags at compile time with a warning; meson's checks treat that as an
# error. Downgrade it.
set -euo pipefail
cmd="$1"
shift
args=()
for arg in "$@"; do
  args+=("${arg//-Werror=unused-command-line-argument/-Wno-error=unused-command-line-argument}")
done
"$cmd" "${args[@]}"
