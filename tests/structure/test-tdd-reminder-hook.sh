#!/bin/bash
set -u

PLUGIN_DIR="$(cd "$(dirname "$0")/../../plugins/zensu" && pwd)"
HOOK="$PLUGIN_DIR/hooks/user-prompt-tdd-reminder.sh"
HOOKS_JSON="$PLUGIN_DIR/hooks/hooks.json"
SESSION_CORE="$PLUGIN_DIR/hooks/lib/session-control-core-v1.js"
SESSION_HOOK="$PLUGIN_DIR/hooks/session-start-session-control.sh"
NO_CONFIG="$PLUGIN_DIR/.no-such-config-$$.json"

PASS=0; FAIL=0
check() {
  local label="$1" cond="$2"
  if [ "$cond" = "PASS" ]; then echo "  PASS  $label"; PASS=$((PASS+1));
  else echo "  FAIL  $label"; FAIL=$((FAIL+1)); fi
}

if [ ! -f "$HOOK" ]; then
  check "hooks/user-prompt-tdd-reminder.sh exists" FAIL
  echo "----"
  echo "test-tdd-reminder-hook: $PASS PASS / $FAIL FAIL"
  exit 1
fi

[ -x "$HOOK" ] && check "C1 hook exists + executable" PASS || check "C1 hook exists + executable" FAIL

bash -n "$HOOK" 2>/dev/null && check "C2 bash -n syntax check passes" PASS || check "C2 bash -n syntax check passes" FAIL

if node -e '
  const h=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  const ups=(h.hooks.UserPromptSubmit||[]).flatMap(x=>x.hooks||[]).map(z=>z.command);
  process.exit(ups.some(c=>/user-prompt-tdd-reminder\.sh/.test(c))?0:1);
' "$HOOKS_JSON" 2>/dev/null; then
  check "C3 registered in hooks.json UserPromptSubmit" PASS
else
  check "C3 registered in hooks.json UserPromptSubmit" FAIL
fi

if grep -qF 'zensu_hook_enabled' "$HOOK" && grep -qF 'tddReminder' "$HOOK"; then
  check "C4 gated by hooks.tddReminder (zensu_hook_enabled tddReminder)" PASS
else
  check "C4 gated by hooks.tddReminder (zensu_hook_enabled tddReminder)" FAIL
fi

payload() {
  node -e 'process.stdout.write(JSON.stringify({prompt:process.argv[1],session_id:process.argv[2]||"t"}))' "$1" "$2"
}

# Reduce the hook output to FIRED (TDD directive present, Codex vocabulary) /
# EMPTY (silent) / NOMATCH (fired but missing directive) / BADJSON (malformed).
fired() {
  node -e '
    let s=""; process.stdin.on("data",c=>s+=c);
    process.stdin.on("end",()=>{
      s=s.trim();
      if(!s){process.stdout.write("EMPTY");return;}
      try{
        const j=JSON.parse(s);
        const o=j.hookSpecificOutput||{};
        const ac=o.additionalContext||"";
        if (ac.includes("A Zensu workflow is already running.")) {process.stdout.write("ACTIVE");return;}
        const ok=(o.hookEventName==="UserPromptSubmit")&&/\$zensu-tdd/.test(ac)&&/ASK the user/.test(ac);
        process.stdout.write(ok?"FIRED":"NOMATCH");
      }catch(_){process.stdout.write("BADJSON");}
    });
  '
}

# C6 — a non-planning code prompt (the intent-router stays SILENT on this one)
# must FIRE here: every-turn, no keyword filter.
P6="$(mktemp -d -t tddrem-XXXXXX)"
OUT6="$(payload "fix the auth token expiry bug" "s6" | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P6" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT6" = "FIRED" ] && check "C6 non-planning code prompt fires the TDD directive" PASS || check "C6 non-planning fires (got '$OUT6')" FAIL
rm -rf "$P6"

