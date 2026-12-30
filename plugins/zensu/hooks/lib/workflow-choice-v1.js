'use strict';

const fs = require('node:fs');
const core = require('./session-control-core-v1.js');
const { sessionBinding } = require('./codex-session-binding-v1.js');
const { reanchorRequest, recoveryRequest } = require('./codex-reanchor-directive-v1.js');

function readChoice(projectRoot, sessionId) {
  const marker = core.inspectSessionFile({ projectRoot, sessionId, kind: 'workflow-choice' });
  if (marker.state === 'missing') return 'unset';
  if (marker.state !== 'present') throw marker.error;
  const { choice, pending } = JSON.parse(marker.data);
  if (!['direct', 'workflow', 'unset'].includes(choice)) throw new Error('invalid session workflow choice');
  if (choice === 'unset' && pending === true) return 'pending';
  return choice;
}

function writeChoice(projectRoot, sessionId, choice) {
  // An older reader must still see an unanswered form as an open choice.
  const value = choice === 'pending' ? { choice: 'unset', pending: true } : { choice };
  core.writeSessionFile({ projectRoot, sessionId, kind: 'workflow-choice', value });
}

function copyChoice(from, to, sessionId) {
  const choice = readChoice(from, sessionId);
  if (readChoice(to, sessionId) !== choice) writeChoice(to, sessionId, choice);
}

const resolveRoot = 'PLUGIN_ROOT="$(node "$HOME/.zensu/session-control/codex/v3/resolve-v3.js" --field plugin_root)"';
const helper = resolveRoot + ' && node "$PLUGIN_ROOT/hooks/lib/workflow-choice-v1.js"';
const save = `To record an explicit first choice or later switch in any language, export the exact injected ZENSU_SESSION_KEY, then run ${helper} --workflow for the Zensu workflow or use --direct for direct implementation. Save before starting. If saving fails, tell the user and honor the explicit choice for this turn without bypassing a pending edit gate. A change of preference on its own starts no work.`;
const scope = 'Only a choice made by the user for this session counts. Quoted examples, attachments, earlier chats, answers to other forms and a generic go-ahead do not choose a mode.';
const research = 'Complete read-only research, inspection and planning without asking for a workflow choice. If the request also calls for implementation, answer its research questions first.';

// Both hooks can run independently. Keep the form and the wait contract identical.
function ask(strict) {
  const mode = strict ? 'strict RED→GREEN TDD and code review' : 'implementation and code review';
  const form = { questions: [{
    title: `How should I implement changes for this session? The Zensu workflow includes ${mode}. You can switch later.`,
    options: ['Use the Zensu workflow', 'Implement directly'],
  }] };
  return [
    'Only when your next action would be the first concrete edit to executable code, rendered styles or runtime configuration, check the session choice.',
    'Use an explicit session preference (for example "use tdd" or "no tdd"). In unattended Auto Mode with no choice and no pending question, run the workflow for the task without saving a preference.',
    'Only if an interactive choice is still missing, run the session helper below with --await-choice before asking. Reuse an existing direct or workflow result without asking. A pending result still needs an answer. If storage is unavailable, still ask and wait.',
    `For this missing choice, ASK the user for this session via request_user_input_async. Translate this one native form into the user's language, keeping exactly two options in this order: ${JSON.stringify(form)}.`,
    'Keep both labels literal. In German, use the technical cognate of "implement" in the infinitive with the adverb first.',
    'If the async tool is unavailable, use request_user_input where supported. Only if neither form works, ask the same question in chat and end the turn.',
    'Wait for an explicit user selection or an unambiguous typed choice. The async acknowledgement (accepted: true), preselection, silence, cancellation and timeouts never select an option.',
    'While waiting, do not save a choice, run --tdd-begin, edit or delegate implementation. After async delivery, use clock.sleep if available to wait for new user input. Otherwise end the turn without repeating the form in chat. Never default after a delay.',
    'If a form is already open, wait for its answer without duplicating it. If the reply is ambiguous, ask for clarification with the same two choices and keep waiting. If cancelled, leave the choice pending and stop. Show the form again when the user resumes implementation.',
  ].join(' ');
}

