'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const access = require('../../plugins/zensu/hooks/lib/codex-access-v1.js');

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zensu-access-'));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const binary = path.join(home, process.platform === 'win32' ? 'zensu.exe' : 'zensu');
  fs.writeFileSync(binary, '', { mode: 0o700 });
  const original = process.env;
  process.env = { HOME: home, PATH: home };
  t.after(() => { process.env = original; fs.rmSync(home, { recursive: true, force: true }); });
  const state = { login: 'Logged in to https://api.example.test as private@example.test (Org)', expiry: 'until tomorrow' };
  t.mock.method(cp, 'spawnSync', (command, args, opts) => {
    assert.equal(command, fs.realpathSync(binary));
    assert.equal(opts.env.ZENSU_NO_UPDATE_CHECK, '1');
    assert.deepEqual(args, ['auth', 'status']);
    return { status: state.failed ? 1 : 0, stdout: state.login + '\nToken valid ' + state.expiry + '\n' };
  });
  const run = (...args) => access.run(args, repo);
  return { home, repo, state, run, file: path.join(home, '.zensu', 'codex-access-v1', 'decision.json') };
}

test('one explicit decision survives expiry, another project and an offline revoke', t => {
  const { home, state, run, file } = setup(t);
  const first = run('status');
  assert.equal(first.status, 'access_required');
  assert.match(access.guidance(first), /Allow and remember/);
  for (const args of [['allow'], ['allow','--confirm','wrong'], ['allow','--confirm', first.key,'extra']]) {
    assert.equal(run(...args).status, 'access_unavailable');
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(run('deny','--confirm',first.key).status, 'access_denied');
  assert.match(access.guidance(run('status')), /Do not ask again/);
  assert.equal(run('allow','--confirm', first.key).status, 'access_unavailable');
  assert.equal(run('allow','--confirm', run('status').key).status, 'access_granted');
  const other = path.join(home, 'another'); fs.mkdirSync(other);
  state.expiry = 'until next week';
  assert.equal(access.run(['status'], other).status, 'access_granted');
  assert.match(access.guidance(run('status')), /without asking for access again/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8') + JSON.stringify(first), /private@|Org|Token/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  state.failed = true;
  assert.equal(run('revoke').status, 'access_revoked');
  state.failed = false;
  assert.equal(run('status').status, 'access_denied');
});

test('a later revoke invalidates an outstanding answer in another session, even before first consent', t => {
  const { home, run, file, state } = setup(t);
  const other = (...args) => access.run(args, path.join(home, 'repo'));
  const first = run('status');
  assert.equal(other('revoke').status, 'access_revoked');
  assert.equal(run('allow', '--confirm', first.key).status, 'access_unavailable');
  assert.equal(run('status').status, 'access_denied');
  const login = state.login;
  state.login = login.replace('private@', 'another@').replace('api.', 'other.');
  assert.equal(run('status').status, 'access_denied');
  state.login = login;
  const fresh = run('status');
  fs.writeFileSync(file + '.lock', '');
  assert.equal(run('allow', '--confirm', fresh.key).status, 'access_unavailable');
  assert.equal(run('status').status, 'access_denied');
  fs.unlinkSync(file + '.lock');
  assert.equal(run('allow', '--confirm', fresh.key).status, 'access_granted');
  const pending = run('status');
  assert.equal(other('revoke').status, 'access_revoked');
  assert.equal(run('allow', '--confirm', pending.key).status, 'access_unavailable');
  assert.equal(run('status').status, 'access_denied');
  state.login = login.replace('private@', 'another@');
  assert.equal(run('status').status, 'access_required');
});

test('changed login, org, host and stale answers do not reuse access', t => {
  const { run, state } = setup(t);
  const { key } = run('status');
  run('allow','--confirm',key);
  const login = state.login;
  for (const from of ['api.', 'private@', 'Org']) {
    state.login = login.replace(from, 'new' + from);
    assert.equal(run('status').status, 'access_required');
    assert.equal(run('allow','--confirm',key).status, 'access_unavailable');
  }
  for (state.login of ['Not logged in.', 'Logged in to https://a.test via API key', 'Logged in to https://a.test as (unknown user)',
    login.replace('api.', 'user:secret@api.'), login.replace('.test as', '.test?key=secret as')]) {
    assert.equal(run('status').status, 'access_unavailable');
  }
  state.login = login;
  process.env.ZENSU_API_URL = 'https://other.example.test';
  assert.equal(run('status').status, 'access_unavailable');
  delete process.env.ZENSU_API_URL;
  process.env.ZENSU_SESSION_TOKEN = 'fixture';
  assert.equal(run('status').status, 'access_unavailable');
});

test('unsafe files, checkout executables and failed persistence cannot grant access', t => {
  const { repo, run, file } = setup(t);
  const { key } = run('status');
  const deny = t.mock.method(fs, 'renameSync', () => { throw new Error('denied'); });
  assert.equal(run('allow','--confirm',key).status, 'access_unavailable');
  assert.equal(run('status').status, 'access_required');
  deny.mock.restore();
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  assert.equal(run('status').status, 'access_unavailable');
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(repo, 'forged'), file);
    assert.equal(run('allow','--confirm',key).status, 'access_unavailable');
    fs.unlinkSync(file);
  }
});

test('an executable in the checkout blocks auth and fallback to a later installed CLI', t => {
  const { home, repo, run } = setup(t);
  fs.writeFileSync(path.join(repo, process.platform === 'win32' ? 'zensu.exe' : 'zensu'), '', { mode: 0o700 });
  process.env.PATH = [repo, home].join(path.delimiter);
  assert.equal(run('status').status, 'access_unavailable');
  assert.equal(cp.spawnSync.mock.calls.length, 0);
});
