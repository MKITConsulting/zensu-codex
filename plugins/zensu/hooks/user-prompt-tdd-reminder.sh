#!/bin/bash
set -u

CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-config.sh"
command -v node >/dev/null 2>&1 || exit 0

INPUT="$(cat)"

source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-runtime.sh" 2>/dev/null || true
zensu_runtime_apply_project_dir "$INPUT" 2>/dev/null || true
MODE=vanilla
if zensu_tdd_strict_enabled; then MODE=strict; fi
OPTIONS=(--reminder "$MODE")
zensu_hook_enabled tddReminder || OPTIONS+=(--no-reminder)
zensu_hook_enabled sessionBanner && OPTIONS+=(--check-primer)
printf '%s' "$INPUT" | node "$CLAUDE_PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js" "${OPTIONS[@]}"
