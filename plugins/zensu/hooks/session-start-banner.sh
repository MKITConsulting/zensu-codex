#!/bin/bash
# SessionStart hook — user-facing "Zensu is active" banner + usage hints.
# Plain stdout (shown to the user, like session-start-pulse.sh). Fires only on
# fresh starts (source=startup/clear); silent on resume/compact to avoid spam.
# Gated by hooks.sessionBanner (default on). Companion: session-start-primer.sh
# (model-facing orientation via additionalContext).
set -u

CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-config.sh"

INPUT="$(cat)"

source "${CLAUDE_PLUGIN_ROOT}/hooks/lib/zensu-runtime.sh" 2>/dev/null || true
zensu_runtime_apply_project_dir "$INPUT" 2>/dev/null || true
zensu_hook_enabled sessionBanner || exit 0

# Only on fresh starts. Skip resume/compact. Missing source -> treat as startup.
SOURCE=""
if command -v node >/dev/null 2>&1; then
  SOURCE="$(printf '%s' "$INPUT" | node -e '
    let s=""; process.stdin.on("data",c=>s+=c);
    process.stdin.on("end",()=>{ try { const j=JSON.parse(s||"{}");
      process.stdout.write(typeof j.source==="string"?j.source:""); } catch(_){ process.stdout.write(""); } });
  ' 2>/dev/null)"
fi
case "$SOURCE" in
  resume|compact) exit 0 ;;
esac

VERSION="?"
if command -v node >/dev/null 2>&1; then
  V="$(node -e 'try{const p=require(process.argv[1]);process.stdout.write(p.version||"?")}catch(_){process.stdout.write("?")}' "${CLAUDE_PLUGIN_ROOT}/.codex-plugin/plugin.json" 2>/dev/null)"
  [ -n "$V" ] && VERSION="$V"
fi

echo "zensu: Zensu PLM v${VERSION} active — features as first-class citizens."
if zensu_tdd_strict_enabled; then
  echo "zensu: Flow — track features → implement (strict RED→GREEN TDD) → review chain → dashboard."
  echo "zensu: Tip — research and plan freely. Just before the first code edit, choose whether to run the \$zensu-tdd workflow (RED→GREEN + review chain). Run it and edits are TDD-gate-enforced; decline and you implement directly. You can switch later."
else
  echo "zensu: Flow — track features → implement (vanilla mode — the default; strict RED→GREEN is opt-in via hooks.tddImplementation=true) → review chain → dashboard."
  echo "zensu: Tip — research and plan freely. Just before the first code edit, choose whether to run the \$zensu-tdd workflow (vanilla implementation + review chain). Run it and the evidence audits + review chain are enforced; decline and you implement directly. You can switch later."
fi
echo "zensu: Skills — \$zensu-bootstrap · \$zensu-ghost-scan · \$zensu-implement · \$zensu-tdd · \$zensu-security-review · \$zensu-pulse · \$zensu-help (Q&A)."
if command -v zensu >/dev/null 2>&1; then
  echo "zensu: CLI ready ($(command -v zensu)) — Zensu skills drive it. On an auth error run: zensu auth login."
else
  echo "zensu: ⚠ 'zensu' CLI not found on PATH — Zensu skills need it. Install: curl -fsSL https://zensu.dev/install.sh | sh  then: zensu auth login."
fi
echo "zensu: Hide this banner: set hooks.sessionBanner=false in ~/.zensu/config.json."
exit 0
