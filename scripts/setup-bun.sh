#!/usr/bin/env bash
# Fetches the bun that package.json pins, before any install can run, and prints the directory that
# holds it: in a GitHub Actions job that directory joins the PATH, and elsewhere
# `export PATH="$(scripts/setup-bun.sh):$PATH"` does it. The binary comes from the npm registry,
# checked against the sha512 that bun.lock records for it, and is kept in a per-version cache so a
# self-hosted runner or a worker's box downloads it once.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
version=$(sed -nE 's/^ *"bun": "([^"]+)",?$/\1/p' "$root/package.json")
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64 | arm64) arch=aarch64 ;;
  *) echo "no bun build for $(uname -m)" >&2; exit 1 ;;
esac
package="@oven/bun-linux-$arch"
# The lockfile is the one record of what this version's binary must hash to.
integrity=$(grep -oE "\"$package\": \[\"$package@$version\", \"\", \{[^}]*\}, \"sha512-[^\"]+\"" \
  "$root/bun.lock" | grep -oE 'sha512-[^"]+')
[ -n "$version" ] && [ -n "$integrity" ] || { echo "bun.lock has no $package@$version" >&2; exit 1; }

dir="${RUNNER_TOOL_CACHE:-$HOME/.cache}/bun/$version-$arch"
if [ ! -x "$dir/bun" ]; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 0 --max-time 60 -o "$tmp/bun.tgz" \
    "${SETUP_BUN_REGISTRY:-https://registry.npmjs.org}/$package/-/bun-linux-$arch-$version.tgz"
  actual="sha512-$(openssl dgst -sha512 -binary "$tmp/bun.tgz" | base64 -w0)"
  [ "$actual" = "$integrity" ] || { echo "$package@$version: got $actual, want $integrity" >&2; exit 1; }
  tar -xzf "$tmp/bun.tgz" -C "$tmp" package/bin/bun
  mkdir -p "$dir"
  # Staged under a name of its own in the cache, then renamed over bun in one step: jobs filling a
  # cold cache at once each publish a whole binary, and none trips on another's staging file.
  staged=$(mktemp "$dir/bun.XXXXXX")
  cp "$tmp/package/bin/bun" "$staged" && chmod 0755 "$staged" && mv -f "$staged" "$dir/bun"
fi
"$dir/bun" --version >/dev/null
if [ -n "${GITHUB_PATH:-}" ]; then echo "$dir" >> "$GITHUB_PATH"; fi
echo "$dir"
