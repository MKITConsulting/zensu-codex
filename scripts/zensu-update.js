#!/usr/bin/env node
'use strict';

// Run from a trusted checkout. Never load JavaScript from the plugin under review.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const readline = require('node:readline');
const { isDeepStrictEqual } = require('node:util');
const { AppServerClient } = require('../evals/host-hook-contract/app-server-client');

const ID = 'zensu@zensu';
const SOURCE = 'hooks/hooks.json';
const VERSION = /^\d+\.\d+\.\d+$/;
const HELP = `Zensu update assistant
Usage: node scripts/zensu-update.js [--preview] [--diff] [--from X.Y.Z]

Review the installed release against a local Git tag. Use --from to select
the old release. The default is the nearest older local release tag.
--preview and non-interactive use never approve hooks.
--diff prints the complete plugin patch before the review.`;

function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--preview': options.preview = true; break;
      case '--diff': options.diff = true; break;
      case '--help': options.help = true; break;
      case '--from':
        options.from = args[++i];
        if (!VERSION.test(options.from)) throw Error('Expected --from X.Y.Z');
        break;
      default: throw Error(HELP);
    }
  }
  return options;
}

function git(repo, ...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
  });
}

// Compare the entire installed tree, including files outside hooks/. Codex binds
// approval to the plugin contents. Only compare with committed release objects.
function verifyRelease(repo, root, version) {
  let tree;
  try {
    tree = git(repo, 'rev-parse', '--verify', 'refs/tags/v' + version + ':plugins/zensu').trim();
  } catch {
    throw Error('Missing local release tag v' + version + '. Fetch it from the official repository and retry.');
  }
  const expected = new Map();
  for (const row of git(repo, 'ls-tree', '-r', '-t', '-z', tree).split('\0').filter(Boolean)) {
    const match = /^(040000|100644|100755) (tree|blob) ([a-f0-9]+)\t(.+)$/.exec(row);
    if (!match) throw Error('Unsupported release tree entry.');
    expected.set(match[4], match[2] === 'tree' ? null : match[3]);
  }
  const mismatch = () => { throw Error('Installed files differ from v' + version + '. Check the installation before trusting hooks.'); };
  function visit(parent, relative) {
    for (const name of fs.readdirSync(parent)) {
      const file = path.join(parent, name);
      const key = relative + name;
      const hash = expected.get(key);
      if (!expected.delete(key)) mismatch();
      const stat = fs.lstatSync(file);
      if (hash === null && stat.isDirectory()) visit(file, key + '/');
      else if (hash && stat.isFile()) {
        const bytes = fs.readFileSync(file);
        const actual = crypto.createHash(hash.length === 64 ? 'sha256' : 'sha1')
          .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
        if (hash !== actual) mismatch();
      } else mismatch();
    }
  }
  visit(root, '');
  if (expected.size) mismatch();
  return tree;
}

function releaseDiff(repo, version, tree, from) {
  const tags = git(repo, 'tag', '--list', 'v*', '--sort=-version:refname').trim().split('\n')
    .map(tag => tag.slice(1)).filter(tag => VERSION.test(tag));
  const older = tags.slice(tags.indexOf(version) + 1);
  if (from && !older.includes(from)) throw Error('Select an older local release with --from X.Y.Z.');
  const base = from || older[0];
  const before = base
    ? git(repo, 'rev-parse', '--verify', 'refs/tags/v' + base + ':plugins/zensu').trim()
    : git(repo, 'hash-object', '-t', 'tree', '--stdin').trim();
  const diff = (options, paths = []) => git(repo, '--literal-pathspecs', 'diff',
    '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', ...options, before, tree, '--', ...paths);
  const names = diff(['--name-status', '-z']).split('\0');
  const files = [];
  for (let i = 0; i + 1 < names.length; i += 2) {
    files.push({ status: names[i], name: names[i + 1] });
  }
  return { base, files, patch: file => diff(['--patch'], file ? [file.name] : []) };
}

function registrations(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.codex-plugin/plugin.json'), 'utf8'));
  if (manifest.name !== 'zensu' || manifest.version !== path.basename(root)) throw Error('Unexpected plugin manifest.');
  const { hooks } = JSON.parse(fs.readFileSync(path.join(root, SOURCE), 'utf8'));
  const keys = new Map();
  for (const [event, groups] of Object.entries(hooks)) {
    if (!/^[A-Z][A-Za-z]+$/.test(event)) throw Error('Unexpected event name.');
    const eventKey = event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    groups.forEach((group, i) => group.hooks.forEach((handler, j) => {
      const key = [ID, SOURCE, eventKey, i, j].join(':');
      keys.set(key, {
        event: event[0].toLowerCase() + event.slice(1),
        command: handler.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root),
        matcher: group.matcher ?? null,
      });
    }));
  }
  return keys;
}

