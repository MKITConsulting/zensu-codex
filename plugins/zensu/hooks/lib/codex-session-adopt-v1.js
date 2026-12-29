#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const core = require('./session-control-core-v1.js');
const { REANCHOR_HINT } = require('./codex-reanchor-directive-v1.js');

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;
const RUNTIME_VERSION_RE = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const PLUGIN_ROOT_VARIABLES = ['PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT', 'ZENSU_PLUGIN_ROOT', 'CODEX_PLUGIN_ROOT'];
const QUIET_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'Stop']);

const REFUSALS = Object.freeze({
  NO_RECORD: 'no-record',
  ALREADY_SERVED: 'already-served',
  RECORD_UNREADABLE: 'record-unreadable',
  PLUGIN_DATA: 'plugin-data-mismatch',
  PROJECT_ROOT: 'project-root-unavailable',
  FOREIGN_PROJECT: 'foreign-project',
  SAME_INSTALLATION: 'same-installation',
  NOT_SIBLING: 'not-a-sibling-installation',
  EXECUTING_UNIDENTIFIED: 'executing-installation-unidentified',
  BACKWARDS: 'backwards',
  WORKFLOW_STATE: 'workflow-state-unreadable',
  MISSING_STATE: 'workflow-state-missing',
  INTERRUPTED_RECOVERY: 'workflow-recovery-interrupted',
});

const REFUSAL_TEXT = Object.freeze({
  [REFUSALS.RECORD_UNREADABLE]: 'its Session Control record is unreadable',
  [REFUSALS.PLUGIN_DATA]: 'its record belongs to another Session Control store',
  [REFUSALS.PROJECT_ROOT]: 'its recorded project root is unavailable',
  [REFUSALS.FOREIGN_PROJECT]: 'the hook ran in another project than the recorded one',
  [REFUSALS.SAME_INSTALLATION]: 'the bound installation changed in place, which is never re-bound',
  [REFUSALS.NOT_SIBLING]: 'the installed plugin is not a sibling of the bound installation',
  [REFUSALS.EXECUTING_UNIDENTIFIED]: 'the bound or the installed plugin version cannot be identified',
  [REFUSALS.BACKWARDS]: 'the installed plugin is older than the bound one',
  [REFUSALS.WORKFLOW_STATE]: 'its workflow state is unreadable or unsafe',
  [REFUSALS.MISSING_STATE]: 'its workflow state file is missing',
  [REFUSALS.INTERRUPTED_RECOVERY]: 'its previous workflow recovery was interrupted',
});

function canonicalDirectory(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} is missing or unsafe`);
  }
  let canonical;
  try {
    canonical = fs.realpathSync.native(value);
  } catch {
    throw new Error(`${label} does not exist`);
  }
  const stat = fs.lstatSync(canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a real directory`);
  return canonical;
}

function refusal(reason, state = {}) {
  return { adoptable: false, adopted: false, reason, ...state };
}

function parseVersion(value) {
  const match = typeof value === 'string' ? RUNTIME_VERSION_RE.exec(value) : null;
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function executingPluginRoot(input) {
  const root = canonicalDirectory(input || path.resolve(__dirname, '..', '..'), 'executing plugin root');
  for (const variable of PLUGIN_ROOT_VARIABLES) {
    if (!process.env[variable]) continue;
    if (canonicalDirectory(process.env[variable], variable) !== root) {
      throw new Error(`${variable} does not match the executing plugin installation`);
    }
  }
  return root;
}

function manifestVersion(pluginRoot) {
  const file = path.join(pluginRoot, '.codex-plugin', 'plugin.json');
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RECORD_BYTES) throw new Error('plugin manifest is unsafe');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!manifest || manifest.name !== 'zensu') throw new Error('plugin manifest must identify zensu');
  return manifest.version;
}

function readRecord(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES) {
    throw new Error('record is unsafe');
  }
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('record is not an object');
  return record;
}

function servedContext(recordsDir, sessionId) {
  try {
    return core.readContext({ recordsDir, sessionId, expectedHost: 'codex' });
  } catch {
    return null;
  }
}

function boundRecord(options) {
  let pluginRoot;
  let controlRoot;
  try {
    pluginRoot = executingPluginRoot(options.executingPluginRoot);
    const home = canonicalDirectory(options.home, 'HOME');
    const controlPath = path.join(home, '.zensu', 'session-control', 'codex', 'v3');
    if (!fs.existsSync(controlPath)) return { refusal: REFUSALS.NO_RECORD };
    controlRoot = canonicalDirectory(controlPath, 'Session Control root');
  } catch {
    return { refusal: REFUSALS.EXECUTING_UNIDENTIFIED };
  }
  const recordsDir = path.join(controlRoot, 'records');
  const file = path.join(recordsDir, `${core.sessionKey(options.sessionId)}.json`);
  if (!fs.existsSync(file)) return { refusal: REFUSALS.NO_RECORD };
  const current = servedContext(recordsDir, options.sessionId);
  const served = current && current.plugin_root === pluginRoot ? current : null;
  let record;
  try {
    record = readRecord(file);
  } catch {
    return { refusal: REFUSALS.RECORD_UNREADABLE, served };
  }
  if (
    record.schema !== core.SCHEMA
    || record.schema_version !== core.SCHEMA_VERSION
    || record.host !== 'codex'
    || record.session_id_hash !== core.sessionIdHash(options.sessionId)
    || typeof record.plugin_root !== 'string'
    || typeof record.project_root !== 'string'
  ) {
    return { refusal: REFUSALS.RECORD_UNREADABLE, served };
  }
  if (record.plugin_data !== controlRoot) return { refusal: REFUSALS.PLUGIN_DATA, served };
  return { served, pluginRoot, controlRoot, recordsDir, record };
}

