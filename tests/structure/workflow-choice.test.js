'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const plugin = path.resolve(__dirname, '../../plugins/zensu');
const hooks = path.join(plugin, 'hooks');
const core = require(path.join(hooks, 'lib/session-control-core-v1.js'));

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-choice-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const env = { ...process.env, HOME: root, ZENSU_CONFIG: path.join(root, 'config.json'), CLAUDE_PLUGIN_ROOT: plugin };
  fs.writeFileSync(env.ZENSU_CONFIG, '{"hooks":{"tddImplementation":true}}');
  const helper = path.join(hooks, 'lib/workflow-choice-v1.js');
  function session(id) {
    const payload = { cwd: project, session_id: id };
    const localEnv = { ...env, ZENSU_SESSION_KEY: core.sessionKey(id) };
    function hook(name, event, extra = {}) {
      const result = execFileSync('bash', [path.join(hooks, name)], {
        cwd: project, env: localEnv, encoding: 'utf8',
        input: JSON.stringify({ ...payload, hook_event_name: event, ...extra }),
      }).trim();
      return result ? JSON.parse(result) : null;
    }
    function start(source) { hook('session-start-session-control.sh', 'SessionStart', { source }); }
    start('startup');
    return {
      start,
      primer: (source, transcript_path) => hook('session-start-primer.sh', 'SessionStart', { source, transcript_path })?.hookSpecificOutput,
      marker: path.join(project, '.zensu/state', 'workflow-choice-' + localEnv.ZENSU_SESSION_KEY + '.json'),
      choice: arg => execFileSync(process.execPath, [helper, arg], { env: localEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(),
      prompt: (prompt, extra) => hook('user-prompt-tdd-reminder.sh', 'UserPromptSubmit', { prompt, ...extra })?.hookSpecificOutput.additionalContext,
      log: (...args) => execFileSync('bash', [path.join(hooks, 'lib/zensu-log.sh'), ...args], { env: localEnv, stdio: 'pipe' }),
      edit: (files = ['index.js']) => hook('pre-edit-tdd-reminder.sh', 'PreToolUse', {
        tool_name: 'apply_patch', tool_input: '*** Begin Patch\n' + files.map(file => `*** Add File: ${file}\n+example\n`).join('') + '*** End Patch',
      })?.hookSpecificOutput.permissionDecision,
      state: () => core.readWorkflowState({ projectRoot: project, sessionId: id }),
    };
  }
  return { root, project, session };
}

test('resume restores a missing primer once and preserves the saved choice and workflow state', t => {
  const f = fixture(t);
  const s = f.session('older');
  const transcript = path.join(f.root, 'rollout.jsonl');
  const entry = (role, text) => JSON.stringify({
    type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
  });
  s.choice('--direct');
  const before = s.state();
  const expected = s.primer('startup');
  assert.equal(expected.hookEventName, 'SessionStart');
  assert.match(expected.additionalContext, /strict RED→GREEN TDD/);
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'older' } }),
    entry('user', expected.additionalContext),
    entry('assistant', expected.additionalContext),
    entry('developer', expected.additionalContext.slice(0, 100)),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: expected.additionalContext } }),
    '{malformed',
    entry('user', 'x'.repeat(5 * 1024 * 1024)),
    '',
  ].join('\n'));
  const original = fs.readFileSync(transcript);
  assert.deepEqual(s.primer('resume', transcript), expected);
  assert.deepEqual(fs.readFileSync(transcript), original);
  fs.appendFileSync(transcript, entry('developer', expected.additionalContext) + '\n');
  assert.equal(s.primer('resume', transcript), undefined);
  assert.deepEqual(s.state(), before);
  assert.equal(s.choice('--status'), 'direct');
  assert.deepEqual(s.primer('clear', transcript), expected);
  assert.equal(s.primer('compact', transcript), undefined);
});