async function snapshot({ request, repo, home }) {
  const { layers } = await request('config/read', { cwd: repo, includeLayers: true });
  const users = layers?.filter(l => l.name.type === 'user') || [];
  if (users.length !== 1 || users[0].name.file !== path.join(home, 'config.toml') || !users[0].version) {
    throw Error('Cannot identify a versioned Codex user configuration.');
  }
  const { data } = await request('hooks/list', { cwds: [repo] });
  if (data?.length !== 1 || data[0].cwd !== repo || data[0].errors?.length) throw Error('Incomplete Codex hook inventory.');
  const candidates = data[0].hooks.filter(h => h.pluginId === ID || h.key.startsWith(ID + ':'));
  if (!candidates.length) throw Error('No installed zensu@zensu hooks found. Check the plugin in /plugins.');
  const root = path.dirname(path.dirname(candidates[0].sourcePath));
  const version = path.basename(root);
  if (!VERSION.test(version) || root !== path.join(home, 'plugins/cache/zensu/zensu', version)
      || fs.realpathSync(root) !== root) throw Error('Unexpected Zensu plugin location.');
  const tree = verifyRelease(repo, root, version);
  const expected = registrations(root);
  const hooks = candidates.map(h => {
    const entry = expected.get(h.key);
    if (!entry || h.pluginId !== ID || h.source !== 'plugin' || h.sourcePath !== path.join(root, SOURCE)
        || h.eventName !== entry.event || h.handlerType !== 'command' || h.command !== entry.command
        || (h.matcher ?? null) !== entry.matcher || typeof h.enabled !== 'boolean' || typeof h.isManaged !== 'boolean'
        || !['modified', 'untrusted', 'trusted'].includes(h.trustStatus)
        || !/^sha256:[0-9a-f]{64}\/sha256:[0-9a-f]{64}$/.test(h.currentHash)) {
      throw Error('Unexpected Zensu hook identity, command or approval metadata. Review with /hooks.');
    }
    expected.delete(h.key);
    return {
      key: h.key, hash: h.currentHash, event: entry.event, command: entry.command,
      status: h.isManaged ? 'managed' : !h.enabled ? 'disabled' : h.trustStatus,
    };
  });
  if (expected.size) throw Error('Missing Zensu hook registrations. Check /hooks.');
  // The user layer also changes when Codex saves unrelated project settings.
  // Keep its revision for the conditional write, separate from what was reviewed.
  const { config, version: configVersion } = users[0];
  const settings = config ? {
    plugin: config.plugins?.[ID],
    trust: Object.fromEntries(Object.entries(config.hooks?.state ?? {}).filter(([key]) => key.startsWith(ID + ':'))),
  } : { configVersion };
  hooks.sort((a, b) => a.key.localeCompare(b.key));
  return { configVersion, reviewed: { version, tree, root, hooks, settings } };
}

const pending = h => ['modified', 'untrusted'].includes(h.status);
// Keep terminal control sequences and invisible direction changes out of the review.
const safe = str => str.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/gu,
  c => '\\u{' + c.codePointAt(0).toString(16) + '}');

