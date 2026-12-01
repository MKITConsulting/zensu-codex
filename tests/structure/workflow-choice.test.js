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
      marker: path.join(project, '.zensu/state', 'workflow-choice-' + localEnv.ZENSU_SESSION_KEY + '.json'),
      choice: arg => execFileSync(process.execPath, [helper, arg], { env: localEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(),
      prompt: (prompt, extra) => hook('user-prompt-tdd-reminder.sh', 'UserPromptSubmit', { prompt, ...extra })?.hookSpecificOutput.additionalContext,
      log: (...args) => execFileSync('bash', [path.join(hooks, 'lib/zensu-log.sh'), ...args], { env: localEnv }),
      edit: () => hook('pre-edit-tdd-reminder.sh', 'PreToolUse', {
        tool_name: 'apply_patch', tool_input: '*** Begin Patch\n*** Add File: index.js\n+export {};\n*** End Patch',
      })?.hookSpecificOutput.permissionDecision,
      state: () => core.readWorkflowState({ projectRoot: project, sessionId: id }),
    };
  }
  return { root, project, session };
}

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
