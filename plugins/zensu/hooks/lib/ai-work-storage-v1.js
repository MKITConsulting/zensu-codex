'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { failure } = require('./ai-work-outcome-v1.js');
const { pause, paused } = require('./ai-work-preflight-v1.js');

const denied = error => ['EACCES', 'EPERM', 'EROFS'].includes(error.code);
const invalid = () => failure('receipt_invalid', 'Unsafe capture directory');
const busy = () => failure('capture_busy', 'Capture already running; retry after it finishes.');
const conflict = () => failure('capture_storage_conflict', 'Conflicting capture state');

// Missing is the only safe reason to try another slot. In particular, existsSync
// would treat unreadable entries and dangling links as missing.
function stat(file) {
  try { return fs.lstatSync(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function directory(dir, create = false) {
  let st = stat(dir);
  if (!st && create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    st = fs.lstatSync(dir);
  }
  if (st && !st.isDirectory()) throw invalid();
  return !!st;
}

function localDirectory(where, create) {
  const dir = path.dirname(where.local);
  const base = path.dirname(dir);
  const parent = path.dirname(base);
  if (!directory(parent, create) || !directory(base, create)) return;
  // A checkout must never supply a receipt, a pause, or a primer message.
  if (where.git(['ls-files', '-z', '--', '.zensu/ai-work-v1'], where.top)) throw invalid();
  const ignore = path.join(base, '.gitignore');
  if (create && !stat(ignore)) {
    try { fs.writeFileSync(ignore, '*\n', { flag: 'wx', mode: 0o600 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const st = stat(ignore);
  if (!st && !create && !stat(dir)) return;
  if (!st?.isFile() || st.size !== 2 || fs.readFileSync(ignore, 'utf8') !== '*\n') throw invalid();
  directory(dir, create);
}
function occupied(file) {
  const recovery = path.join(path.dirname(file), 'recovery');
  return !!stat(file) || !!stat(file + '.paused') ||
    (directory(recovery) && directory(path.join(recovery, path.basename(file, '.json'))));
}
function locate(root, session, git) {
  const parts = git(['rev-parse', '--absolute-git-dir', '--show-toplevel'], root).split(/\r?\n/);
  if (parts.length !== 2 || !parts.every(path.isAbsolute)) throw failure('git_failed', 'Invalid worktree identity');
  const [gitDir, top] = parts.map(p => fs.realpathSync(p));
  const key = crypto.createHash('sha256').update(gitDir).digest('hex');
  const primary = path.join(gitDir, 'zensu-ai-work-v1', session + '.json');
  const local = path.join(top, '.zensu', 'ai-work-v1', key, session + '.json');
  const where = { root, top, git, primary, local, guard: local + '.git' };
  directory(path.dirname(primary));
  localDirectory(where, false);
  const hasGit = occupied(primary);
  const hasLocal = occupied(local);
  if (hasGit && hasLocal) throw conflict();
  return { ...where, file: hasLocal ? local : primary, hasGit };
}
function disabled(where, file = where.file) {
  const guarded = paused(where.guard);
  return paused(file) || guarded;
}
function acquire(where, file) {
  if (file === where.local) localDirectory(where, true);
  else directory(path.dirname(file), true);
  try { return fs.openSync(file + '.lock', 'wx', 0o600); }
  catch (e) { if (e.code === 'EEXIST') throw busy(); throw e; }
}
function guardGit(where, action) {
  // The host may have greater privileges than the helper. Suppress Stop
  // without moving, modifying or trying to replay the existing Git receipt.
  localDirectory(where, true);
  const result = pause(where.guard);
  if (action === 'pause') return result;
  throw failure('capture_storage_denied', 'The existing Git receipt is read-only');
}

// Only an empty slot can change stores, and only before entering the callback.
// Check the other lock and state again after exclusive creation so two callers
// with different sandbox permissions cannot both declare a new unit.
function locked(where, action, fn) {
  let file = where.file;
  let fd, guardOnly = false;
  try { fd = acquire(where, file); }
  catch (e) {
    if (!denied(e) || file !== where.primary || !['begin', 'pause'].includes(action)) throw e;
    if (stat(file + '.lock')) throw busy();
    guardOnly = where.hasGit;
    file = where.local;
    fd = acquire(where, file);
  }
  try {
    const other = file === where.local ? where.primary : where.local;
    if (stat(other + '.lock')) throw busy();
    if (guardOnly) return guardGit(where, action);
    if (occupied(other)) throw conflict();
    try { return fn(file); }
    catch (e) {
      // Creating a lock can succeed even when replacing a receipt is denied.
      if (denied(e) && file === where.primary && (action === 'pause' || (action === 'begin' && where.hasGit))) {
        return guardGit(where, action);
      }
      throw e;
    }
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(file + '.lock');
  }
}

module.exports = { denied, stat, locate, disabled, locked };
