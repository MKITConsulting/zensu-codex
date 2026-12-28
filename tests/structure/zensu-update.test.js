'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { review, parseArgs } = require('../../scripts/zensu-update');

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zensu-update-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'trusted checkout');
  const plugin = path.join(repo, 'plugins/zensu');
  const root = path.join(home, 'plugins/cache/zensu/zensu/1.1.0');
  fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(plugin, '.codex-plugin'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  const id = 'zensu@zensu';
  const command = 'bash "${CLAUDE_PLUGIN_ROOT}/hooks/start.sh"';
  const handlers = Array.from({ length: 4 }, () => ({ type: 'command', command }));
  const hookFile = path.join(plugin, 'hooks/hooks.json');
  fs.writeFileSync(hookFile, JSON.stringify({ hooks: { SessionStart: [{ hooks: handlers }] } }));
  for (const version of ['1.0.0', '1.1.0']) {
    fs.writeFileSync(path.join(plugin, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'zensu', version }));
    fs.writeFileSync(path.join(plugin, 'hooks/start.sh'), 'echo ' + version + '\n');
    fs.writeFileSync(path.join(plugin, 'README.md'), 'Release ' + version + '\n');
    git('add', 'plugins');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', version);
    git('-c', 'tag.gpgSign=false', 'tag', 'v' + version);
  }
  fs.cpSync(plugin, root, { recursive: true });
  const hooks = handlers.map((_, i) => ({
    pluginId: id, source: 'plugin', sourcePath: path.join(root, 'hooks/hooks.json'),
    key: id + ':hooks/hooks.json:session_start:0:' + i, eventName: 'sessionStart',
    command: command.replace('${CLAUDE_PLUGIN_ROOT}', root), handlerType: 'command', matcher: null,
    isManaged: false, enabled: i !== 2, trustStatus: ['modified', 'untrusted', 'modified', 'trusted'][i],
    currentHash: 'sha256:' + String(i).repeat(64) + '/sha256:' + 'b'.repeat(64),
  }));
  hooks.push({ ...hooks[0], pluginId: 'zensu@other', key: 'zensu@other:hooks/hooks.json:session_start:0:0' });
  const writes = [];
  const output = [];
  const config = {
    plugins: { [id]: { enabled: true } },
    hooks: { state: { [hooks[0].key]: { trusted_content_hash: 'previous' } } },
  };
  const state = { version: 'v1', config, apply: true, hooks, writes, output, root, git };
  const request = async (method, params) => {
    if (method === 'hooks/list') return { data: [{ cwd: repo, hooks: structuredClone(hooks), errors: [] }] };
    if (method === 'config/read') return { layers: [{
      name: { type: 'user', file: path.join(home, 'config.toml') },
      config: structuredClone(state.config), version: state.version,
    }] };
    assert.equal(method, 'config/batchWrite');
    writes.push(params);
    state.beforeWrite?.();
    if (params.expectedVersion !== state.version) throw Error('Concurrent edit');
    if (state.apply) for (const edit of params.edits) {
      const match = hooks.find(h => edit.keyPath === 'hooks.state."' + h.key + '".trusted_hash');
      assert.ok(match);
      assert.equal(edit.value, match.currentHash);
      match.trustStatus = 'trusted';
    }
    return { status: 'ok' };
  };
  state.request = request;
  state.run = (options = {}) => review({
    repo, home, request, write: str => output.push(str),
    ...options,
  });
  return state;
}

test('show release files and actual patch without a write', async t => {
  const f = fixture(t);
  await f.run({ diff: true });
  const out = f.output.join('\n');
  assert.match(out, /1\.0\.0/);
  assert.match(out, /1\.1\.0/);
  assert.match(out, /hooks\/start.sh/);
  assert.match(out, /-echo 1\.0\.0/);
  assert.match(out, /\+echo 1\.1\.0/);
  assert.match(out, /README.md/);
  assert.doesNotMatch(out, /sha256:|zensu@other/);
  assert.equal(f.writes.length, 0);
});

test('a numbered patch shows the requested file only, then allows cancellation', async t => {
  const f = fixture(t);
  const input = ['3', ''];
  await f.run({ ask: () => input.shift() });
  const out = f.output.join('\n');
  assert.match(out, /Hook registrations unchanged/);
  assert.match(out, /\+echo 1\.1\.0/);
  assert.doesNotMatch(out, /\+Release 1\.1\.0/);
  assert.equal(f.writes.length, 0);
});

test('preview never asks, including when there is no previous release', async t => {
  const f = fixture(t);
  f.git('tag', '-d', 'v1.0.0');
  await f.run({ preview: true, diff: true, ask: () => assert.fail('preview prompted') });
  assert.match(f.output.join('\n'), /full release/);
  assert.match(f.output.join('\n'), /\+echo 1\.1\.0/);
  await assert.rejects(f.run({ from: '1.0.0' }), /older local release/);
  f.git('tag', '-d', 'v1.1.0');
  await assert.rejects(f.run(), /Missing local release/);
  assert.equal(f.writes.length, 0);
});

test('ignore managed hooks even when Codex reports a modified status', async t => {
  const f = fixture(t);
  f.hooks[0].isManaged = true;
  await f.run({ ask: () => 'trust' });
  assert.equal(f.writes[0].edits.length, 1);
  assert.equal(f.hooks[0].trustStatus, 'modified');
});

