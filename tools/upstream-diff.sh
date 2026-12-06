#!/usr/bin/env bash
# Compare the absorbed kernel with an upstream ref without keeping a vendor copy.
#
#   pnpm upstream:diff            # upstream HEAD vs the import commit
#   pnpm upstream:diff <sha>      # specific upstream commit
#
# Files that exist only in one tree (upstream package.json/tsconfig, our
# PROVENANCE.md) show up as additions/deletions; src/ is the part that matters.
set -euo pipefail

repo_url="https://github.com/agentic-kernel/agentic-kernel.git"
ref="${1:-HEAD}"
import_commit="${2:-$(git log --format=%H --diff-filter=A -- packages/kernel/src | tail -n1)}"

git fetch --quiet --depth=1 "$repo_url" "$ref"
upstream="$(git rev-parse FETCH_HEAD)"

echo "upstream ref   $ref"
echo "upstream tree  $upstream:packages/core"
echo "local import   $import_commit:packages/kernel"
echo

git --no-pager diff --stat "$upstream:packages/core" "$import_commit:packages/kernel"