# C7 — a German prompt fires IDENTICALLY (proves language-independence: no regex).
P7="$(mktemp -d -t tddrem-XXXXXX)"
OUT7="$(payload "behebe den Login-Fehler im Auth-Service" "s7" | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P7" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT7" = "FIRED" ] && check "C7 German prompt fires identically (language-independent, no regex)" PASS || check "C7 German fires (got '$OUT7')" FAIL
rm -rf "$P7"

# C8 — empty prompt -> silent, exit 0 (fail-open).
P8="$(mktemp -d -t tddrem-XXXXXX)"
OUT8="$(printf '%s' '{"prompt":"","session_id":"s8"}' | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P8" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null)"
RC8=$?
if [ "$RC8" = "0" ] && [ -z "$OUT8" ]; then
  check "C8 empty prompt -> exit 0, silent (fail-open)" PASS
else
  check "C8 empty prompt (rc=$RC8 out='$OUT8')" FAIL
fi
rm -rf "$P8"

# C9 — hooks.tddReminder:false -> silent (opt-out honored).
P9="$(mktemp -d -t tddrem-XXXXXX)"
CFG9="$P9/config.json"; printf '%s' '{"hooks":{"tddReminder":false}}' > "$CFG9"
OUT9="$(payload "implement a debounce helper" "s9" | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P9" ZENSU_CONFIG="$CFG9" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT9" = "EMPTY" ] && check "C9 hooks.tddReminder:false -> silent (opt-out honored)" PASS || check "C9 disabled silent (got '$OUT9')" FAIL
rm -rf "$P9"

# C10 — an active TDD session -> permit explicit switches for future work without restarting the chain.
P10="$(mktemp -d -t tddrem-XXXXXX)"
HOME10="$P10/.test-home"
mkdir -p "$HOME10"
printf '{"hook_event_name":"SessionStart","session_id":"s10","cwd":"%s"}' "$P10" \
  | env -u ZENSU_SOURCE_REVISION -u ZENSU_SOURCE_REVISION_AUTHORITY \
    HOME="$HOME10" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" PLUGIN_ROOT="$PLUGIN_DIR" \
    bash "$SESSION_HOOK" >/dev/null 2>&1
CORE="$SESSION_CORE" PROJECT="$P10" node -e '
  const core = require(process.env.CORE);
  core.mutateWorkflowState({
    projectRoot: process.env.PROJECT,
    sessionId: "s10",
    workflowState: "active",
    event: "test-seed",
  }, (state) => ({ ...state, phase: "IMPL", history: [], active: true, vanilla: true }));
'
OUT10="$(payload "add validation to the parser" "s10" | env HOME="$HOME10" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P10" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT10" = "ACTIVE" ] && check "C10 active TDD session -> continue current chain" PASS || check "C10 active-chain reminder (got '$OUT10')" FAIL
rm -rf "$P10"

# C11 — config.example.json registers the flag.
if node -e '
  const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  process.exit(j.hooks && j.hooks.tddReminder===true ? 0 : 1);
' "$PLUGIN_DIR/config.example.json" 2>/dev/null; then
  check "C11 config.example.json has hooks.tddReminder" PASS
else
  check "C11 config.example.json has hooks.tddReminder" FAIL
fi

# C12 — the directive front-loads ask-first ($zensu-tdd inline), the fast-paths, and the dismiss clauses.
P12="$(mktemp -d -t tddrem-XXXXXX)"
AC12="$(payload "build a rate limiter" "s12" | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P12" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null)"
if [ -n "$AC12" ] \
   && printf '%s' "$AC12" | grep -qi 'ASK the user' \
   && printf '%s' "$AC12" | grep -qF '$zensu-tdd' \
   && printf '%s' "$AC12" | grep -qi 'use tdd' \
   && printf '%s' "$AC12" | grep -qi 'no tdd' \
   && printf '%s' "$AC12" | grep -qi 'Auto Mode' \
   && printf '%s' "$AC12" | grep -qi 'IGNORE'; then
  check "C12 directive carries ask-first (inline + \$zensu-tdd) + fast-paths (use/no tdd, Auto Mode) + dismiss (IGNORE)" PASS
