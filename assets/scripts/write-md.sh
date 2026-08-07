#!/usr/bin/env bash
# write-md.sh <path> — read stdin, write to mktemp, mv -f to <path> (atomic).
# Exit codes: 0 ok, 2 missing arg, 3 write/mv error.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: write-md.sh <path>" >&2
  exit 2
fi

path="$1"
dir=$(dirname -- "$path")

# Ensure parent dir exists; mkdir -p is idempotent.
if [[ ! -d "$dir" ]]; then
  mkdir -p -- "$dir" || { echo "write-md: mkdir failed: $dir" >&2; exit 3; }
fi

tmp=$(mktemp -- "$dir/.write-md.XXXXXX" 2>/dev/null || mktemp -t write-md.XXXXXX)
# shellcheck disable=SC2064
trap "rm -f -- '$tmp'" EXIT

# Read stdin to tmp.
if ! cat > "$tmp"; then
  echo "write-md: cat stdin failed" >&2
  exit 3
fi

# Atomic move.
if ! mv -f -- "$tmp" "$path"; then
  echo "write-md: mv failed: $tmp -> $path" >&2
  exit 3
fi

trap - EXIT
exit 0
