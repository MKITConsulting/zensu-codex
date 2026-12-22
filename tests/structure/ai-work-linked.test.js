'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { sessionKey } = require('../../plugins/zensu/hooks/lib/session-control-core-v1.js');
const helper = require.resolve('../../plugins/zensu/hooks/lib/ai-work-capture-v1.js');
const hooks = path.resolve(path.dirname(helper), '..');

// Each helper and hook runs in a new process. PATH contains only the fixture's
// tools, and the fake CLI's call log lives outside both working directories.
function fakeCLI() {
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
  const send = value => console.log(JSON.stringify(value));
  const checkout = fs.realpathSync(process.env.HOME + '/linked');
  if (process.cwd() !== checkout && !process.cwd().startsWith(checkout + '/')) process.exit(1);
  process.chdir(process.env.HOME);
  fs.appendFileSync('calls', JSON.stringify(args) + '\n');
  if (process.env.REFUSE === args[1]) process.exit(1);
  const identity = {
    reportingUserId: 'aa4a33a4-9330-463a-a33c-8182f452637a', organizationId: 'e3e3a8b8-882c-4690-ac8a-e760dda9ef1e',
    workScope: 'product', productId: '1256ebc6-7113-47b3-829d-85ce7d172c50', featureRevisionId: null,
  };
  switch (args[1]) {
    case 'context':
      return send({ ...identity, ready: true, apiUrl: 'https://api.example.test', featureId: flag('--feature') });
    case 'start':
      fs.writeFileSync('unit', JSON.stringify({ ...identity, id: flag('--id'), taskScope: 'feature', featureId: flag('--feature'),
        source: flag('--source'), sourceVersion: flag('--source-version'), runKind: flag('--run-kind'), maintenanceReason: '', crossProductReason: '' }));
      return send({ id: flag('--id') });
    case 'get': {
      const unit = JSON.parse(fs.readFileSync('unit'));
      const result = fs.existsSync('result') ? JSON.parse(fs.readFileSync('result')) : null;
      return send({ ...unit, version: result ? 2 : 1, result,
        reviewUrl: 'https://app.example.test/review?unit=' + unit.id + (result ? '&result=' + result.id : '') });
    }
    case 'submit': {
      const id = flag('--event-id');
      fs.writeFileSync('result', JSON.stringify({ id, artifactRef: flag('--artifact'), criteriaVersion: flag('--criteria-version') }));
      return send({ id });
    }
    default: process.exit(1);
  }
}

