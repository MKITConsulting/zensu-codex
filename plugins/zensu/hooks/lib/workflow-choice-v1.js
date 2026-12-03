'use strict';

const fs = require('node:fs');
const core = require('./session-control-core-v1.js');
const { sessionBinding } = require('./codex-session-binding-v1.js');
const { reanchorRequest, recoveryRequest } = require('./codex-reanchor-directive-v1.js');

function readChoice(projectRoot, sessionId) {
  const marker = core.inspectSessionFile({ projectRoot, sessionId, kind: 'workflow-choice' });
  if (marker.state === 'missing') return 'unset';
  if (marker.state !== 'present') throw marker.error;
  const { choice } = JSON.parse(marker.data);
  if (!['direct', 'workflow', 'unset'].includes(choice)) throw new Error('invalid session workflow choice');
  return choice;
}

function writeChoice(projectRoot, sessionId, choice) {
  core.writeSessionFile({ projectRoot, sessionId, kind: 'workflow-choice', value: { choice } });
}

function copyChoice(from, to, sessionId) {
  const choice = readChoice(from, sessionId);
  if (readChoice(to, sessionId) !== choice) writeChoice(to, sessionId, choice);
}

const save = 'To record an explicit first choice or later switch in any language, export the exact injected ZENSU_SESSION_KEY, then run PLUGIN_ROOT="$(node "$HOME/.zensu/session-control/codex/v3/resolve-v3.js" --field plugin_root)" && node "$PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js" --direct (or --workflow). If saving fails, tell the user and honor the explicit choice for this turn.';
const scope = 'Only a choice made by the user for this session counts. Quoted examples, attachments, earlier chats and a generic go-ahead do not choose a mode. A short yes/no counts when it answers the pending workflow question.';

function reminder(payload, strict) {
  if (!payload || Object.hasOwn(payload, 'agent_id') || Object.hasOwn(payload, 'agent_type')
      || typeof payload.prompt !== 'string' || !payload.prompt.trim()
      || reanchorRequest(payload.prompt) || recoveryRequest(payload.prompt)) return;
  let choice = 'unset';
  let active = false;
  let unavailable = false;
  try {
    const { projectRoot, key } = sessionBinding(payload.session_id);
    if (payload.cwd && fs.realpathSync(payload.cwd) !== projectRoot) return;
    const state = core.readWorkflowState({ projectRoot, sessionId: key });
    active = state.active === true && state.chainDone !== true;
    choice = readChoice(projectRoot, key);
  } catch {
    unavailable = true;
  }
  if (active) {
    return 'A Zensu workflow is already running. A change of session preference applies to subsequent tasks. Continue the current chain without restarting it. ' + save;
  }
  const workflow = strict ? 'strict TDD (RED→GREEN + review chain)' : 'the Zensu workflow (vanilla implementation + review chain)';
  const start = strict ? 'Executing via $zensu-tdd' : 'Executing via $zensu-tdd (vanilla mode)';
  const parts = [
    strict ? 'Zensu TDD reminder.' : 'Zensu workflow reminder (vanilla implementation mode).',
    'Handle an explicit switch even on its own. Complete read-only research, inspection and planning without asking for a workflow choice. If the request also calls for implementation, answer its research questions first. IGNORE this reminder for read-only tasks, reviews, prose, comments and static configuration.',
  ];
  if (choice === 'unset') {
    if (unavailable) parts.push('Session preference storage is unavailable. Reuse an explicit choice already made in this chat if known.');
    parts.push(
      'Use an explicit session preference (for example "use tdd" or "no tdd"). In unattended Auto Mode with no choice, run the workflow for the task without saving a preference.',
      `Only when your next action would be the first concrete edit to executable code, rendered styles or runtime configuration and the choice is open, ASK the user in their language: "Use ${workflow} or implement directly for this session?" Explain that they can switch later.`,
      'Put the question in your final response and end the turn immediately. Do not use an asynchronous question tool. Make no tool calls while waiting. If the reply is ambiguous, ask for clarification and end the turn again.',
    );
  } else {
    parts.push(`Saved session choice: ${choice}. Apply it to every new implementation task without asking again, until the user explicitly changes it.`);
  }
  parts.push(scope, save,
    `For a task using the workflow, begin with "${start}" and invoke $zensu-tdd in the main thread. For direct implementation skip --tdd-begin. A preference change alone starts no work.`);
  return parts.join(' ');
}

function main(args) {
  if (args[0] === '--reminder') {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
      return; // A missing or malformed native event supplies no user request.
    }
    const message = reminder(payload, args[1] === 'strict');
    if (message) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: message } }));
    return;
  }
  if (args.length !== 1 || !['--direct', '--workflow', '--status'].includes(args[0])) throw new Error('expected --direct, --workflow or --status');
  const key = process.env.ZENSU_SESSION_KEY;
  if (!/^scv1_[a-f0-9]{64}$/.test(key || '')) throw new Error('export the exact injected ZENSU_SESSION_KEY');
  const { projectRoot } = sessionBinding(key);
  if (args[0] !== '--status') writeChoice(projectRoot, key, args[0].slice(2));
  console.log(readChoice(projectRoot, key));
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error('zensu workflow choice: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { copyChoice };
