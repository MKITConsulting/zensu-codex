'use strict';

// Local, content-addressed recovery contract shared with `zensu ai-work recover`.
// Only the active session's lock owner may mutate. Archives are never replayed
// by Stop and contain the exact receipt bytes, including unknown future fields.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const LIMIT = 98304;
const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isLegacy(state) { return !!state && (!state.scope || !state.scope.taskScope); }
function digest(raw) { return crypto.createHash('sha256').update(raw).digest('hex'); }
function stat(file, optional) {
  try { return fs.lstatSync(file); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}
function directory(dir, create) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const st = stat(dir, !create);
  if (!st) return false;
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Unsafe recovery archive directory');
  return true;
}
function archiveDirectory(file, create) {
  const parent = path.join(path.dirname(file), 'recovery');
  const dir = path.join(parent, path.basename(file, '.json'));
  return directory(parent, create) && directory(dir, create) ? dir : null;
}
function bytes(file, optional = false) {
  const st = stat(file, optional);
  if (!st) return null;
  if (!st.isFile() || st.isSymbolicLink() || st.size > LIMIT) throw new Error('Unsafe recovery archive receipt');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== st.dev || opened.ino !== st.ino) throw new Error('Recovery archive receipt changed');
    const raw = fs.readFileSync(fd);
    if (raw.length > LIMIT) throw new Error('Unsafe recovery archive receipt');
    return raw;
  } finally { fs.closeSync(fd); }
}
function publish(target, raw) {
  const tmp = path.join(path.dirname(target), '.receipt-' + crypto.randomUUID() + '.tmp');
  try {
    fs.writeFileSync(tmp, raw, { mode: 0o600, flag: 'wx' });
    // Windows FlushFileBuffers requires a writable handle.
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // No overwrite, and no partial final file after a process interruption.
    fs.linkSync(tmp, target);
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function archive(file, expected) {
  const raw = bytes(file);
  const hash = digest(raw);
  if (expected !== undefined && expected !== hash) throw new Error('The active receipt changed');
  const target = path.join(archiveDirectory(file, true), hash + '.json');
  const previous = bytes(target, true);
  if (!previous) publish(target, raw);
  else if (!previous.equals(raw)) throw new Error('Recovery archive collision; active receipt retained');
  return hash;
}

function describe(raw) {
  const info = { receipt: digest(raw), reason: 'invalid_receipt', pending: false };
  let state;
  try { state = JSON.parse(raw); } catch { return info; }
  if (state?.schema !== 1 || typeof state.id !== 'string' || !UUID.test(state.id)) return info;
  if (state.scope != null && (typeof state.scope !== 'object' || Array.isArray(state.scope))) return info;
  info.workId = state.id;
  info.pending = state.pending != null;
  info.reason = !state.scope ? 'legacy_product_scope' : !state.scope.taskScope ? 'legacy_feature_scope' : info.pending ? 'pending' : 'ready';
  return info;
}

function pausedCopy(raw) {
  let state;
  try { state = JSON.parse(raw); } catch { return raw; } // Invalid receipts cannot submit.
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.capturePaused === true) return raw;
  // Keep the original JSON of each member, including future high-precision
  // numbers. Split only on top-level separators outside quoted strings.
  const text = raw.toString('utf8').trim();
  const members = ['"capturePaused":true'];
  let depth = 0, start = 1;
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],]/g)) {
    const ch = token[0];
    if (depth === 1 && (ch === ',' || ch === '}')) {
      const member = text.slice(start, token.index).trim();
      if (member && !Object.hasOwn(JSON.parse('{' + member + '}'), 'capturePaused')) members.push(member);
      start = token.index + 1;
    }
    if (ch === '{' || ch === '[') depth++;
    if (ch === '}' || ch === ']') depth--;
  }
  const copy = Buffer.from('{' + members.join(',') + '}\n');
  if (copy.length > LIMIT) throw new Error('Paused receipt exceeds the size limit');
  return copy;
}

// The caller resolves the private session slot and holds its capture lock for
// mutations. This mirrors offline CLI recovery for slots outside the Git dir.
function recover(file, { archive: save, restore, confirm = false } = {}) {
  const changes = [save, restore].filter(value => value !== undefined);
  if (changes.length !== (confirm === true ? 1 : 0) || changes.some(value => typeof value !== 'string' || !DIGEST.test(value))) {
    throw new Error('Recovery requires one exact digest and explicit confirmation');
  }
  const dir = archiveDirectory(file, false);
  const archives = [];
  let selected;
  for (const name of dir ? fs.readdirSync(dir).sort() : []) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const raw = bytes(path.join(dir, name));
    const info = describe(raw);
    if (info.receipt + '.json' !== name) throw new Error('Recovery archive checksum mismatch');
    if (restore === info.receipt) selected = raw;
    archives.push(info);
  }
  const raw = bytes(file, true);
  let active = raw && describe(raw);
  let status = active?.reason ?? 'not_started';
  if (save) {
    if (active?.receipt !== save) throw new Error('The active receipt changed or is missing');
    archive(file, save);
    fs.unlinkSync(file);
    if (!archives.some(info => info.receipt === save)) archives.push(active);
    active = null;
    status = 'archived';
  } else if (restore) {
    if (active || !selected) throw new Error('Active receipt exists or archive is missing');
    const copy = pausedCopy(selected);
    publish(file, copy);
    active = describe(copy);
    status = 'restored';
  }
  return { status, active, archives, localOnly: true };
}

module.exports = { isLegacy, archive, recover };
