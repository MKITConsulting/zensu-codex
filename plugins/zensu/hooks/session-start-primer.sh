#!/bin/bash
# SessionStart hook — model-facing orientation. Injects a short primer via
# hookSpecificOutput.additionalContext so the agent proactively follows Zensu
# conventions (research first, choose a workflow at the first code edit). Fires only on fresh starts
# (source=startup/clear); silent on resume/compact. Gated by hooks.sessionBanner
# (same flag as the user banner).
set -u

CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-config.sh"
command -v node >/dev/null 2>&1 || exit 0

INPUT="$(cat)"

source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-runtime.sh" 2>/dev/null || true
zensu_runtime_apply_project_dir "$INPUT" 2>/dev/null || true
zensu_hook_enabled sessionBanner || exit 0

SOURCE="$(printf '%s' "$INPUT" | node -e '
  let s=""; process.stdin.on("data",c=>s+=c);
  process.stdin.on("end",()=>{ try { const j=JSON.parse(s||"{}");
    process.stdout.write(typeof j.source==="string"?j.source:""); } catch(_){ process.stdout.write(""); } });
' 2>/dev/null)"
case "$SOURCE" in
  resume|compact) exit 0 ;;
esac

MODE=vanilla
if zensu_tdd_strict_enabled; then MODE=strict; fi
node "$CLAUDE_PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js" --primer "$MODE"