function installationVerdict(record, pluginRoot) {
  if (path.dirname(record.plugin_root) !== path.dirname(pluginRoot)) return refusal(REFUSALS.NOT_SIBLING);
  let executingVersion;
  try {
    executingVersion = manifestVersion(pluginRoot);
  } catch {
    return refusal(REFUSALS.EXECUTING_UNIDENTIFIED);
  }
  const recordedParts = parseVersion(record.plugin_version);
  const executingParts = parseVersion(executingVersion);
  if (recordedParts === null || executingParts === null) return refusal(REFUSALS.EXECUTING_UNIDENTIFIED);
  const versions = { recorded: record.plugin_version, executing: executingVersion };
  if (compareVersions(executingParts, recordedParts) < 0) return refusal(REFUSALS.BACKWARDS, versions);
  return { adoptable: true, adopted: false, ...versions };
}

function adoptableRecord(options) {
  const bound = boundRecord(options);
  if (bound.refusal) return refusal(bound.refusal);
  const { record, recordsDir, controlRoot, pluginRoot } = bound;
  let projectRoot;
  try {
    projectRoot = canonicalDirectory(record.project_root, 'recorded project root');
  } catch {
    return refusal(REFUSALS.PROJECT_ROOT);
  }
  if (projectRoot !== record.project_root) return refusal(REFUSALS.PROJECT_ROOT);
  let cwd;
  try {
    cwd = canonicalDirectory(options.cwd, 'hook cwd');
  } catch {
    return refusal(REFUSALS.FOREIGN_PROJECT);
  }
  if (cwd !== projectRoot) return refusal(REFUSALS.FOREIGN_PROJECT);
  if (!bound.served && record.plugin_root === pluginRoot) return refusal(REFUSALS.SAME_INSTALLATION);
  const installation = bound.served
    ? { adoptable: true, recorded: record.plugin_version, executing: record.plugin_version }
    : installationVerdict(record, pluginRoot);
  if (!installation.adoptable) return installation;
  const binding = { recordsDir, controlRoot, pluginRoot, projectRoot, expectedPluginRoot: record.plugin_root,
    recorded: installation.recorded, executing: installation.executing };
  const state = core.inspectWorkflowState({ projectRoot, sessionId: options.sessionId, inspectRecovery: true });
  if (state.state === 'missing' || state.recoveryMode) {
    const reason = state.state === 'missing' ? REFUSALS.MISSING_STATE : REFUSALS.INTERRUPTED_RECOVERY;
    return refusal(reason, { ...binding, file: state.file, mode: state.recoveryMode });
  }
  if (state.state !== 'present') return refusal(REFUSALS.WORKFLOW_STATE);
  if (bound.served) return refusal(REFUSALS.ALREADY_SERVED, { context: bound.served });
  return { adoptable: true, adopted: false, ...binding };
}

function recoveryHint(file) {
  return `Stage the original document from this chat's trusted backup at ${JSON.stringify(file + '.backup')}. Zensu restores it automatically on the next main-thread hook. If no usable backup exists, sending \`zensu recover-session --start-fresh\` as the entire message confirms that the previous workflow and any open review history are lost.`;
}

// A tool or Stop hook can adopt an update before the next main prompt. Keep
// only a signal in the private control store. Never read context from it.
function pendingContextFile(context, sessionId) {
  const digest = context.runtime_digest.slice('sha256:'.length);
  return path.join(context.plugin_data, `.${core.sessionKey(sessionId)}.${digest}.pending-context`);
}