test('one confirmation writes only exact pending enabled Zensu hooks in one versioned batch', async t => {
  const f = fixture(t);
  let prompts = 0;
  await f.run({ ask: async () => ++prompts === 1 ? 'diff' : 'trust' });
  assert.equal(prompts, 2);
  assert.match(f.output.join('\n'), /\+echo 1\.1\.0/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].expectedVersion, 'v1');
  assert.equal(f.writes[0].reloadUserConfig, true);
  assert.deepEqual(f.writes[0].edits, f.hooks.slice(0, 2).map(h => ({
    keyPath: 'hooks.state."' + h.key + '".trusted_hash', mergeStrategy: 'upsert', value: h.currentHash,
  })));
  assert.equal(f.hooks[2].enabled, false);
  assert.equal(f.hooks[4].trustStatus, 'modified');
  await f.run({ ask: () => assert.fail('already trusted') });
  assert.equal(f.writes.length, 1);
});

test('default refusal, no unattended flag and no second prompt on cancellation', async t => {
  const f = fixture(t);
  for (const answer of ['', 'yes', 'n', undefined]) await f.run({ ask: async () => answer });
  assert.equal(f.writes.length, 0);
  assert.throws(() => parseArgs(['--yes']));
  assert.throws(() => parseArgs(['--from', '../old']));
});

test('an unrelated edit while the user reviews does not discard trust', async t => {
  const f = fixture(t);
  let questions = 0;
  await f.run({ ask() {
    questions++;
    f.config.projects = { elsewhere: { trust_level: 'untrusted' } };
    f.config.hooks.state[f.hooks[4].key] = { enabled: false };
    f.version = 'v2';
    return 'trust';
  } });
  assert.equal(questions, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].expectedVersion, 'v2');
  assert.deepEqual(f.writes[0].edits.map(e => e.value), f.hooks.slice(0, 2).map(h => h.currentHash));
  assert.equal(f.hooks[4].trustStatus, 'modified');
});

test('the prompt holds no server open and verification uses a fresh connection', async t => {
  const f = fixture(t);
  const calls = [];
  await f.run({
    disconnect() { calls.push('close'); },
    ask() { calls.push('prompt'); return 'trust'; },
    request(method, params) { calls.push(method); return f.request(method, params); },
  });
  assert.deepEqual(calls, [
    'config/read', 'hooks/list', 'close', 'prompt',
    'config/read', 'hooks/list', 'config/batchWrite', 'close',
    'config/read', 'hooks/list',
  ]);
});

test('a conflicting edit after the final check prevents the write without a retry', async t => {
  const f = fixture(t);
  f.beforeWrite = () => { f.version = 'v2'; };
  await assert.rejects(f.run({ ask: () => 'trust' }), /Concurrent edit/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.hooks[0].trustStatus, 'modified');
});

test('fail closed on changed files, metadata, hash, Zensu settings or selection during review', async t => {
  for (const change of [
    f => { f.hooks[0].currentHash = f.hooks[1].currentHash; },
    f => { f.config.hooks.state[f.hooks[0].key].trusted_content_hash = 'other'; f.version = 'v2'; },
    f => { f.config.plugins['zensu@zensu'].enabled = false; f.version = 'v2'; },
    f => { f.hooks[2].enabled = true; },
    f => { fs.appendFileSync(path.join(f.root, 'README.md'), 'changed'); },
    f => { f.hooks[1].command = 'different'; },
  ]) {
    const f = fixture(t);
    await assert.rejects(f.run({ ask: async () => { change(f); return 'trust'; } }));
    assert.equal(f.writes.length, 0);
  }
});

test('a host with no user settings cannot silently replace the config version', async t => {
  const f = fixture(t);
  f.config = undefined;
  await assert.rejects(f.run({ ask() { f.version = 'v2'; return 'trust'; } }));
  assert.equal(f.writes.length, 0);
});

test('reject ambiguous ownership, malformed keys, missing registrations and unverified files', async t => {
  for (const change of [
    f => { f.hooks[0].source = 'user'; },
    f => { f.hooks[0].pluginId = 'zensu@other'; },
    f => { f.hooks[0].sourcePath = '/other/hooks/hooks.json'; },
    f => { f.hooks[1].key = f.hooks[0].key; },
    f => { f.hooks[0].key += '".other'; },
    f => { f.hooks[0].currentHash = 'invalid'; },
    f => { f.hooks.splice(1, 1); },
    f => { fs.writeFileSync(path.join(f.root, 'extra.js'), 'unexpected'); },
    f => { fs.symlinkSync('README.md', path.join(f.root, 'link')); },
  ]) {
    const f = fixture(t);
    change(f);
    let prompted = false;
    await assert.rejects(f.run({ ask: async () => { prompted = true; return 'trust'; } }));
    assert.equal(prompted, false);
    assert.equal(f.writes.length, 0);
  }
});

test('report a failed read-back without repeating the write', async t => {
  const f = fixture(t);
  f.apply = false;
  await assert.rejects(f.run({ ask: async () => 'trust' }), /verif/i);
  assert.equal(f.writes.length, 1);
});

test('distinguish a lost verification connection from a rejected write', async t => {
  const f = fixture(t);
  await assert.rejects(f.run({
    ask: () => 'trust',
    request(method, params) {
      if (f.writes.length) throw Error('Private host details');
      return f.request(method, params);
    },
  }), /^Error: Codex accepted the update, but a fresh check failed\. Inspect \/hooks before retrying\.$/);
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(f.output.join('\n'), /Verified 2 new/);
});
