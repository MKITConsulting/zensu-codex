#!/bin/bash
# SessionStart hook — model-facing orientation. Injects a short primer via
# hookSpecificOutput.additionalContext so the agent proactively follows Zensu
# conventions (research first, choose a workflow at the first code edit).
# A resumed chat may have missed its primer before the hooks were trusted.
# The user-facing banner stays independent of this history check.
set -u

CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-config.sh"
command -v node >/dev/null 2>&1 || exit 0

INPUT="$(cat)"

source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-runtime.sh" 2>/dev/null || true
zensu_runtime_apply_project_dir "$INPUT" 2>/dev/null || true
zensu_hook_enabled sessionBanner || exit 0

MODE=vanilla
if zensu_tdd_strict_enabled; then MODE=strict; fi
printf '%s' "$INPUT" | node "$CLAUDE_PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js" --primer "$MODE" --hook
