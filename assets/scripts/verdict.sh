#!/usr/bin/env bash
# verdict.sh <ok> <summary_path> — write <dir>/verdict.json with correctly-escaped JSON.
# ok is "true" or "false". summary_path is the absolute path of the summary.
# Exit codes: 0 ok, 2 missing arg, 3 jq not available / write failed.
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "usage: verdict.sh <ok> [summary_path]" >&2
  exit 2
fi

ok="$1"
summary_path="${2:-}"

# Locate the dir: prefer $COMPACTION_DIR env (set by orchestrator), else
# dirname of summary_path, else cwd.
if [[ -n "${COMPACTION_DIR:-}" ]]; then
  dir="$COMPACTION_DIR"
elif [[ -n "$summary_path" ]]; then
  dir=$(dirname -- "$summary_path")
else
  dir="$(pwd)"
fi

# Build the JSON object.
if [[ "$ok" == "true" ]]; then
  if [[ -z "$summary_path" ]]; then
    echo "verdict: ok=true requires summary_path" >&2
    exit 2
  fi
  if ! jq -n --arg sp "$summary_path" '{ok: true, summary_path: $sp}' > "$dir/verdict.json.tmp"; then
    echo "verdict: jq failed" >&2
    exit 3
  fi
elif [[ "$ok" == "false" ]]; then
  err="${VERDICT_ERROR:-unknown error}"
  if ! jq -n --arg e "$err" '{ok: false, error: $e}' > "$dir/verdict.json.tmp"; then
    echo "verdict: jq failed" >&2
    exit 3
  fi
else
  echo "verdict: ok must be 'true' or 'false', got: $ok" >&2
  exit 2
fi

if ! mv -f -- "$dir/verdict.json.tmp" "$dir/verdict.json"; then
  echo "verdict: mv failed" >&2
  exit 3
fi

# Also print to stdout for orchestrator to capture (last-line parser).
cat "$dir/verdict.json"
exit 0
