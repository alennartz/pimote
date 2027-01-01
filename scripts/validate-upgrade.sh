#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Resolve a known pre-rename version even after the candidate itself lands on main.
ref=${UPGRADE_FROM:-pimote-v0.19.0}
commit=$(git rev-parse --verify --end-of-options "$ref^{commit}")
previous=$(mktemp -d)
trap 'rm -rf "$previous"' EXIT
printf 'Testing upgrade from %s (%s)\n' "$ref" "$commit"
git archive "$commit" | tar -x -C "$previous"
(
  cd "$previous"
  npm ci --ignore-scripts --prefer-offline --no-audit --no-fund
  make build-server
)
if [[ ${1:-} == --real ]]; then
  bash scripts/upgrade/offline.sh "$previous"
else
  node scripts/upgrade/check.mjs "$previous"
fi
