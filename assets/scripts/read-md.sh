#!/usr/bin/env bash
# read-md.sh <path> — cat a markdown file. Warns to stderr if > 2000 lines.
# Exit codes: 0 ok, 2 file missing, 3 read error.
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: read-md.sh <path>" >&2
  exit 2
fi

path="$1"

if [[ ! -f "$path" ]]; then
  echo "read-md: file not found: $path" >&2
  exit 2
fi

if [[ ! -r "$path" ]]; then
  echo "read-md: not readable: $path" >&2
  exit 3
fi

lines=$(wc -l < "$path" 2>/dev/null || echo 0)
if [[ "$lines" -gt 2000 ]]; then
  echo "read-md: warning: $path has $lines lines (> 2000)" >&2
fi

cat "$path"
