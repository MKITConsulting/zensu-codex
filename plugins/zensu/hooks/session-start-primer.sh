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

if zensu_tdd_strict_enabled; then
cat <<'JSON'
{
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "Zensu PLM plugin is active. Complete read-only research, inspection and planning without asking for a workflow choice. If the request also calls for implementation, answer its research questions first. Reuse the saved session workflow choice until the user explicitly changes it. Only when your next action would be the first concrete edit to executable code, rendered styles or runtime configuration, check the choice. If the per-prompt reminder did not supply it, export the exact injected ZENSU_SESSION_KEY and run PLUGIN_ROOT=\"$(node \"$HOME/.zensu/session-control/codex/v3/resolve-v3.js\" --field plugin_root)\" && node \"$PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js\" --status. At that edit, if the choice is unset and the user has not explicitly chosen, ASK the user once whether to use the workflow or implement directly for this session. Put the question in your final response and end the turn immediately. Do not use an asynchronous question tool or call any tools while waiting. If the reply is ambiguous, ask again and end the turn. Record an explicit answer or switch with the same helper and --workflow or --direct before following it. If saving fails, say so. A change of preference on its own starts no work. On yes, run strict RED→GREEN TDD in the main thread — FIRST export the exact ZENSU_SESSION_KEY injected by Session Control v1, then resolve and consume the exact root in the same command via PLUGIN_ROOT=\"$(node \"$HOME/.zensu/session-control/codex/v3/resolve-v3.js\" --field plugin_root)\" && bash \"$PLUGIN_ROOT/hooks/lib/zensu-log.sh\" --tdd-begin, then declare every phase BEFORE acting via --phase <RED_WRITE|RED_RUN|RED_FAIL|IMPL|GREEN_RUN|GREEN_PASS> --step <id> (the --step id is required on every marker; the gate matches IMPL against RED_FAIL per step and DENIES production edits without it), and the review chain (spawn the zensu-code-reviewer subagent, or fan out five zensu-review-aspect subagents, each with the exact spawn_agent call that $zensu-tdd Phase 6 step 10 spells: an underscore task_name new in the thread, never the hyphenated role name) must run to completion. Root-dependent state markers stay in the main thread. On no, implement directly. Prose, comments and static configuration need no workflow choice. In unattended runs with no saved choice, use the workflow without recording a preference. Feature planning and tracking run in the main thread via $zensu-bootstrap, $zensu-ghost-scan, and the other $zensu-* skills; the neutral zensu-plm subagent may only advise from project files. Use $zensu-help to answer questions about Zensu. This is a one-time per-session orientation."
  }
}
JSON
else
cat <<'JSON'
{
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "Zensu PLM plugin is active in vanilla implementation mode (the default; strict RED→GREEN is opt-in via hooks.tddImplementation=true). Complete read-only research, inspection and planning without asking for a workflow choice. If the request also calls for implementation, answer its research questions first. Reuse the saved session workflow choice until the user explicitly changes it. Only when your next action would be the first concrete edit to executable code, rendered styles or runtime configuration, check the choice. If the per-prompt reminder did not supply it, export the exact injected ZENSU_SESSION_KEY and run PLUGIN_ROOT=\"$(node \"$HOME/.zensu/session-control/codex/v3/resolve-v3.js\" --field plugin_root)\" && node \"$PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js\" --status. At that edit, if the choice is unset and the user has not explicitly chosen, ASK the user once whether to use the workflow or implement directly for this session. Put the question in your final response and end the turn immediately. Do not use an asynchronous question tool or call any tools while waiting. If the reply is ambiguous, ask again and end the turn. Record an explicit answer or switch with the same helper and --workflow or --direct before following it. If saving fails, say so. A change of preference on its own starts no work. On yes, run the implementation in the main thread — FIRST export the exact ZENSU_SESSION_KEY injected by Session Control v1, then resolve and consume the exact root in the same command via PLUGIN_ROOT=\"$(node \"$HOME/.zensu/session-control/codex/v3/resolve-v3.js\" --field plugin_root)\" && bash \"$PLUGIN_ROOT/hooks/lib/zensu-log.sh\" --tdd-begin (it echoes the frozen mode: vanilla; no RED→GREEN ceremony and no --step phase markers are required, tests are at your discretion, the edit gate passes through), and the workflow keeps the Phase 5/6 evidence audits plus the guaranteed review chain (spawn the zensu-code-reviewer subagent, or fan out five zensu-review-aspect subagents, each with the exact spawn_agent call that $zensu-tdd Phase 6 step 10 spells: an underscore task_name new in the thread, never the hyphenated role name) to completion. Root-dependent state markers stay in the main thread. On no, implement directly and never run --tdd-begin. Prose, comments and static configuration need no workflow choice. In unattended runs with no saved choice, use the workflow without recording a preference. Feature planning and tracking run in the main thread via $zensu-bootstrap, $zensu-ghost-scan, and the other $zensu-* skills; the neutral zensu-plm subagent may only advise from project files. Use $zensu-help to answer questions about Zensu. This is a one-time per-session orientation."
  }
}
JSON
fi
exit 0