test('a linked checkout keeps one private capture when the host regains Git write access', {
  skip: process.platform === 'win32' && 'requires POSIX permissions and a shebang',
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-work-linked-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const main = path.join(home, 'main'), linked = path.join(home, 'linked'), sub = path.join(linked, 'src');
  const env = { HOME: home, PATH: home };
  env.LOGIN = require('../fixtures/zensu-access.js')(home);
  fs.symlinkSync(cp.execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), path.join(home, 'git'));
  fs.symlinkSync(process.execPath, path.join(home, 'node'));
  fs.symlinkSync('/usr/bin/dirname', path.join(home, 'dirname'));
  // Keep the bounded health checks independent of per-process Node startup.
  fs.writeFileSync(path.join(home, 'cli.js'), '(' + fakeCLI + ')();\n');
  fs.writeFileSync(path.join(home, 'zensu'), [
    '#!/bin/sh',
    'case "$*" in',
    '  "--version") echo "zensu 0.22.0";;',
    '  "auth status") echo "$LOGIN";;',
    '  *--help) for name in product confirm feature feature-revision cross-product json id title maintenance-reason cross-product-reason source source-version run-kind event-id expected-version artifact criteria-version review-file; do echo "  --$name"; done;;',
    '  *) exec node "$HOME/cli.js" "$@";;',
    'esac', '',
  ].join('\n'), { mode: 0o700 });
  const git = (cwd, ...args) => cp.execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
    { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' }).trim();
  git(home, 'init', '-q', main);
  git(main, 'commit', '-qm', 'init', '--allow-empty');
  git(main, 'worktree', 'add', '-q', '--detach', linked);
  fs.mkdirSync(sub);
  const admin = git(linked, 'rev-parse', '--absolute-git-dir');
  const mode = fs.statSync(admin).mode & 0o777;
  fs.chmodSync(admin, 0o555);
  try { fs.accessSync(admin, fs.constants.W_OK); fs.chmodSync(admin, mode); return t.skip('chmod did not deny writes'); }
  catch (error) { assert.match(error.code, /^(EACCES|EPERM|EROFS)$/); }

  const id = 'linked-session', key = sessionKey(id);
  const task = ['--task', 'goal', '--title', 'Linked checkout', '--criteria', 'v1'];
  const scoped = [...task, '--feature', '7153b480-838c-4482-b2c2-11627953baf8'];
  const calls = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const direct = (action, ...args) => JSON.parse(cp.execFileSync(process.execPath,
    [helper, action, '--workspace', sub, '--session', key, ...args], { cwd: main, env, encoding: 'utf8', stdio: 'pipe' }));
  const hook = (action = 'hook', cwd = linked, session = id) => cp.execFileSync('/bin/bash',
    [path.join(hooks, action === 'primer' ? 'session-start-ai-work.sh' : 'stop-ai-work-capture.sh')],
    { cwd: main, env, encoding: 'utf8', input: JSON.stringify({ session_id: session, cwd }) });
  let unit;
  try {
    assert.equal(direct('begin', ...task).status, 'scope_pending');
    assert.equal(fs.existsSync(path.join(home, 'calls')), false);
    assert.equal(direct('preflight').status, 'feature_confirmation_required');
    assert.deepEqual(calls().at(-1), ['ai-work', 'context', '--json']);
    unit = direct('begin', ...scoped);
    assert.equal(unit.status, 'recording');
    assert.equal(direct('checkpoint').status, 'no_new_commit');
    assert.equal(direct('pause').status, 'capture_disabled');
    assert.equal(git(linked, 'status', '--porcelain', '-uall'), '');
  } finally { fs.chmodSync(admin, mode); }

  // The host Stop now has more permissions than the original helper.
  const before = calls().length;
  assert.equal(direct('preflight').status, 'capture_disabled');
  assert.equal(direct('checkpoint').status, 'capture_disabled');
  assert.equal(direct('recover').active.workId, unit.id);
  assert.equal(hook(), '');
  assert.equal(calls().length, before);
  env.REFUSE = 'start';
  assert.throws(() => direct('begin', ...scoped), /cli_failed/);
  delete env.REFUSE;
  assert.equal(direct('checkpoint').status, 'capture_disabled');
  assert.equal(direct('begin', ...scoped).id, unit.id);

  fs.writeFileSync(path.join(sub, 'change'), 'implementation\n');
  assert.equal(direct('checkpoint').status, 'uncommitted_work');
  git(linked, 'add', '.');
  assert.equal(git(linked, 'diff', '--cached', '--name-only'), 'src/change');
  git(linked, 'commit', '-qm', 'change');
  const active = calls().length;
  assert.equal(hook('hook', main), '');
  assert.equal(hook('hook', linked, 'another-session'), '');
  assert.equal(calls().length, active);
  env.REFUSE = 'context';
  assert.match(hook(), /cli_failed/);
  assert.doesNotMatch(hook('primer', linked, 'another-session'), /cli_failed/);
  assert.equal(hook('hook', linked, 'another-session'), '');
  assert.match(hook('primer'), /cli_failed/);
  delete env.REFUSE;
  assert.match(hook(), new RegExp('submitted for review at .*unit=' + unit.id));
  assert.doesNotMatch(hook('primer'), /cli_failed/);
  assert.equal(hook(), '');
  assert.equal(direct('checkpoint').status, 'already_submitted');
  const submissions = calls().filter(args => args[1] === 'submit' && !args.includes('--help'));
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0][2], unit.id);
  assert.equal(submissions[0][submissions[0].indexOf('--artifact') + 1], 'commit:' + git(linked, 'rev-parse', 'HEAD'));
  assert.equal(git(linked, 'status', '--porcelain', '-uall'), '');
});
