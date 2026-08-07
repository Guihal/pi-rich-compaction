#!/usr/bin/env bash
# list-artifacts.sh <dir> — diagnostic listing of artifacts in <dir>.
# Prints: ls -la <dir> and wc -c for each file in <dir>.
# Exit codes: 0 ok, 2 missing arg, 3 dir not found.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: list-artifacts.sh <dir>" >&2
  exit 2
fi

dir="$1"

if [[ ! -d "$dir" ]]; then
  echo "list-artifacts: not a directory: $dir" >&2
  exit 3
fi

echo "=== ls -la $dir ==="
ls -la "$dir"

echo
echo "=== wc -c $dir/* ==="
# Use find to handle empty dirs and names with spaces.
find "$dir" -maxdepth 1 -type f -print0 | while IFS= read -r -d '' f; do
  wc -c -- "$f"
done

exit 0