else
  fired12="$([ -n "$AC12" ] && echo yes || echo no)"
  check "C12 directive content (fired=$fired12)" FAIL
fi
rm -rf "$P12"

P13="$(mktemp -d -t tddrem-XXXXXX)"
for prompt in "zensu reanchor" "  Zensu   RE-ANCHOR  " "zensu reanchor --discard-open-work" "zensu recover-session --restore" "zensu recover-session --start-fresh"; do
  OUT13="$(payload "$prompt" "s13" | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P13" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null | fired)"
  [ "$OUT13" = "EMPTY" ] && check "C13 silent for '$prompt'" PASS || check "C13 reminder fired for '$prompt'" FAIL
done
OUT13B="$(payload "zensu reanchor now" "s13" | env CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P13" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT13B" = "FIRED" ] && check "C13 ordinary prompt still fires" PASS || check "C13 ordinary prompt was silent" FAIL
rm -rf "$P13"

P14="$(mktemp -d -t tddrem-XXXXXX)"
HOME14="$P14/.test-home"
mkdir -p "$HOME14"
printf '{"hook_event_name":"SessionStart","session_id":"s14","cwd":"%s"}' "$P14" \
  | env -u ZENSU_SOURCE_REVISION -u ZENSU_SOURCE_REVISION_AUTHORITY \
    HOME="$HOME14" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" PLUGIN_ROOT="$PLUGIN_DIR" \
    bash "$SESSION_HOOK" >/dev/null 2>&1
CORE="$SESSION_CORE" PROJECT="$P14" node -e '
  const core = require(process.env.CORE);
  core.mutateWorkflowState({
    projectRoot: process.env.PROJECT,
    sessionId: "s14",
    workflowState: "active",
    event: "test-seed",
  }, (state) => ({ ...state, phase: "IMPL", history: [], active: true, vanilla: true }));
'
OUT14="$(node -e 'process.stdout.write(JSON.stringify({prompt:"add validation to the parser "+"x".repeat(1200000),session_id:"s14"}))' \
  | env HOME="$HOME14" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" CLAUDE_PROJECT_DIR="$P14" ZENSU_CONFIG="$NO_CONFIG" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT14" = "ACTIVE" ] && check "C14 a payload too large for one environment entry still sees the active TDD session -> continue current chain" PASS || check "C14 oversized payload in an active session (got '$OUT14')" FAIL
rm -rf "$P14"

P15="$(mktemp -d -t tddrem-XXXXXX)"
mkdir -p "$P15/.zensu" "$P15/.test-home"
printf '%s' '{"hooks":{"tddImplementation":true}}' > "$P15/.zensu/config.json"
AC15="$(PROJECT="$P15" node -e 'process.stdout.write(JSON.stringify({prompt:"add validation to the parser "+"x".repeat(1200000),session_id:"s15",cwd:process.env.PROJECT}))' \
  | env -u CLAUDE_PROJECT_DIR -u ZENSU_CONFIG HOME="$P15/.test-home" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" bash "$HOOK" 2>/dev/null)"
if printf '%s' "$AC15" | grep -qF 'Zensu TDD reminder.'; then
  check "C15 a payload too large for one environment entry still applies the project config of its cwd" PASS
else
  check "C15 oversized payload project config (strict reminder missing)" FAIL
fi
rm -rf "$P15"

cwd_payload() {
  node -e 'process.stdout.write(JSON.stringify({prompt:process.argv[1],session_id:process.argv[2],cwd:process.argv[3]}))' "$1" "$2" "$3"
}

