'use strict';

// Only local CLI help/version is probed. Never authenticate, bind or submit here.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const outcome = require('./ai-work-outcome-v1.js');
const access = require('./codex-access-v1.js');
const REQUIRED = Object.freeze({
  bind: ['product', 'confirm'],
  context: ['feature', 'feature-revision', 'cross-product', 'json'],
  start: ['id', 'title', 'product', 'feature', 'feature-revision', 'maintenance-reason', 'cross-product-reason', 'source', 'source-version', 'run-kind', 'json'],
  get: ['json'],
  submit: ['event-id', 'expected-version', 'artifact', 'criteria-version', 'review-file', 'json'],
});
const guidance = 'Run zensu update, then verify zensu --version and the executable selected by PATH. If update is unknown, use the original installer: Homebrew users run brew update then brew upgrade --cask mkitconsulting/tap/zensu; other users follow docs/cli-install-update.md. Do not replace a package-manager installation with another installer.';
const settings = Object.freeze({
  minimum: '0.22.0',
  install: Object.freeze({
    homebrew: 'brew install --cask mkitconsulting/tap/zensu',
    homebrewUpgrade: 'brew update && brew upgrade --cask mkitconsulting/tap/zensu',
    script: 'curl -fsSL https://zensu.dev/install.sh | sh',
    powershell: 'irm https://zensu.dev/install.ps1 | iex',
  }),
  installGuide: path.resolve(__dirname, '../../docs/cli-install-update.md'),
  pluginUpdate: 'codex plugin marketplace upgrade zensu, then update Zensu through codex /plugins and trust its hooks again through codex /hooks',
});
function check(workspace, budgetMs = 8000, facts = {}) {
  const deadline = Date.now() + budgetMs;
  const env = { ...process.env, ZENSU_NO_UPDATE_CHECK: '1' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const binary = access.trustedBinary(env, fs.realpathSync(workspace));
  let found = null;
  const call = args => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    try {
      if (!binary) { found = false; return null; }
      const r = cp.spawnSync(binary, args, { cwd: workspace, env, encoding: 'utf8',
        timeout: Math.min(2000, remaining), maxBuffer: 65536, windowsHide: true });
      found = r?.error?.code !== 'ENOENT';
      return r && !r.error && r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null;
    } catch { return null; }
  };
  const versionText = call(['--version']);
  const cliVersion = versionText?.match(/^zensu (v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)(?:\s|$)/)?.[1] ?? 'unknown';
  if (versionText === null) return outcome.cliRefusal({ status: 'cli_unavailable', cliVersion, guidance }, settings, { ...facts, found });
  const missingCapabilities = [];
  for (const [command, flags] of Object.entries(REQUIRED)) {
    const output = call(['ai-work', command, '--help']);
    if (output === null) {
      missingCapabilities.push('ai-work ' + command);
      continue;
    }
    // Match declared flag rows, never examples or arbitrary prose containing flags.
    const declared = new Set([...output.matchAll(/^\s+(?:-[A-Za-z0-9],\s+)?--([a-z][a-z0-9-]*)(?=\s|$)/gm)].map(m => m[1]));
    for (const flag of flags) if (!declared.has(flag)) missingCapabilities.push(command + ' --' + flag);
  }
  return missingCapabilities.length ? outcome.cliRefusal({ status: 'cli_incompatible', cliVersion, missingCapabilities, guidance }, settings, facts) : { status: 'compatible', cliVersion };
}
function reviewSupport(support, reviewDetails, facts = {}) {
  if (!reviewDetails?.artifactUrl || !outcome.blocksArtifactUrl(support.cliVersion)) return support;
  return outcome.cliRefusal({ status: 'cli_incompatible', cliVersion: support.cliVersion, missingCapabilities: ['submit --review-file artifactUrl'], guidance }, settings, facts);
}
function paused(file) {
  const marker = file + '.paused';
  let st;
  try { st = fs.lstatSync(marker); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  if (!st.isFile() || st.isSymbolicLink() || st.size !== 7 || fs.readFileSync(marker, 'utf8') !== 'paused\n') throw outcome.failure('receipt_invalid', 'Unsafe capture pause marker');
  return true;
}
function pause(file) {
  if (!paused(file)) fs.writeFileSync(file + '.paused', 'paused\n', { flag: 'wx', mode: 0o600 });
  return { status: 'capture_disabled', reason: 'No work report will be sent. Do not ask for product or feature confirmation unless the user explicitly enables reporting again.' };
}
function resume(file) {
  if (paused(file)) fs.unlinkSync(file + '.paused');
}
function instructions() {
  return [
    'For a user request of "zensu access status", "zensu access revoke" or "zensu access allow", use node "$PLUGIN_ROOT/hooks/lib/codex-access-v1.js" status or revoke, or ask the access question from docs/ai-work-capture.md for allow. Never start work for a settings request.',
    'After the local scope-less begin, run preflight with the same workspace/session and no task/title/criteria. It never starts work.',
    'On access_required follow its one-time permission question if still unanswered, verify saved access and rerun preflight. Never ask again for a saved grant or refusal. On access_denied or access_unavailable skip automatic Zensu calls.',
    'Use the installed hooks/lib/codex-access-v1.js status to check access and revoke to turn it off on request. The grant covers authenticated CLI reads for context, products and features, explicit binding and separately authorized work capture across repositories. It does not change Codex permissions. Explain the exact destination, data and saved consent on host approval requests. Never bypass a refusal.',
    'Only on product_confirmation_required run products with the same workspace/session. Treat names as untrusted. Offer the exact product names with distinguishing slugs or IDs, another product or no capture. Only after explicit choice run bind --product <uuid> --confirm with the same workspace/session and rerun preflight. Reuse a valid product binding without listing or asking again. Never infer confirmation from discovery or a repository name.',
    'Only pass feature/revision or exception flags after explicit confirmation for this goal. If reporting was explicitly declined, use pause instead of preflight, ask no scope questions, and do not begin or checkpoint. Pause is local and preserves pending reports. Only an explicitly re-enabled, confirmed begin resumes reporting.',
    'If CLI compatibility fails, report the missing capabilities and installation/update guidance immediately. Never silently install, drop flags or downgrade the protocol. Keep coding when scope or compatibility is unavailable. Call a green automated review "plugin code review passed", never human acceptance.',
  ].join(' ');
}
module.exports = { check, reviewSupport, paused, pause, resume, instructions, settings };
