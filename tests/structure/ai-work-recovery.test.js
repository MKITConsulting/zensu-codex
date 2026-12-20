'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { recover, archive } = require('../../plugins/zensu/hooks/lib/ai-work-recovery-v1.js');

const key = 'scv1_' + 'a'.repeat(64);
const workId = '42a9be6a-a419-40a5-b24d-64c962f23159';
const raw = Buffer.from(`{
  "schema":1,"id":"${workId}","scope":{"taskScope":"feature"},
  "pending":{"event":9007199254740993,"capturePaused":false,"details":[",}",{"label":"private"}]},
  "capturePau\\u0073ed":false,"futureNumber":1.1234567890123456789
}\n`);
const digest = crypto.createHash('sha256').update(raw).digest('hex');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-work-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, key + '.json');
  const saved = path.join(dir, 'recovery', key, digest + '.json');
  return { dir, file, saved };
}

test('offline recovery preserves exact bytes and restores only a paused working copy', t => {
  const { dir, file, saved } = fixture(t);
  assert.deepEqual(recover(file), { status: 'not_started', active: null, archives: [], localOnly: true });
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(file, raw);
  const info = { receipt: digest, reason: 'pending', workId, pending: true };
  assert.deepEqual(recover(file), { status: 'pending', active: info, archives: [], localOnly: true });
  for (const flags of [{ archive: digest }, { confirm: true }, { archive: digest, restore: digest, confirm: true },
    { restore: '../outside', confirm: true }, { archive: 'b'.repeat(64), confirm: true }]) {
    assert.throws(() => recover(file, flags));
    assert.deepEqual(fs.readFileSync(file), raw);
  }
  assert.equal(archive(file), digest);
  assert.deepEqual(recover(file, { archive: digest, confirm: true }),
    { status: 'archived', active: null, archives: [info], localOnly: true });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(saved), raw);
  const restore = { restore: digest, confirm: true };
  assert.throws(() => recover(file, { restore: digest }));
  assert.equal(recover(file, restore).status, 'restored');
  const restored = fs.readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(restored), { ...JSON.parse(raw), capturePaused: true });
  assert.ok(restored.includes('9007199254740993'));
  assert.ok(restored.includes('1.1234567890123456789'));
  assert.equal(restored.includes('capturePau\\u0073ed'), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.throws(() => recover(file, restore));
  assert.equal(fs.readFileSync(file, 'utf8'), restored);
  assert.deepEqual(fs.readFileSync(saved), raw);
});

test('unverified archives and symlinks never populate the active slot', t => {
  const { dir, file, saved } = fixture(t);
  fs.writeFileSync(file, raw);
  recover(file, { archive: digest, confirm: true });
  const restore = () => recover(file, { restore: digest, confirm: true });
  fs.writeFileSync(saved, 'changed');
  assert.throws(restore);
  assert.throws(() => recover(file));
  fs.unlinkSync(saved);
  const elsewhere = path.join(dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, saved, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(restore);
  fs.unlinkSync(saved);
  fs.rmdirSync(path.dirname(saved));
  fs.symlinkSync(elsewhere, path.dirname(saved), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => recover(file));
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('permission failures propagate without dropping active or archived receipts', t => {
  const { file, saved } = fixture(t);
  fs.writeFileSync(file, raw);
  const link = fs.linkSync;
  const deny = () => { throw Object.assign(new Error('private path'), { code: 'EPERM' }); };
  try {
    fs.linkSync = deny;
    assert.throws(() => recover(file, { archive: digest, confirm: true }), { code: 'EPERM' });
    assert.deepEqual(fs.readFileSync(file), raw);
    fs.linkSync = link;
    recover(file, { archive: digest, confirm: true });
    fs.linkSync = deny;
    assert.throws(() => recover(file, { restore: digest, confirm: true }), { code: 'EPERM' });
  } finally { fs.linkSync = link; }
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(saved), raw);
});
