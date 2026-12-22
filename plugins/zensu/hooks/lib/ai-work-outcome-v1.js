'use strict';

const SAAS_API = 'https://api.zensu.dev';
const UPDATE_COMMAND_SINCE = '0.19.0';
const ARTIFACT_URL_SINCE = '0.20.0';
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION = /^[a-z][a-z0-9]{0,7}_[0-9a-f]{64}$/;
const CAPABILITY = /^[A-Za-z][A-Za-z0-9 -]{0,79}$/;
const VERSION = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NO_ANSWER = /^(?:Get|Head|Post|Put|Patch|Delete|Options) "|^reading response body:|^invalid [a-z ]+ (?:response|list)\b|\b(?:connection refused|connection reset by peer|broken pipe|i\/o timeout|no such host|network is unreachable|context deadline exceeded|TLS handshake timeout|unexpected EOF|server misbehaving)\b/;
const QUIET = new Set(['not_started', 'no_new_commit', 'uncommitted_work', 'already_submitted', 'capture_disabled']);
const SERVER_CODES = Object.freeze({
  unauthorized: 'login_required',
  forbidden: 'login_required',
  ai_work_capture_session_required: 'login_required',
  invalid_body: 'server_outdated',
  ai_work_contract_unsupported: 'server_outdated',
  ai_work_reporter_outdated: 'reporter_outdated',
  ai_work_scope_required: 'scope_required',
  ai_work_feature_unavailable: 'feature_unavailable',
  ai_work_unit_scope_missing: 'unit_scope_missing',
  ai_work_unit_unassigned: 'unit_scope_missing',
  ai_work_scope_conflict: 'binding_mismatch',
  ai_work_declaration_conflict: 'capture_conflict',
  ai_work_version_conflict: 'capture_conflict',
  conflict: 'capture_conflict',
  too_many_requests: 'server_unavailable',
  internal_error: 'server_unavailable',
  service_unavailable: 'server_unavailable',
});
const CLI_FAILURE = 'CLI capture operation failed; capture is incomplete.';
const TOKEN_REFUSALS = new Set(['cli_refused', 'login_required', 'account_mismatch']);
const ENDING = Object.freeze({
  declare: 'No work was captured; coding can continue.',
  checkpoint: 'This commit was not submitted; the goal and its earlier reports are unchanged. No acceptance was recorded.',
  pending: 'An earlier submission of this capture is still pending and the server may already hold it; retry the same task after the fix to send or confirm it. No acceptance was recorded.',
});

