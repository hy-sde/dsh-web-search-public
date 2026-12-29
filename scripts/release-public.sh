#!/usr/bin/env bash
# Release gate for @hy-sde-org/dsh-web-search-public (web search + browser).
# Validates the package from a clean worktree, then publishes it to npm.
#
# Usage:
#   bash scripts/release-public.sh --check
#   bash scripts/release-public.sh --publish
set -euo pipefail

mode="${1:---check}"
if [[ "$mode" != "--check" && "$mode" != "--publish" ]]; then
  echo "usage: release-public.sh [--check|--publish]" >&2
  exit 2
fi

registry="https://registry.npmjs.org/"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "release refused: not inside a git worktree" >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "release refused: git worktree is not clean" >&2
  exit 1
fi

expected="@hy-sde-org/dsh-web-search-public"
actual="$(node -p "require('./package.json').name")"
if [[ "$actual" != "$expected" ]]; then
  echo "release refused: unexpected package name $actual (expected $expected)" >&2
  exit 1
fi
if [[ ! -f LICENSE ]]; then
  echo "release refused: LICENSE is required" >&2
  exit 1
fi

echo "Validating $(node -p "require('./package.json').name + '@' + require('./package.json').version") from commit $(git rev-parse HEAD)"
npm ci
npm run check
npm test
npm run build
npm run lint:package
npm pack --dry-run

if [[ "$mode" == "--check" ]]; then
  echo "package is ready for public npm publish"
  exit 0
fi

if ! npm whoami --registry "$registry" >/dev/null 2>&1; then
  echo "release refused: run npm login for $registry first" >&2
  exit 1
fi

version="$(node -p "require('./package.json').version")"
package_ref="$expected@$version"
set +e
view_output="$(npm view "$package_ref" version --json --registry "$registry" 2>&1)"
view_status=$?
set -e
if [[ "$view_status" -eq 0 ]]; then
  echo "release refused: $package_ref already exists on npm" >&2
  exit 1
fi
if [[ "$view_output" != *"E404"* ]]; then
  echo "release refused: could not prove $package_ref is absent from npm" >&2
  echo "$view_output" >&2
  exit 1
fi
printf 'Publish %s to %s? [y/N] ' "$package_ref" "$registry"
read -r answer
if [[ "$answer" != "y" && "$answer" != "Y" ]]; then
  echo "publish cancelled"
  exit 1
fi
npm publish --access public --registry "$registry" --tag latest
echo "published $package_ref"