test('resume uses the configured mode, honors opt-out and handles unavailable history', t => {
  const f = fixture(t);
  const s = f.session('legacy');
  const config = path.join(f.root, 'config.json');
  const transcript = path.join(f.root, 'rollout.jsonl');
  fs.writeFileSync(config, '{"hooks":{"tddImplementation":false}}');
  const expected = s.primer('startup');
  assert.match(expected.additionalContext, /vanilla implementation mode/);
  assert.deepEqual(s.primer('resume', null), expected);
  assert.deepEqual(s.primer('resume', transcript), expected);
  assert.deepEqual(s.primer('resume', f.root), expected);
  fs.writeFileSync(config, '{"hooks":{"sessionBanner":false}}');
  assert.equal(s.primer('resume', transcript), undefined);
});

test('resume only trusts a primer in the current session and its latest replacement history', t => {
  const f = fixture(t);
  const s = f.session('resumed');
  const transcript = path.join(f.root, 'rollout.jsonl');
  const expected = s.primer('startup');
  const message = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: expected.additionalContext }] };
  const meta = { type: 'session_meta', payload: { id: 'resumed' } };
  const original = { type: 'response_item', payload: message };
  const compact = (...items) => ({ type: 'compacted', payload: { replacement_history: items } });
  function resume(...records) {
    fs.writeFileSync(transcript, records.map(r => JSON.stringify(r)).join('\n'));
    return s.primer('resume', transcript);
  }
  assert.deepEqual(resume(original), expected);
  assert.deepEqual(resume({ type: 'session_meta', payload: { id: 'other' } }, original), expected);
  assert.deepEqual(resume(meta, original, compact({ ...message, role: 'user' })), expected);
  assert.equal(resume(meta, compact(message)), undefined);
  assert.deepEqual(resume(meta, compact(message), compact()), expected);
  assert.deepEqual(resume(meta, original, compact({ type: 'compaction', encrypted_content: 'x'.repeat(5 * 1024 * 1024) })), expected);
  assert.equal(resume(meta, original, compact(), original), undefined);
});

test('open chats receive the complete missing primer on the next prompt only', t => {
  const f = fixture(t);
  const s = f.session('open');
  const transcript_path = path.join(f.root, 'open.jsonl');
  const append = (type, payload) => fs.appendFileSync(transcript_path, JSON.stringify({ type, payload }) + '\n');
  const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
  const prompt = () => s.prompt('Continue.', { transcript_path });
  const primer = s.primer('startup').additionalContext;
  s.choice('--direct');
  const before = s.state();
  append('session_meta', { id: 'open' });
  append('response_item', message('user', primer));
  append('response_item', message('developer', primer.slice(0, -1)));
  append('response_item', { type: 'function_call_output', output: primer });
  const original = fs.readFileSync(transcript_path);
  const first = prompt();
  assert.equal(first.split(primer).length, 2);
  assert.match(first, /Saved session choice: direct/);
  assert.deepEqual(fs.readFileSync(transcript_path), original);
  // Only a developer message recorded by Codex confirms delivery.
  const delivered = message('developer', first);
  append('response_item', delivered);
  assert.equal(prompt(), s.prompt('Continue.'));
  assert.equal(s.primer('resume', transcript_path), undefined);
  append('compacted', { replacement_history: [delivered] });
  assert.equal(prompt(), s.prompt('Continue.'));
  append('compacted', { replacement_history: [message('user', first)] });
  assert.equal(prompt(), first);
  append('response_item', message('developer', primer));
  assert.equal(prompt(), s.prompt('Continue.'));
  assert.equal(s.choice('--status'), 'direct');
  assert.deepEqual(s.state(), before);
});

