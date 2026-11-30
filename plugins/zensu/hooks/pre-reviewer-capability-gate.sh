#!/bin/bash
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
STATUS=0
OUTPUT="$(node "$ROOT/hooks/lib/reviewer-capability-v1.js")" || STATUS=$?
if [ "$STATUS" -eq 0 ]; then
  [ -z "$OUTPUT" ] || printf '%s\n' "$OUTPUT"
  exit 0
fi
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Zensu Session Control capability boundary: the capability gate exited with status %s before it decided, so this call is denied"}}\n' "$STATUS"
exit 0