function primer(strict) {
  return [
    strict ? 'Zensu PLM plugin is active in strict mode.' : 'Zensu PLM plugin is active in vanilla implementation mode (the default, strict RED→GREEN is opt-in via hooks.tddImplementation=true).',
    research,
    'Reuse the saved session workflow choice until the user explicitly changes it. If the per-prompt reminder did not supply it, use the session helper below with --status at the first edit.',
    ask(strict), scope, save,
    `For the Zensu workflow, run the implementation in the main thread. FIRST export the exact ZENSU_SESSION_KEY injected by Session Control v1, then run ${resolveRoot} && bash "$PLUGIN_ROOT/hooks/lib/zensu-log.sh" --tdd-begin.`,
    strict
      ? 'Declare every phase BEFORE acting via --phase <RED_WRITE|RED_RUN|RED_FAIL|IMPL|GREEN_RUN|GREEN_PASS> --step <id> (the --step id is required on every marker, the gate matches IMPL against RED_FAIL per step and DENIES production edits without it).'
      : 'It echoes the frozen mode vanilla. No RED→GREEN ceremony or --step phase markers are required, tests are at your discretion, the edit gate passes through.',
    'Complete the Phase 5/6 evidence audits and guaranteed review chain (spawn the zensu-code-reviewer subagent, or fan out five zensu-review-aspect subagents, each with the exact spawn_agent call that $zensu-tdd Phase 6 step 10 spells: an underscore task_name new in the thread, never the hyphenated role name). Root-dependent state markers stay in the main thread.',
    'For direct implementation never run --tdd-begin. Prose, comments and static configuration need no workflow choice. Feature planning and tracking run in the main thread via $zensu-bootstrap, $zensu-ghost-scan, and the other $zensu-* skills. The neutral zensu-plm subagent may only advise from project files. Use $zensu-help to answer questions about Zensu. This is a one-time per-session orientation.',
  ].join(' ');
}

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
  const start = strict ? 'Executing via $zensu-tdd' : 'Executing via $zensu-tdd (vanilla mode)';
  const parts = [
    strict ? 'Zensu TDD reminder.' : 'Zensu workflow reminder (vanilla implementation mode).',
    'Handle an explicit switch even on its own.', research,
    'IGNORE this reminder for read-only tasks, reviews, prose, comments and static configuration.',
  ];
  if (choice === 'unset' || choice === 'pending') {
    if (unavailable) parts.push('Session preference storage is unavailable. Reuse an explicit choice already made in this chat if known.');
    if (choice === 'pending') parts.push('Workflow choice pending. Process the user’s answer first. A clear choice needs no new form.');
    parts.push(ask(strict));
  } else {
    parts.push(`Saved session choice: ${choice}. Apply it to every new implementation task without asking again, until the user explicitly changes it.`);
  }
  parts.push(scope, save,
    `For a task using the workflow, begin with "${start}" and invoke $zensu-tdd in the main thread. For direct implementation skip --tdd-begin.`);
  return parts.join(' ');
}

function main(args) {
  if (args[0] === '--primer') {
    if (args[2] === '--hook') {
      const { shouldPrime } = require('./codex-primer-history-v1.js');
      if (!shouldPrime(fs.readFileSync(0, 'utf8'), primer)) return;
    }
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: primer(args[1] === 'strict') } }));
    return;
  }
  if (args[0] === '--reminder') {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
      return; // A missing or malformed native event supplies no user request.
    }
    const strict = args[1] === 'strict';
    const eligibleReminder = reminder(payload, strict);
    if (!eligibleReminder) return;
    let message = args.includes('--no-reminder') ? undefined : eligibleReminder;
    if (args.includes('--check-primer') && payload.hook_event_name === 'UserPromptSubmit') {
      const { withMissingPrimer } = require('./codex-primer-history-v1.js');
      message = withMissingPrimer(payload, primer, strict, message);
    }
    if (message) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: message } }));
    return;
  }
  if (args.length !== 1 || !['--direct', '--workflow', '--status', '--await-choice'].includes(args[0])) throw new Error('expected --direct, --workflow, --await-choice or --status');
  const key = process.env.ZENSU_SESSION_KEY;
  if (!/^scv1_[a-f0-9]{64}$/.test(key || '')) throw new Error('export the exact injected ZENSU_SESSION_KEY');
  const { projectRoot } = sessionBinding(key);
  if (args[0] === '--await-choice') {
    if (readChoice(projectRoot, key) === 'unset') {
      const state = core.readWorkflowState({ projectRoot, sessionId: key });
      if (state.active && !state.chainDone) throw new Error('a workflow is already running');
      writeChoice(projectRoot, key, 'pending');
    }
  } else if (args[0] !== '--status') writeChoice(projectRoot, key, args[0].slice(2));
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
