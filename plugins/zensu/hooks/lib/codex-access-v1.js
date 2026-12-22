'use strict';

// Only the personal CLI login and API endpoint identify a decision. A project
// config, product binding or previous goal cannot authorize network access.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const within = (root, file) => { const rel = path.relative(root, file); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); };

function trustedBinary(env, cwd, platform = process.platform) {
  let boundary = cwd;
  for (let parent = cwd; ; parent = path.dirname(parent)) {
    if (fs.existsSync(path.join(parent, '.git'))) { boundary = parent; break; }
    if (parent === path.dirname(parent)) break;
  }
  const names = platform === 'win32' ? ['zensu.exe'] : ['zensu'];
  for (const entry of String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : path.delimiter)) {
    // Do not skip a repository-controlled PATH entry and silently run a different
    // executable from the one the user expects the shell to resolve.
    if (!entry || !path.isAbsolute(entry)) return '';
    let directory;
    try { directory = fs.realpathSync(entry); } catch { continue; }
    if (within(boundary, directory)) return '';
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        const real = fs.realpathSync(candidate);
        if (within(boundary, real)) return '';
        if (!fs.statSync(real).isFile()) continue;
        fs.accessSync(real, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return real;
      } catch { /* Continue to the next absolute installed PATH directory. */ }
    }
  }
  return '';
}

const unavailable = { status: 'access_unavailable', reason: 'Check the installed Zensu CLI, personal OAuth login, API host and private access file. Automatic access is off.' };
const invalid = () => { throw new Error('Invalid Zensu access state'); };
const privateMode = (st, mask) => process.platform === 'win32' ||
  (st.uid === process.getuid() && !(st.mode & mask));

function location(create) {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home || !path.isAbsolute(home)) invalid();
  let dir = fs.realpathSync(home);
  for (const part of ['.zensu', 'codex-access-v1']) {
    dir = path.join(dir, part);
    if (create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return null;
    if (!st.isDirectory() || !privateMode(st, part === '.zensu' ? 0o022 : 0o077)) invalid();
  }
  return path.join(dir, 'decision.json');
}

function decision(file) {
  const st = file && fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.nlink !== 1 || st.size > 256 || !privateMode(st, 0o077)) invalid();
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (d.schema !== 1 || !['allow', 'deny'].includes(d.choice) ||
      typeof d.revision !== 'string' || !/^[a-f0-9]{32}$/.test(d.revision) ||
      (!(d.choice === 'deny' && d.key === null) &&
       (typeof d.key !== 'string' || !/^[a-f0-9]{64}$/.test(d.key)))) invalid();
  return d;
}

function save(file, choice, key) {
  const revision = crypto.randomBytes(16).toString('hex');
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({ schema: 1, choice, key, revision }) + '\n', { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

// auth status is local. Accept only the known personal-login format, never
// forward its output, and refuse a host override that differs from that login.
function inspect(cwd, env = process.env) {
  try {
    const binary = trustedBinary(env, fs.realpathSync(cwd));
    if (!binary || env.ZENSU_SESSION_TOKEN) return unavailable;
    const result = cp.spawnSync(binary, ['auth', 'status'], {
      cwd, env: { ...env, ZENSU_NO_UPDATE_CHECK: '1' }, encoding: 'utf8',
      input: '', timeout: 2500, maxBuffer: 8192, windowsHide: true,
    });
    if (result.error || result.status !== 0) return unavailable;
    const line = result.stdout.split(/\r?\n/, 1)[0];
    const match = /^Logged in to (https?:\/\/\S+) as ([^\s()]+)(?: \([^\r\n]+\))?$/.exec(line);
    if (!match || /[\p{C}]/u.test(line)) return unavailable;
    const host = new URL(match[1]);
    if (host.username || host.password || host.search || host.hash ||
        !/^\/[a-zA-Z0-9._/-]*$/.test(host.pathname) ||
        (host.href !== match[1] && host.origin !== match[1]) ||
        (env.ZENSU_API_URL && env.ZENSU_API_URL !== match[1])) return unavailable;
    const identity = crypto.createHash('sha256').update('codex-access-v1\0' + line).digest('hex');
    const saved = decision(location(false));
    // A reply from a different chat expires on every decision, including revoke.
    const key = crypto.createHash('sha256').update(identity + ':' + (saved?.revision ?? 'initial')).digest('hex');
    const status = saved?.key === null ? 'access_denied' : saved?.key !== identity ? 'access_required' :
      saved.choice === 'allow' ? 'access_granted' : 'access_denied';
    return { status, apiUrl: match[1], key, binary, identity };
  } catch { return unavailable; }
}

function run(args, cwd = process.cwd()) {
  try {
    if (args.length === 1 && args[0] === 'status') {
      const { apiUrl, key, status } = inspect(cwd);
      return status === 'access_unavailable' ? unavailable : { status, apiUrl, key };
    }
    const revoke = args.length === 1 && args[0] === 'revoke';
    if (!revoke && (args.length !== 3 || !['allow', 'deny'].includes(args[0]) || args[1] !== '--confirm')) return unavailable;
    const file = location(true);
    const lock = file + '.lock';
    const fd = fs.openSync(lock, 'wx', 0o600);
    try {
      if (revoke) {
        // Even a first unanswered prompt must become stale, including offline.
        save(file, 'deny', decision(file)?.key ?? null);
        return { status: 'access_revoked' };
      }
      const current = inspect(cwd);
      if (current.status === 'access_unavailable' || args[2] !== current.key) return unavailable;
      save(file, args[0], current.identity);
      return { status: args[0] === 'allow' ? 'access_granted' : 'access_denied', apiUrl: current.apiUrl };
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  } catch { return unavailable; }
}

function guidance(access) {
  if (access.status === 'access_granted') {
    return 'The user has saved Zensu access for this CLI login at ' + access.apiUrl +
      ' across repositories. Use the typed CLI for context, product and feature reads, confirmed binding and separately authorized work reports without asking for access again. Respect Codex approval policy and any refusal.';
  }
  if (access.status === 'access_required') {
    return 'Automatic Zensu access is off. Before the first relevant Zensu request, ask once via request_user_input_async in the user’s language. Offer “Allow and remember” or “Keep off”. Name ' + access.apiUrl +
      ', this personal CLI login and all repositories. Explain that automatic context sends task text or a feature key, product and feature reads use this login, and confirmed goals send their title, commit ID and review details. Only after an explicit selection run node "$PLUGIN_ROOT/hooks/lib/codex-access-v1.js" allow --confirm ' + access.key +
      ' or deny with the same --confirm value. Silence and dismissal grant nothing. Skip access on failure and continue independent work.';
  }
  return access.status === 'access_denied' ? 'Zensu access is off by choice. Do not ask again unless the user requests it.' : unavailable.reason;
}

if (require.main === module) {
  const result = run(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status === 'access_unavailable') process.exitCode = 1;
}
module.exports = { inspect, run, guidance, trustedBinary };
