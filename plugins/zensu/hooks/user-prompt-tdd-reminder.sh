#!/bin/bash
set -u

CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-config.sh"
command -v node >/dev/null 2>&1 || exit 0

INPUT="$(cat)"

source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-runtime.sh" 2>/dev/null || true
zensu_runtime_apply_project_dir "$INPUT" 2>/dev/null || true
zensu_hook_enabled tddReminder || exit 0

PROMPT="$(printf '%s' "$INPUT" | node "${CLAUDE_PLUGIN_ROOT}/hooks/lib/codex-task-prompt-v1.js" 2>/dev/null)"

[ -n "$PROMPT" ] || exit 0

SESSION_ID="$(printf '%s' "$INPUT" | node -e '
  try {
    const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(typeof j.session_id === "string" ? j.session_id : "");
  } catch (_) { process.stdout.write(""); }
' 2>/dev/null)"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-session.sh"
unset ZENSU_SESSION_KEY
SESSION_ID="$(zensu_resolve_session_id "$SESSION_ID")"
export ZENSU_SESSION_KEY="$SESSION_ID"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-tdd-phase.sh"
STATE_FILE="$(tdd_state_file "$SESSION_ID")"
[ "$(tdd_session_active "$STATE_FILE")" = "true" ] && exit 0

MODE=vanilla
if zensu_tdd_strict_enabled; then MODE=strict; fi

node - "$MODE" <<'NODE'
const strict = process.argv[2] === 'strict';
const intro = strict ? 'Zensu TDD reminder.' : 'Zensu workflow reminder (vanilla implementation mode).';
const workflow = strict ? 'strict TDD (RED→GREEN + review chain)' : 'the Zensu workflow (vanilla implementation + review chain)';
const start = strict ? 'Executing via $zensu-tdd' : 'Executing via $zensu-tdd (vanilla mode)';
const additionalContext = [
  intro,
  'This choice applies to tasks that add or modify executable code, including rendered styles and runtime configuration. For questions, reviews, planning, prose or static configuration, IGNORE this reminder.',
  'Use an explicit workflow preference for the current task (for example "use tdd" or "no tdd"). In unattended Auto Mode / headless runs with no human available, run the workflow. A generic instruction to proceed with a plan does not choose a workflow.',
  `If the choice is open, ASK the user in their language: "Run ${workflow} for this change?" Offer yes (workflow) and no (direct implementation).`,
  'Put the question in your final response and end the turn immediately. Do not use an asynchronous question tool. Make no tool calls and do no further project work until the user explicitly chooses for this task. An earlier task, silence, a timeout or a preselected option supplies no answer.',
  'An unambiguous short reply to this question selects the named path. If the reply is ambiguous, ask for clarification in a final response and end the turn again.',
  `On yes, begin with "${start}" and invoke $zensu-tdd in the main thread with this request as the feature specification. On no, begin with "Skipping TDD: user declined" and implement directly without --tdd-begin.`,
].join(' ');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }) + '\n');
NODE
