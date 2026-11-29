#!/bin/sh
# Prints a Markdown inventory of the macOS test machine (for).
# Usage: sh scripts/macos/env-inventory.sh [webpod-checkout-dir] > inventory.md
# Run it from a login shell that has node on PATH (on the team Mac: zsh -lic, for fnm).

set -u
REPO=${1:-/Users/orange/Projects/webpod}

plist() {
  if [ -f "$1/Contents/Info.plist" ]; then /usr/libexec/PlistBuddy -c "Print :$2" "$1/Contents/Info.plist"; else echo 'not installed'; fi
}
# Run tools from / so a workspace package.json does not change their output.
ver() { (cd / && command -v "$1" >/dev/null 2>&1 && "$@" 2>&1 | head -n 1) || echo 'not installed'; }
E2E=$(cd "$(dirname "$0")/../.." && pwd)

echo "# macOS test machine inventory"
echo
echo "Generated $(date -u '+%Y-%m-%dT%H:%MZ') by packages/e2e/scripts/macos/env-inventory.sh."
echo
echo "| Item | Value |"
echo "|---|---|"
echo "| Host | $(scutil --get ComputerName 2>/dev/null || hostname) |"
echo "| macOS | $(sw_vers -productName) $(sw_vers -productVersion) ($(sw_vers -buildVersion)) |"
echo "| Hardware | $(sysctl -n machdep.cpu.brand_string 2>/dev/null), $(sysctl -n hw.ncpu) CPUs, $(($(sysctl -n hw.memsize) / 1073741824)) GiB, $(uname -m) |"
echo "| Safari | $(plist /Applications/Safari.app CFBundleShortVersionString) ($(plist /Applications/Safari.app CFBundleVersion)) |"
echo "| Safari Technology Preview | $(plist '/Applications/Safari Technology Preview.app' CFBundleShortVersionString) |"
echo "| safaridriver | $(ver /usr/bin/safaridriver --version) |"
echo "| Xcode | $(xcodebuild -version 2>/dev/null | tr '\n' ' ' || echo 'not installed') |"
echo "| xcode-select | $(xcode-select -p 2>/dev/null || echo 'none') |"
echo "| Node | $(ver node --version) |"
echo "| npm | $(ver npm --version) |"
echo "| pnpm | $(ver pnpm --version) |"
echo "| git | $(ver git --version) |"
echo "| openssl | $(ver openssl version) |"
echo "| Playwright (packages/e2e) | $(cd "$E2E" && npx --no-install playwright --version 2>/dev/null || echo 'not installed') |"
echo
echo "## iOS Simulator runtimes"
echo
echo '```'
xcrun simctl list runtimes available 2>&1 || echo 'simctl unavailable'
echo '```'
echo
echo "## Available iOS devices"
echo
echo '```'
xcrun simctl list devices available 2>&1 | grep -E '^-- iOS|iPhone|iPad' || echo 'none'
echo '```'
echo
echo "## Checkout $REPO"
echo
echo '```'
if [ -d "$REPO/.git" ]; then
  git -C "$REPO" remote -v | head -n 2
  git -C "$REPO" status -sb | head -n 20
  git -C "$REPO" log --oneline -5
  git -C "$REPO" worktree list
else
  echo "not a git checkout"
fi
echo '```'