test('prompt catch-up respects both switches, main chat boundaries and transcript identity', t => {
  const f = fixture(t);
  const s = f.session('active');
  const config = path.join(f.root, 'config.json');
  const transcript_path = path.join(f.root, 'active.jsonl');
  const prompt = extra => s.prompt('Continue.', { transcript_path, ...extra });
  const write = id => fs.writeFileSync(transcript_path, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  const settings = hooks => fs.writeFileSync(config, JSON.stringify({ hooks }));
  settings({});
  const primer = s.primer('startup').additionalContext;
  const normal = s.prompt('Continue.');
  assert.match(primer, /vanilla implementation/);
  assert.equal(prompt(), normal);
  assert.equal(prompt({ transcript_path: f.root }), normal);
  write('another');
  assert.equal(prompt(), normal);
  write('active');
  assert.equal(prompt({ agent_id: 'other' }), undefined);
  assert.equal(prompt({ agent_type: 'explorer' }), undefined);
  for (const prompt of [' ', 'zensu reanchor', 'zensu recover-session --restore']) {
    assert.equal(s.prompt(prompt, { transcript_path }), undefined);
  }
  settings({ sessionBanner: false });
  assert.equal(prompt(), normal);
  settings({ tddReminder: false });
  assert.equal(prompt(), primer);
  settings({ tddReminder: false, sessionBanner: false });
  assert.equal(prompt(), undefined);
  settings({});
  const other = f.session('other');
  assert.equal(other.prompt('Continue.', { transcript_path }), other.prompt('Continue.'));
  assert.equal(prompt().split(primer).length, 2);
  assert.equal(s.choice('--status'), 'unset');
});

test('ask once, persist either answer, switch in place, keep different chats independent', t => {
  const f = fixture(t);
  const first = f.session('first');
  assert.equal(execFileSync('bash', [path.join(hooks, 'user-prompt-tdd-reminder.sh')], {
    input: '{', encoding: 'utf8', env: { ...process.env, HOME: f.root },
  }), '');
  assert.match(first.prompt('Implement a filter.'), /ASK the user.*for this session/);
  assert.match(first.prompt('Go ahead.'), /reply is ambiguous/);
  assert.equal(first.choice('--status'), 'unset');
  assert.equal(fs.existsSync(first.marker), false);
  assert.equal(first.choice('--direct'), 'direct');
  assert.equal(first.state().active, false);
  for (const source of ['compact', 'resume']) {
    first.start(source);
    const reminder = first.prompt('Adjust the filter.');
    assert.match(reminder, /Saved session choice: direct/);
    assert.doesNotMatch(reminder, /ASK the user/);
  }
  const second = f.session('second');
  assert.match(second.prompt('Implement a filter.'), /ASK the user/);
  assert.equal(second.choice('--workflow'), 'workflow');
  assert.equal(first.choice('--status'), 'direct');
  assert.equal(first.choice('--workflow'), 'workflow');
  assert.match(first.prompt('Implement the next change.'), /Saved session choice: workflow/);
  assert.equal(first.state().active, false, 'a preference-only switch starts no chain');
  assert.equal(first.choice('--direct'), 'direct');
  assert.equal(second.choice('--status'), 'workflow');
  assert.equal(first.prompt('Read this file.', { agent_id: 'child' }), undefined);
  assert.equal(first.prompt('Read this file.', { cwd: f.root }), undefined);
  assert.equal(first.prompt('zensu reanchor'), undefined);
});

test('only an explicit answer releases the pending form in this session', t => {
  const f = fixture(t);
  const s = f.session('form');
  const other = f.session('independent');
  assert.equal(s.choice('--status'), 'unset');
  assert.equal(s.edit(), undefined, 'an ordinary inactive baseline stays unchanged');
  assert.equal(s.choice('--await-choice'), 'pending');
  assert.equal(s.choice('--await-choice'), 'pending');
  assert.equal(other.edit(), undefined);
  assert.equal(other.choice('--status'), 'unset');
  assert.equal(s.edit(['README.md']), undefined);
  assert.equal(s.edit(['NOTES.TXT']), undefined);
  assert.equal(s.edit(['README.md', 'app.css']), 'deny');
  assert.equal(s.edit(['runtime.json']), 'deny');
  for (const source of ['compact', 'resume']) {
    s.start(source);
    assert.match(s.prompt('Go ahead.'), /Workflow choice pending/);
    assert.equal(s.choice('--status'), 'pending');
    assert.equal(s.edit(), 'deny');
    assert.throws(() => s.log('--tdd-begin'), /workflow choice pending/i);
    assert.equal(s.state().active, false);
  }
  assert.equal(s.choice('--direct'), 'direct');
  assert.equal(s.choice('--await-choice'), 'direct', 'do not overwrite an existing answer');
  assert.doesNotMatch(s.prompt('Next edit.'), /request_user_input_async|--await-choice/);
  assert.equal(s.edit(), undefined);
  assert.equal(s.state().active, false);

  assert.equal(other.choice('--await-choice'), 'pending');
  assert.equal(other.choice('--workflow'), 'workflow');
  assert.equal(other.choice('--await-choice'), 'workflow');
  assert.doesNotMatch(other.prompt('Next edit.'), /request_user_input_async|--await-choice/);
  other.log('--tdd-begin');
  assert.equal(other.state().active, true);
  assert.equal(other.edit(), 'deny', 'the chosen strict workflow still enforces the phase gate');
});

test('a worktree move preserves an unanswered form and a subsequent answer', t => {
  const { copyChoice } = require(path.join(hooks, 'lib/workflow-choice-v1.js'));
  const from = fixture(t);
  const to = fixture(t);
  const first = from.session('move');
  const second = to.session('move');
  first.choice('--await-choice');
  copyChoice(from.project, to.project, 'move');
  assert.equal(second.choice('--status'), 'pending');
  assert.equal(second.edit(), 'deny');
  second.choice('--direct');
  copyChoice(to.project, from.project, 'move');
  assert.equal(first.choice('--status'), 'direct');
  assert.equal(first.edit(), undefined);
});

test('an active workflow without a saved preference cannot be put back into waiting', t => {
  const s = fixture(t).session('unattended');
  s.log('--tdd-begin');
  assert.throws(() => s.choice('--await-choice'), /already running/);
  assert.equal(s.choice('--status'), 'unset');
  assert.match(s.prompt('Continue.'), /already running/);
});

test('a change during a strict chain preserves its gates until completion', t => {
  const s = fixture(t).session('strict');
  s.choice('--workflow');
  s.log('--tdd-begin');
  const before = s.state();
  assert.match(s.prompt('Use direct implementation from now on.'), /already running/);
  s.choice('--direct');
  assert.deepEqual(s.state(), before);
  assert.equal(s.edit(), 'deny');
  s.log('--chain-done');
  assert.match(s.prompt('Add another filter.'), /Saved session choice: direct/);
  assert.equal(s.edit(), undefined, 'the completed strict phase cannot block direct implementation');
  s.choice('--workflow');
  assert.match(s.prompt('Build a view.'), /Saved session choice: workflow/);
  assert.equal(s.edit(), 'deny', 'only a saved direct choice releases the old strict phase');
  s.log('--tdd-begin');
  assert.equal(s.state().chainDone, false);
  assert.equal(s.edit(), 'deny', 'the new strict chain enforces its own gate');
  s.log('--tdd-reset');
  assert.match(s.prompt('Update a view.'), /Saved session choice: workflow/);
});

test('a malformed or unsafe marker never selects a mode', t => {
  const f = fixture(t);
  const s = f.session('invalid');
  s.choice('--direct');
  fs.writeFileSync(s.marker, '{"choice":"true"}');
  const text = s.prompt('Build a header.');
  assert.match(text, /storage is unavailable/);
  assert.doesNotMatch(text, /Saved session choice:/);
  assert.throws(() => s.choice('--status'));
  assert.equal(s.choice('--workflow'), 'workflow');
  fs.unlinkSync(s.marker);
  const other = path.join(f.root, 'other');
  fs.writeFileSync(other, '{"choice":"direct"}');
  fs.linkSync(other, s.marker);
  assert.throws(() => s.choice('--direct'));
  assert.equal(fs.readFileSync(other, 'utf8'), '{"choice":"direct"}');
});