P16="$(mktemp -d -t tddrem-XXXXXX)"
mkdir -p "$P16/off/.zensu" "$P16/on/.zensu" "$P16/.test-home"
printf '%s' '{"hooks":{"tddReminder":false}}' > "$P16/off/.zensu/config.json"
printf '%s' '{"hooks":{"tddReminder":true}}' > "$P16/on/.zensu/config.json"
OUT16="$(cwd_payload "implement a debounce helper" "s16" "$P16/off" \
  | env -u CLAUDE_PROJECT_DIR -u ZENSU_CONFIG HOME="$P16/.test-home" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT16" = "EMPTY" ] && check "C16 a project config in the payload cwd with hooks.tddReminder:false -> silent" PASS || check "C16 payload-cwd project opt-out (got '$OUT16')" FAIL
OUT17="$(cwd_payload "implement a debounce helper" "s17" "$P16/on" \
  | env -u CLAUDE_PROJECT_DIR -u ZENSU_CONFIG HOME="$P16/.test-home" CLAUDE_PLUGIN_ROOT="$PLUGIN_DIR" bash "$HOOK" 2>/dev/null | fired)"
[ "$OUT17" = "FIRED" ] && check "C17 a project config in the payload cwd with hooks.tddReminder:true -> fires" PASS || check "C17 payload-cwd project opt-in (got '$OUT17')" FAIL
rm -rf "$P16"

# The primer can be the only instruction in a chat with the per-turn reminder
# disabled. Check both emitted instructions in both modes.
P18="$(mktemp -d -t tddrem-XXXXXX)"
mkdir -p "$P18/.test-home"
for strict in false true; do
  printf '{"hooks":{"tddImplementation":%s}}' "$strict" > "$P18/config.json"
  for hook in "$HOOK" "$PLUGIN_DIR/hooks/session-start-primer.sh"; do
    if cwd_payload "go ahead" "s18" "$P18" \
      | env HOME="$P18/.test-home" ZENSU_CONFIG="$P18/config.json" bash "$hook" \
      | STRICT="$strict" node -e '
          const { additionalContext: text } = JSON.parse(require("fs").readFileSync(0)).hookSpecificOutput;
          const assert = require("node:assert/strict");
          const required = [/read-only research, inspection and planning without asking/i,
            /answer its research questions first/i,
            /only when your next action would be the first concrete edit to executable code, rendered styles or runtime configuration/i,
            /--await-choice/, /request_user_input_async/, /translate/i, /can switch later/i,
            /wait for an explicit user selection/i, /accepted: true/, /preselection/, /cancellation/, /timeouts/,
            /do not save a choice, run --tdd-begin, edit or delegate/i, /clock\.sleep/,
            /only if neither form works/i, /for this session/i, /ambiguous/i];
          for (const rule of required) assert.match(text, rule);
          assert.doesNotMatch(text, /do not use an asynchronous question tool/i);
          const form = JSON.parse(text.match(/\{"questions":\[.*?\}\]\}/)[0]);
          assert.equal(form.questions.length, 1);
          const [question] = form.questions;
          assert.match(question.title, /for this session\?/i);
          assert.equal(question.title.includes("strict RED→GREEN"), process.env.STRICT === "true");
          assert.deepEqual(question.options, ["Use the Zensu workflow", "Implement directly"]);
        '; then
      check "$(basename "$hook"), strict=$strict: finish research, show two choices and wait for an answer" PASS
    else
      check "$(basename "$hook"), strict=$strict: finish research, show two choices and wait for an answer" FAIL
    fi
  done
done
rm -rf "$P18"

if node --test "$(dirname "$0")/workflow-choice.test.js"; then
  check "session choice lifecycle through the plugin hooks" PASS
else
  check "session choice lifecycle through the plugin hooks" FAIL
fi

echo "----"
echo "test-tdd-reminder-hook: $PASS PASS / $FAIL FAIL"
[ "$FAIL" -eq 0 ]