class CaptureFailure extends Error {
  constructor(code, message, facts = {}) {
    super(message);
    this.name = 'CaptureFailure';
    this.code = code;
    this.facts = facts;
  }
}
function failure(code, message, facts = {}) {
  return new CaptureFailure(code, message, facts);
}
function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 64 ? VERSION.exec(value) : null;
  return match ? { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] } : null;
}
function compareIdentifiers(a, b) {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) return Math.sign(Number(a) - Number(b));
  if (numericA !== numericB) return numericA ? -1 : 1;
  return a < b ? -1 : (a > b ? 1 : 0);
}
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    if (left.core[index] !== right.core[index]) return left.core[index] < right.core[index] ? -1 : 1;
  }
  if (left.pre.length === 0 || right.pre.length === 0) return Math.sign(right.pre.length - left.pre.length);
  for (let index = 0; index < Math.min(left.pre.length, right.pre.length); index += 1) {
    const order = compareIdentifiers(left.pre[index], right.pre[index]);
    if (order !== 0) return order;
  }
  return Math.sign(left.pre.length - right.pre.length);
}
function atLeast(version, floor) {
  const order = compareVersions(version, floor);
  return order === null ? null : order >= 0;
}
function blocksArtifactUrl(cliVersion) {
  return atLeast(cliVersion, ARTIFACT_URL_SINCE) === false;
}
function errorLine(stderr) {
  if (typeof stderr !== 'string') return null;
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last || last[0] !== '{' || last.length > 65536) return null;
  let value;
  try { value = JSON.parse(last); } catch { return null; }
  const detail = value && typeof value === 'object' && !Array.isArray(value) ? value.error : null;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  return {
    status: Number.isInteger(detail.status) && detail.status >= 100 && detail.status <= 599 ? detail.status : null,
    code: typeof detail.code === 'string' && CODE.test(detail.code) ? detail.code : null,
    noAnswer: typeof detail.message === 'string' && NO_ANSWER.test(detail.message.slice(0, 500).trim()),
  };
}
function classify(command, line, call = {}) {
  if (!line) return { code: 'cli_failed', facts: {} };
  if (line.status === null) return { code: line.noAnswer ? 'server_unreachable' : 'cli_refused', facts: {} };
  const facts = line.code ? { status: line.status, serverCode: line.code } : { status: line.status };
  if (line.code && Object.hasOwn(SERVER_CODES, line.code)) return { code: SERVER_CODES[line.code], facts };
  if (line.status === 401 || line.status === 403) return { code: 'login_required', facts };
  if (line.status === 409) return { code: 'capture_conflict', facts };
  if (line.status === 429 || line.status >= 500) return { code: 'server_unavailable', facts };
  if (command === 'context' && line.status === 400) return { code: 'server_outdated', facts };
  if (command === 'context' && line.status === 404) return { code: call.feature === true ? 'feature_unavailable' : 'server_outdated', facts };
  return { code: 'server_refused', facts };
}
function cliFailure(command, result, call = {}) {
  if (!result || result.error) return result?.error?.code === 'ENOENT' ? failure('cli_unavailable', CLI_FAILURE, { found: false }) : failure('cli_failed', CLI_FAILURE);
  const { code, facts } = classify(command, errorLine(result.stderr), call);
  return failure(code, CLI_FAILURE, facts);
}
function apiHost(apiUrl) {
  if (typeof apiUrl !== 'string') return 'unknown';
  try { return new URL(apiUrl).origin === SAAS_API ? 'saas' : 'self-hosted'; } catch { return 'unknown'; }
}
function installer(s) {
  return `Homebrew users run ${s.install.homebrewUpgrade}; other users run ${s.install.script}, or on Windows ${s.install.powershell} (guide: ${s.installGuide})`;
}
function installPath(f, s) {
  const host = apiHost(f.apiUrl);
  if (host === 'self-hosted') return 'Install it from your Zensu distribution or ask your Zensu administrator.';
  const steps = `Install it with ${s.install.homebrew}, ${s.install.script}, or on Windows ${s.install.powershell} (guide: ${s.installGuide}).`;
  return host === 'saas' ? steps : `${steps} For a self-hosted Zensu, install it from your Zensu distribution or ask your Zensu administrator instead.`;
}
function updatePath(f, s) {
  const host = apiHost(f.apiUrl);
  if (host === 'self-hosted') return 'Update the CLI from your Zensu distribution or ask your Zensu administrator.';
  const known = atLeast(f.cliVersion, UPDATE_COMMAND_SINCE);
  const steps = known === true
    ? `Run zensu update; if it cannot update this installation, use the original installer: ${installer(s)}.`
    : known === false
      ? `This CLI has no zensu update command; use the original installer: ${installer(s)}.`
      : `Run zensu update (zensu-cli ${UPDATE_COMMAND_SINCE} and later); otherwise use the original installer: ${installer(s)}.`;
  return host === 'saas' ? steps : `${steps} For a self-hosted Zensu, update from your Zensu distribution or ask your Zensu administrator instead.`;
}
function cliLabel(f) {
  const version = parseVersion(f.cliVersion);
  return version ? `zensu-cli ${version.core.join('.')}${version.pre.length ? ' (prerelease)' : ''}` : 'the installed zensu CLI';
}
function missingText(f) {
  const items = Array.isArray(f.missing) ? f.missing.filter(item => typeof item === 'string' && CAPABILITY.test(item)) : [];
  return items.length ? ` (missing: ${items.join(', ')})` : '';
}
function statusText(f) {
  if (!Number.isInteger(f.status)) return '';
  return typeof f.serverCode === 'string' && CODE.test(f.serverCode) ? ` (HTTP ${f.status}, code ${f.serverCode})` : ` (HTTP ${f.status})`;
}
function featuresList(f) {
  return `zensu features list --product ${typeof f.productId === 'string' && UUID.test(f.productId) ? f.productId : '<product-id>'}`;
}
function recoverCommand(f, helper = f.local) {
  const command = helper ? 'node "$PLUGIN_ROOT/hooks/lib/ai-work-capture-v1.js" recover --workspace .' : 'zensu ai-work recover';
  return `${command} --session ${typeof f.session === 'string' && SESSION.test(f.session) ? f.session : '<capture-key>'}`;
}
function literal(f) {
  return typeof f.reason === 'string' && f.reason.length <= 400 && !/[\x00-\x1f\x7f]/.test(f.reason) ? f.reason.replace(/[\s.]*$/, '.') : 'The capture request was invalid.';
}
function ending(f) {
  if (f.phase !== 'checkpoint') return ENDING.declare;
  return f.pending === true ? ENDING.pending : ENDING.checkpoint;
}
function pathHint(f) {
  return f.existing === true ? ' This capture began with a compatible CLI, so first check which zensu the coding host finds on its PATH (type -a zensu, or Get-Command zensu -All on Windows) before you reinstall or update it.' : '';
}
function answerPath() {
  return 'Run zensu --version in a terminal, check which zensu the PATH selects (type -a zensu, or Get-Command zensu -All on Windows) and update it through the channel that installed it instead of installing a second copy.';
}
const BODY = Object.freeze({
  cli_unavailable: (f, s) => f.found === true
    ? `the installed zensu CLI did not answer zensu --version; it failed or timed out. This plugin needs zensu-cli ${s.minimum} or later. ${answerPath()} ${ending(f)}`
    : f.found === false
      ? `the zensu CLI was not found. This plugin needs zensu-cli ${s.minimum} or later.${pathHint(f)} ${installPath(f, s)} ${ending(f)}`
      : `the zensu CLI did not answer zensu --version in time, or it is not installed. This plugin needs zensu-cli ${s.minimum} or later.${pathHint(f)} If zensu is installed, retry the same task. ${installPath(f, s)} ${ending(f)}`,
  cli_incompatible: (f, s) => `${cliLabel(f)} ${atLeast(f.cliVersion, s.minimum) === true ? 'did not report the capabilities this plugin needs' : 'is too old for this plugin'}${missingText(f)}. This plugin needs zensu-cli ${s.minimum} or later.${pathHint(f)} ${updatePath(f, s)} ${ending(f)}`,
  cli_refused: (f, s) => `the zensu CLI refused the request before it reached the server: it is logged out, outdated or misconfigured. Run zensu auth status and, if needed, zensu auth login with your personal account. This plugin needs zensu-cli ${s.minimum} or later. ${updatePath(f, s)} Then retry the same task. No acceptance was recorded.`,
  cli_failed: () => 'the zensu CLI failed without a readable answer; it may have timed out, crashed or lost the connection. Check zensu --version, zensu auth status and the connection, then retry the same task. No acceptance was recorded.',
  login_required: f => `the Zensu server refused the login${statusText(f)}. Run zensu auth login with your personal account, one that can access this product, then retry the same task. No acceptance was recorded.`,
  server_outdated: f => `the Zensu server does not support this capture protocol yet${statusText(f)}. Update the Zensu server or ask your Zensu administrator. ${ending(f)}`,
  server_unavailable: f => `the Zensu server is unavailable or rate-limited${statusText(f)}. Retry the same task later. No acceptance was recorded.`,
  server_unreachable: () => 'the zensu CLI got no usable answer from the Zensu server: the connection failed, timed out or broke off, the host name did not resolve, or the answer could not be read. Check the network, a VPN or proxy and the API host, then retry the same task. No acceptance was recorded.',
  server_refused: f => `the Zensu server refused the request${statusText(f)}. Check the product binding, this goal's feature, your access and the CLI version, then retry the same task. No acceptance was recorded.`,
  reporter_outdated: (f, s) => `the Zensu server needs a newer version of this plugin to accept work reports. Update the plugin (${s.pluginUpdate}), then start a new session. ${ending(f)}`,
  scope_required: f => `the Zensu server requires a confirmed feature or an explicit maintenance reason for this goal. Run ${featuresList(f)}, confirm this goal's feature with the user, then begin again with --feature <uuid> or --maintenance-reason. ${ending(f)}`,
  feature_unavailable: f => `the confirmed feature is not available in this product; it may be deleted, deprecated or outside your access. Run ${featuresList(f)} and confirm another feature with the user. ${ending(f)}`,
  skipped_missing_feature: f => `this goal has no confirmed feature or maintenance reason, so capture is paused. Run ${featuresList(f)}, confirm this goal's feature with the user, then begin again with --feature <uuid> or --maintenance-reason. Development can continue without capture.`,
  goal_paused: f => `capture is paused because the last goal change in this session did not complete: the goal had no confirmed feature or maintenance reason, or its declaration failed. Run ${featuresList(f)}, confirm the goal's feature with the user, then begin it again with --feature <uuid> or --maintenance-reason. Development can continue without capture.`,
  unit_scope_missing: () => 'this capture has no confirmed product and feature goal scope; an older plugin version started it, or the server holds it unassigned. Begin a new explicitly scoped goal with a new task key. No acceptance was recorded.',
  capture_conflict: () => 'the Zensu server holds a newer version of this capture; another submission or declaration came first. Retry the same task; if this repeats, begin a new task key. No acceptance was recorded.',
  binding_mismatch: () => 'the repository product binding or this goal\'s scope no longer matches the capture. Confirm the product with the user, rebind it with zensu ai-work bind --product <id> --confirm if it changed, and begin the goal again with a new task key. No acceptance was recorded.',
  account_mismatch: () => 'the CLI is logged in to a different Zensu account or organization than the one that started this capture. Log back in to that account with zensu auth login, or begin a new task key. No acceptance was recorded.',
  host_mismatch: () => 'the CLI now uses a different Zensu server than the one that started this capture. Restore the original host, or begin a new task key. No acceptance was recorded.',
  work_order_session: () => 'this session runs with a work-order session token, and AI work capture accepts only a personal CLI OAuth login, so capture stays off in this session. Coding can continue. No acceptance was recorded.',
  response_invalid: () => 'the Zensu server\'s answer did not confirm this capture: its identity, scope, metadata, review details or review link differ. Update the CLI and the Zensu server, then retry the same task. No acceptance was recorded.',
  receipt_invalid: f => `the local capture receipt, pause marker or recovery archive is unsafe or invalid, so nothing was sent. Inspect it with ${recoverCommand(f)}; never delete or edit receipts to unblock capture. No acceptance was recorded.`,
  capture_busy: f => `another capture call for this session is still running. Retry after it finishes; a crash can leave a lock that ${recoverCommand(f, true)} reports for inspection. No acceptance was recorded.`,
  capture_storage_denied: () => 'the sandbox or filesystem denied access to private capture state. Check read and write access to the worktree and any existing Git capture directory. A previous goal may still be active. Retry the same operation before continuing capture. Keep all receipts and locks intact. No acceptance was recorded.',
  capture_storage_conflict: () => 'this session has conflicting capture state in Git and the worktree. Reporting has stopped. Inspect both locations before retrying. Keep all receipts, pauses and locks intact. No acceptance was recorded.',
  submission_pending: f => `an earlier submission of this capture is still pending. Retry the same task to send it, or archive it with ${recoverCommand(f)} before you start another task. No acceptance was recorded.`,
  git_failed: () => 'Git could not read this worktree\'s commit or status. Check that the workspace is a Git worktree with at least one commit, then retry the same task. No acceptance was recorded.',
  invalid_request: f => `${literal(f)} No acceptance was recorded.`,
  access_required: () => 'Confirm Zensu access for this login before using automatic capture. No report was sent.',
  access_denied: () => 'Automatic Zensu access is off. Pending reports are preserved.',
  access_unavailable: () => 'Check the personal CLI login, API endpoint and private Zensu access settings. Automatic access is off.',
  capture_failed: () => 'No acceptance was recorded. Check confirmed product binding, personal OAuth login, capture state, permissions and connectivity; retry the same task.',
});
const HEAD = Object.freeze({ skipped_missing_feature: 'paused', goal_paused: 'paused' });
function render(code, facts, settings) {
  const known = Object.hasOwn(BODY, code) ? code : 'capture_failed';
  return `Zensu AI work capture ${HEAD[known] ?? 'incomplete'} [${known}]: ${BODY[known](facts ?? {}, settings)}`;
}
function describe(error, settings, facts = {}) {
  if (!(error instanceof CaptureFailure) || !Object.hasOwn(BODY, error.code)) return { code: 'capture_failed', message: render('capture_failed', {}, settings) };
  const all = { ...facts, ...error.facts };
  const code = all.tokenSession === true && TOKEN_REFUSALS.has(error.code) ? 'work_order_session' : error.code;
  return { code, message: render(code, all, settings) };
}
function cliRefusal(result, settings, facts = {}) {
  const all = { ...facts, cliVersion: result.cliVersion, missing: result.missingCapabilities };
  const guidance = result.status === 'cli_unavailable' && all.found === true
    ? { guidance: answerPath() }
    : apiHost(all.apiUrl) === 'self-hosted' ? { guidance: result.status === 'cli_unavailable' ? installPath(all, settings) : updatePath(all, settings) } : {};
  return { ...result, ...guidance, minimumVersion: settings.minimum, message: render(result.status, all, settings) };
}
function notice(result, settings, facts = {}) {
  if (!result || typeof result !== 'object' || QUIET.has(result.status)) return null;
  if (['cli_unavailable', 'cli_incompatible', 'skipped_missing_feature'].includes(result.status)) return typeof result.message === 'string' ? result.message : render(result.status, { ...facts, cliVersion: result.cliVersion, missing: result.missingCapabilities, productId: result.productId }, settings);
  if (result.status === 'submitted_for_review' && typeof result.reviewUrl === 'string') return `Zensu AI work capture: the new commit was submitted for review at ${result.reviewUrl}. Submission does not accept a result.`;
  return null;
}

const CODES = Object.freeze(Object.keys(BODY));

module.exports = { CaptureFailure, failure, cliFailure, errorLine, classify, render, describe, cliRefusal, notice, atLeast, compareVersions, blocksArtifactUrl, apiHost, CODES, ENDING, NO_ANSWER, SERVER_CODES, ARTIFACT_URL_SINCE, UPDATE_COMMAND_SINCE, SAAS_API };
