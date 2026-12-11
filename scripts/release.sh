#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  echo "Usage: bun run release [backon|create-backon] [patch|minor|major]"
  echo "Omit the package for a picker. The version defaults to a patch bump."
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

PACKAGE="${1:-}"
if [[ -z "$PACKAGE" ]]; then
  echo "Choose a package to publish:"
  echo "  1) @mednours/backon"
  echo "  2) create-backon"
  read -r -p "Package [1/2]: " PACKAGE_CHOICE
  case "$PACKAGE_CHOICE" in
    1) PACKAGE="backon" ;;
    2) PACKAGE="create-backon" ;;
    *) echo "Choose 1 or 2." >&2; exit 2 ;;
  esac
fi

if [[ "$PACKAGE" != "backon" && "$PACKAGE" != "create-backon" ]]; then
  echo "Unknown package: $PACKAGE (choose backon or create-backon)." >&2
  exit 2
fi

BUMP="${2:-}"
if [[ -z "$BUMP" ]]; then
  read -r -p "Version bump [patch/minor/major] (default patch): " BUMP
  BUMP="${BUMP:-patch}"
fi
if [[ "$BUMP" != "patch" && "$BUMP" != "minor" && "$BUMP" != "major" ]]; then
  echo "Unknown version bump: $BUMP (choose patch, minor, or major)." >&2
  exit 2
fi

bun "$ROOT_DIR/scripts/bump-version.ts" "$PACKAGE" "$BUMP"
bun install --lockfile-only --cwd "$ROOT_DIR"

DIR="$ROOT_DIR/packages/$PACKAGE"
cd "$DIR"
NAME="$(bun -e 'console.log(require("./package.json").name)')"
VERSION="$(bun -e 'console.log(require("./package.json").version)')"

echo
echo "== Preparing $NAME@$VERSION =="
echo
bun run prepublishOnly
echo
echo "-- package contents (dry run) --"
bun pm pack --dry-run
echo

if ! bun pm whoami >/dev/null 2>&1; then
  echo "Not authenticated to the configured npm registry. Configure Bun registry credentials, then retry." >&2
  exit 1
fi

read -r -p "Publish $NAME@$VERSION to the public npm registry? [y/N] " CONFIRM
if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
  echo "Aborted. The version bump and lockfile update were kept."
  exit 1
fi

bun publish --access public