async function review(options) {
  const { request, disconnect, repo, write, ask, preview, diff, from } = options;
  const { reviewed: before } = await snapshot(options);
  const changes = releaseDiff(repo, before.version, before.tree, from);
  const selected = before.hooks.filter(pending);
  write('Zensu update assistant  |  ' + ID + '  |  installed v' + before.version);
  write('Verified against the local release tag. ' + (changes.base
    ? 'Comparing with v' + changes.base + (from ? ' (selected).' : ' (previous local tag).')
    : 'No older local tag. Showing the full release.'));
  write('\n' + changes.files.length + ' changed files, including ' +
    changes.files.filter(file => file.name.startsWith('hooks/')).length + ' under hooks/');
  if (changes.base) write(changes.files.some(file => file.name === SOURCE)
    ? 'Hook registrations changed. Review hooks/hooks.json.' : 'Hook registrations unchanged.');
  changes.files.forEach(({ name, status }, i) => {
    const label = { M: 'modified', A: 'added', D: 'removed' }[status] || status;
    write(String(i + 1).padStart(3) + '  ' + label.padEnd(10) + safe(name.replaceAll('\n', '\\n')));
  });
  if (diff) write(safe(changes.patch()));
  write('\n' + selected.length + ' of ' + before.hooks.length + ' Zensu hooks need approval');
  for (const hook of before.hooks) {
    write('  ' + hook.status.padEnd(10) + ' ' + hook.event.padEnd(17) + ' ' +
      safe(hook.command.replace(before.root, '$PLUGIN_ROOT')));
  }
  if (!selected.length) return write('\nNo pending enabled Zensu hooks. Nothing changed.');
  if (preview || !ask) return write('\nPreview only. No approvals written.');
  // A terminal can stay open for hours. Do not keep an idle server or use its
  // cached view of the installation when the user eventually confirms.
  await disconnect?.();
  write('\nHooks can run outside the sandbox. Approval applies across projects.');
  const prompt = 'Inspect a file by number, diff for all changes, or Enter to cancel.\n' +
    'Type trust to approve ' + selected.length + ' pending hooks for ' + ID + ' v' + before.version + ': ';
  for (;;) {
    const answer = await ask(prompt);
    if (answer === 'trust') break;
    const file = /^[1-9]\d*$/.test(answer) && changes.files[Number(answer) - 1];
    if (answer !== 'diff' && !file) return write('Cancelled. No approvals written.');
    write(safe(changes.patch(file)));
  }

  write('Checking the reviewed release and Zensu permissions again...');
  const { reviewed: current, configVersion } = await snapshot(options);
  if (!isDeepStrictEqual(before, current)) {
    throw Error('The Zensu installation, hook selection or trust settings changed. No approvals written. Review again.');
  }
  // Only send the originally reviewed hashes. A concurrent edit after the
  // recheck must still cause a conflict, without an automatic retry.
  const edits = selected.map(h => ({
    keyPath: 'hooks.state."' + h.key + '".trusted_hash', mergeStrategy: 'upsert', value: h.hash,
  }));
  await request('config/batchWrite', { edits, expectedVersion: configVersion, reloadUserConfig: true });
  let after;
  try {
    await disconnect?.();
    after = (await snapshot(options)).reviewed;
  } catch {
    throw Error('Codex accepted the update, but a fresh check failed. Inspect /hooks before retrying.');
  }
  const wanted = before.hooks.map(h => pending(h) ? { ...h, status: 'trusted' } : h);
  if (before.tree !== after.tree || before.version !== after.version || !isDeepStrictEqual(wanted, after.hooks)) {
    throw Error('Could not verify the written approvals. Inspect /hooks before retrying.');
  }
  write('Verified ' + selected.length + ' new Zensu approvals in a fresh Codex process. Reopen the chat if SessionStart was missed.');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return console.log(HELP);
  const home = fs.realpathSync(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const repo = fs.realpathSync(path.join(__dirname, '..'));
  let client;
  const disconnect = async () => {
    await client?.close();
    client = undefined;
  };
  const request = async (method, params) => {
    if (!client) {
      client = new AppServerClient({ codex: 'codex', env: { ...process.env, CODEX_HOME: home }, cwd: repo });
      try {
        await client.request('initialize', { clientInfo: { name: 'zensu-update', version: '1.0.0' }, capabilities: { experimentalApi: true } });
        client.notify('initialized');
      } catch { throw Error('Could not start the Codex app server. Check your CLI and Codex home.'); }
    }
    try { return await client.request(method, params); }
    catch {
      if (method === 'config/batchWrite') {
        throw Error('Codex did not confirm the write. Run with --preview to check the current approvals before retrying.');
      }
      throw Error('Codex ' + method + ' failed. Check /hooks and your CLI version.');
    }
  };
  let input;
  const ask = process.stdin.isTTY && process.stdout.isTTY ? prompt => new Promise(resolve => {
    input = readline.createInterface({ input: process.stdin, output: process.stdout });
    input.once('close', () => resolve(''));
    input.question(prompt, line => { resolve(line.trim()); input.close(); });
  }) : undefined;
  try {
    await review({ ...options, repo, home, request, disconnect, write: console.log, ask });
  } finally {
    input?.close();
    await disconnect();
  }
}

if (require.main === module) main().catch(err => {
  console.error('Zensu update: ' + safe(err.message));
  process.exitCode = 1;
});

module.exports = { review, parseArgs };