function claimPendingContext(context, sessionId) {
  try {
    fs.unlinkSync(pendingContextFile(context, sessionId));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Updates and recovery supply the same validated context as SessionStart.
function renderMainContext(context, sessionId) {
  return [
    core.renderMainContext(context),
    `ZENSU_SESSION_KEY=${core.sessionKey(sessionId)}`,
    'Export this exact injected key in every model-issued root-dependent shell command.',
    'CODEX_THREAD_ID is never a Session Control selector; do not supply or discover it.',
  ].join(' ');
}

function adoptForHook(options, requestedMode) {
  const verdict = adoptableRecord(options);
  // An interrupted start-fresh still requires the user's exact directive.
  const recoveryMode = requestedMode || (verdict.mode === 'restore' ? 'restore' : null);
  const recovering = recoveryMode && (verdict.reason === REFUSALS.MISSING_STATE
    || (verdict.reason === REFUSALS.INTERRUPTED_RECOVERY && recoveryMode === verdict.mode));
  if (!verdict.adoptable && !recovering) return verdict;
  const state = { projectRoot: verdict.projectRoot, sessionId: options.sessionId };
  let recovery;
  core.registerContext({
    recordsDir: verdict.recordsDir,
    host: 'codex',
    sessionId: options.sessionId,
    projectRoot: verdict.projectRoot,
    pluginRoot: verdict.pluginRoot,
    pluginData: verdict.controlRoot,
    supersedeInstallation: true,
    expectedPluginRoot: verdict.expectedPluginRoot,
    prepareExisting(next, previous) {
      try {
        if (recovering) recovery = core.recoverWorkflowState({ ...state, mode: recoveryMode });
        else core.readWorkflowState(state);
      } catch (error) {
        if (recovering && recoveryMode === 'restore') {
          error.restoreHint = `Zensu could not restore this chat's workflow (${error.message}). Check the original at ${JSON.stringify(verdict.file + '.backup')}. Zensu retries automatically.`;
        }
        throw error;
      }
      // Still under the record lock. A concurrent hook that finds the
      // installation already current must not queue a second delivery.
      if (previous) core.atomicWriteJson(pendingContextFile(next, options.sessionId), true);
    },
  });
  const context = core.readContext({ recordsDir: verdict.recordsDir, sessionId: options.sessionId, expectedHost: 'codex' });
  if (context.plugin_root !== verdict.pluginRoot) throw new Error('the re-bound record does not name the executing installation');
  return { adoptable: true, adopted: true, recovery, context, recorded: verdict.recorded, executing: verdict.executing };
}

function refusalText(verdict) {
  return REFUSAL_TEXT[verdict.reason] || null;
}

function adoptionNotice(verdict) {
  if (verdict.reason === REFUSALS.INTERRUPTED_RECOVERY && verdict.mode === 'restore') {
    return 'The previous restore was interrupted. Zensu will retry automatically with the original staged backup.';
  }
  if (verdict.reason === REFUSALS.INTERRUPTED_RECOVERY) return `This chat’s previous workflow recovery was interrupted. Send \`zensu recover-session --${verdict.mode}\` again to finish it.`;
  if (verdict.recovery === 'restored') return 'Zensu restored the validated backup for this chat and bound it to the installed plugin. Its workflow and review state were preserved.';
  if (verdict.recovery === 'rebuilt') return 'Zensu bound this chat to the installed plugin and recorded BASELINE_REBUILT. The previous workflow history is lost. Any unfinished review must start again.';
  if (verdict.recovery === 'present') return 'Zensu found a valid workflow document already in place and preserved it.';
  if (verdict.reason === REFUSALS.MISSING_STATE) return `This chat’s workflow state file is missing. ${recoveryHint(verdict.file)}`;
  if (verdict.adopted) {
    return `Zensu Session Control re-bound this chat from Zensu ${verdict.recorded} to the installed Zensu ${verdict.executing} after a plugin update; the Zensu workflow continues in this chat.`;
  }
  const text = refusalText(verdict);
  if (!text) return null;
  return `Zensu Session Control cannot re-bind this chat to the installed Zensu plugin: ${text}. Start a new chat to continue the Zensu workflow.`;
}

function readPayload(events) {
  const raw = fs.readFileSync(0);
  if (raw.length === 0 || raw.length > MAX_PAYLOAD_BYTES) return null;
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!events.has(payload.hook_event_name)) return null;
  if (Object.prototype.hasOwnProperty.call(payload, 'agent_id') || Object.prototype.hasOwnProperty.call(payload, 'agent_type')) return null;
  for (const field of ['session_id', 'cwd']) {
    if (typeof payload[field] !== 'string' || payload[field].trim() === '' || payload[field].length > 16384 || /[\0\r\n]/.test(payload[field])) {
      return null;
    }
  }
  return payload;
}

function main(argv) {
  if (argv.length !== 1 || argv[0] !== '--quiet') return;
  const payload = readPayload(QUIET_EVENTS);
  if (!payload) return;
  try {
    const verdict = adoptForHook({ home: process.env.HOME, sessionId: payload.session_id, cwd: payload.cwd });
    if (verdict.reason === REFUSALS.FOREIGN_PROJECT) process.stdout.write(REANCHOR_HINT);
    if (verdict.reason === REFUSALS.MISSING_STATE) process.stdout.write(recoveryHint(verdict.file));
    if (verdict.reason === REFUSALS.INTERRUPTED_RECOVERY) process.stdout.write(adoptionNotice(verdict));
  } catch (error) {
    if (error.restoreHint) process.stdout.write(error.restoreHint);
    process.stderr.write(`zensu session-control re-bind failed: ${error.message}\n`);
  }
}

module.exports = {
  REFUSALS,
  canonicalDirectory,
  servedContext,
  boundRecord,
  installationVerdict,
  adoptableRecord,
  adoptForHook,
  claimPendingContext,
  adoptionNotice,
  refusalText,
  recoveryHint,
  renderMainContext,
  readPayload,
};

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`zensu session-control re-bind failed: ${error.message}\n`);
  }
}
