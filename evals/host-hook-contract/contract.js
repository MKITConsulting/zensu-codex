'use strict';

const TUI_STRINGS = {
  approvalQuestion: 'Implement this plan?',
  approvalPrompt: 'Implement the plan.',
  freshContextPrompt: 'A previous agent produced the plan below to accomplish the user',
};

const CONTEXT = {
  sessionStart: 'PROBE_SESSION_CONTEXT_MARKER',
  userPromptSubmit: 'PROBE_PROMPT_CONTEXT_MARKER',
};

const MARKERS = {
  deny: 'PROBE_DENY_MARKER',
  stop: 'PROBE_BLOCK_MARKER',
  subagentStop: 'PROBE_SUBAGENT_BLOCK_MARKER',
  subagentShell: 'PROBE_SUB_SHELL',
  planTool: 'PROBE_PLAN_TOOL',
  trustedTool: 'PROBE_TRUSTED_TOOL',
  planStep: 'PROBE_PLAN_STEP',
  planIntro: 'Probe plan intro',
  stdin: 'PROBE_STDIN_LINE',
  patchLine: 'PROBE_PATCH_LINE',
  multiLines: ['PROBE_FIRST', 'PROBE_SECOND'],
  subagentFinal: 'PROBE_SUB_FINAL_MESSAGE',
  subagentPreHold: 'PROBE_SUB_PRE_HOLD_MESSAGE',
  updateTool: 'PROBE_UPDATE_TOOL',
  updateAddedHook: 'update-added',
  movePwd: 'PROBE_MOVE_PWD',
  hyphenSpawn: 'PROBE_HYPHEN_SPAWN_MESSAGE',
  namedSpawn: 'PROBE_NAMED_SPAWN_MESSAGE',
  reusedSpawn: 'PROBE_REUSED_SPAWN_MESSAGE',
  forkedSpawn: 'PROBE_FORKED_SPAWN_MESSAGE',
};

const SPAWN_NAMES = {
  hyphenated: 'probe-hyphenated',
  named: 'probe_named',
  forked: 'probe_forked',
};

const FILES = {
  denied: 'denied.txt',
  patched: 'patched.txt',
  stdin: 'stdin-received.txt',
  multi: ['first.txt', 'second.txt'],
  subShell: 'sub-shell.txt',
  subPatch: 'sub-patch.txt',
  parentWrite: 'parent-write.txt',
  subDenied: 'sub-denied.txt',
  subDeniedPatch: 'sub-denied-patch.txt',
  profilePatch: 'profile-patch.txt',
  profileShell: 'profile-shell.txt',
  grandWrite: 'grand-write.txt',
  semanticEdit: 'semantic-edit-ran.txt',
};

const PROMPTS = {
  trustedTurn: 'probe trusted turn',
  makePlan: 'probe make a plan',
  makePlanOnRequest: 'probe make a plan on request',
  semanticEditTurn: 'probe turn after a semantic hook script edit',
  messageRoot: 'probe message the root thread.',
  ruiDefault: 'probe default mode question',
  ruiPlan: 'probe plan mode question',
  ruiCodeDefault: 'probe code default mode question',
  ruiCodePlan: 'probe code plan mode question',
  updateBefore: 'probe turn before the plugin update',
  updateLoaded: 'probe turn on the loaded thread after the plugin update',
  updateRetrusted: 'probe turn on the loaded thread after the hooks are trusted again',
  updateResumed: 'probe turn on the resumed thread after the plugin update',
  moveBefore: 'probe turn before the worktree move',
  moveMoved: 'probe turn that moves the thread into the second worktree',
  moveLater: 'probe later turn in the second worktree',
  moveResumed: 'probe turn on the resumed thread after the worktree move',
};

const CALLS = {
  env: 'call_probe_env',
  stdinStart: 'call_probe_stdin_start',
  stdinWrite: 'call_probe_stdin_write',
  rui: 'call_probe_rui',
  ruiDefault: 'call_probe_rui_default',
  ruiPlan: 'call_probe_rui_plan',
  ruiCodeDefault: 'call_probe_rui_code_default',
  ruiCodePlan: 'call_probe_rui_code_plan',
  deny: 'call_probe_deny',
  escalate: 'call_probe_escalate',
  spawn: 'call_probe_spawn',
  subTool: 'call_probe_sub_tool',
  planTool: 'call_probe_plan_tool',
  parentWrite: 'call_probe_parent_write',
  subDeny: 'call_probe_sub_deny',
  profileTools: 'call_probe_profile_tools',
  profileSpawn: 'call_probe_profile_spawn',
  wait: 'call_probe_wait',
  waitFirst: 'call_probe_wait_first',
  waitSecond: 'call_probe_wait_second',
  rootMessage: 'call_probe_root_message',
  rootMessageRelative: 'call_probe_root_message_relative',
  rootFollowup: 'call_probe_root_followup',
  planToolOnRequest: 'call_probe_plan_tool_on_request',
  moveBefore: 'call_probe_move_before',
  moveMoved: 'call_probe_move_moved',
  moveLater: 'call_probe_move_later',
  moveResumed: 'call_probe_move_resumed',
  namesHyphen: 'call_probe_names_hyphen',
  namesSpawn: 'call_probe_names_spawn',
  namesWait: 'call_probe_names_wait',
  namesList: 'call_probe_names_list',
  namesReuse: 'call_probe_names_reuse',
  namesFork: 'call_probe_names_fork',
  namesForkWait: 'call_probe_names_fork_wait',
};

const ROLES = {
  'probe-role': 'PROBE_ROLE_MARKER',
  'home-role': 'PROBE_HOME_ROLE_MARKER',
  'project-role': 'PROBE_PROJECT_ROLE_MARKER',
  'config-role': 'PROBE_CONFIG_ROLE_MARKER',
};

const TWIN_ROLE = { name: 'twin-role', home: 'PROBE_TWIN_HOME_MARKER', project: 'PROBE_TWIN_PROJECT_MARKER' };

const TOOLS_ROLE = { name: 'tools-role', marker: 'PROBE_TOOLS_ROLE_MARKER' };

const PROJECT_ROLES = {
  fieldName: { name: 'field-a', at: 'project', file: 'stem-a.toml', marker: 'PROBE_FIELD_NAME_ROLE_MARKER' },
  withoutName: { name: null, at: 'project', file: 'unnamed-role.toml', marker: 'PROBE_WITHOUT_NAME_ROLE_MARKER' },
  subdirectory: { name: 'nested-role', at: 'project', file: 'sub/nested-role.toml', marker: 'PROBE_SUBDIRECTORY_ROLE_MARKER' },
  replacedDefault: { name: 'default', at: 'project', file: 'default.toml', marker: 'PROBE_REPLACED_DEFAULT_ROLE_MARKER' },
  configTable: { name: 'table-role', at: 'project', table: 'table-role.toml', marker: 'PROBE_CONFIG_TABLE_ROLE_MARKER' },
  projectControl: { name: 'child-role', at: 'project', file: 'child-role.toml', marker: 'PROBE_CHILD_ROLE_MARKER' },
  parentAgentsDirectory: { name: 'parent-role', at: 'parent', file: 'parent-role.toml', marker: 'PROBE_PARENT_AGENTS_ROLE_MARKER' },
  parentConfigTable: { name: 'parent-table-role', at: 'parent', table: 'parent-table-role.toml', marker: 'PROBE_PARENT_TABLE_ROLE_MARKER' },
};

const PROJECT_LAYOUT = { subproject: 'project', roleConfigDir: 'probe-roles' };

function roleSpawn(key, agentType, role) {
  const snake = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  const message = `PROBE_ROLE_SPAWN_${snake.toUpperCase()}`;
  return {
    agentType,
    role,
    taskName: `role_${snake}`,
    callId: `call_probe_role_${snake}`,
    waitId: `call_probe_role_${snake}_wait`,
    message,
    childMarker: `${message}:`,
    prompt: `${message}: reply and finish.`,
  };
}

const ROLE_SPAWNS = {
  fieldName: roleSpawn('fieldName', PROJECT_ROLES.fieldName.name, 'fieldName'),
  fileStem: roleSpawn('fileStem', 'stem-a', 'fieldName'),
  withoutName: roleSpawn('withoutName', 'unnamed-role', 'withoutName'),
  subdirectory: roleSpawn('subdirectory', PROJECT_ROLES.subdirectory.name, 'subdirectory'),
  configTable: roleSpawn('configTable', PROJECT_ROLES.configTable.name, 'configTable'),
  defaultOmitted: roleSpawn('defaultOmitted', null, 'replacedDefault'),
  defaultExplicit: roleSpawn('defaultExplicit', 'default', 'replacedDefault'),
  projectControl: roleSpawn('projectControl', PROJECT_ROLES.projectControl.name, 'projectControl'),
  parentAgentsDirectory: roleSpawn('parentAgentsDirectory', PROJECT_ROLES.parentAgentsDirectory.name, 'parentAgentsDirectory'),
  parentConfigTable: roleSpawn('parentConfigTable', PROJECT_ROLES.parentConfigTable.name, 'parentConfigTable'),
};

const PROJECT_ROLE_SPAWNS = ['fieldName', 'fileStem', 'withoutName', 'subdirectory', 'configTable', 'defaultOmitted', 'defaultExplicit'];
const PARENT_ROLE_SPAWNS = ['projectControl', 'parentAgentsDirectory', 'parentConfigTable'];

const MATCHERS = [
  { label: 'bash-plain', matcher: 'Bash' },
  { label: 'bash-anchored', matcher: '^Bash$' },
  { label: 'exec-command', matcher: '^exec_command$' },
  { label: 'apply-patch', matcher: '^apply_patch$' },
  { label: 'claude-edit', matcher: '^(Edit|Write|MultiEdit)$' },
  { label: 'spawn-plain', matcher: 'spawn_agent' },
];

const SCENARIO_NAMES = Object.freeze([
  'classic-baseline',
  'code-baseline',
  'gpt55-baseline',
  'classic-stdin',
  'code-stdin',
  'code-patch',
  'code-patch-multi',
  'gpt55-patch',
  'classic-rui',
  'code-rui',
  'deny-classic-bash-json',
  'deny-classic-bash-exit2',
  'deny-code-bash-json',
  'deny-code-bash-exit2',
  'deny-code-patch-json',
  'deny-code-patch-exit2',
  'deny-code-patch-edit-json',
  'deny-gpt55-bash-json',
  'deny-gpt55-patch-json',
  'deny-sub-classic-bash-json',
  'deny-sub-classic-bash-exit2',
  'deny-sub-code-bash-json',
  'deny-sub-code-bash-exit2',
  'deny-sub-code-patch-json',
  'deny-sub-code-patch-exit2',
  'deny-sub-code-spawn-json',
  'deny-classic-spawn-json',
  'deny-code-spawn-json',
  'spawn-classic',
  'spawn-code',
  'spawn-classic-subagent-stop-block',
  'spawn-code-subagent-stop-block',
  'spawn-classic-subagent-stop-hold',
  'spawn-code-subagent-stop-hold',
  'role-sandbox-classic',
  'role-sandbox-code',
  'sandbox-readonly-parent',
  'spawn-code-workspace',
  'role-sandbox-code-workspace',
  'subagent-message-root',
  'spawn-code-names',
  'role-tools-code',
  'role-delegate-code',
  'roles-code',
  'roles-classic',
  'roles-untrusted-project',
  'roles-no-trust-entry',
  'project-roles-code',
  'project-roles-untrusted',
  'project-roles-parent',
  'project-roles-parent-git',
  'project-roles-parent-git-untrusted',
  'permission-request',
  'compact-auto',
  'exec-untrusted',
  'exec-default-features',
  'exec-cwd-outside',
  'stop-decision-block',
  'stop-exit2',
  'stop-continue-false',
  'stop-system-message',
  'stop-code-decision-block',
  'stop-code-exit2',
  'stop-code-continue-false',
  'stop-code-system-message',
  'stop-gpt55-decision-block',
  'app-lists',
  'app-untrusted-turn',
  'app-rui',
  'app-trust',
  'app-interrupt-compact',
  'app-permission',
  'app-gates',
  'app-plugin-update',
  'app-worktree-move',
  'exec-trusted',
  'deny-classic-bash-json-trusted',
  'stop-decision-block-trusted',
]);

function isSubagentBody(body) {
  const meta = (body && body.client_metadata) || {};
  return Boolean(meta['x-codex-parent-thread-id'] || meta['x-openai-subagent']);
}

function execPrompt(scenarioName) {
  return `probe scenario ${scenarioName}`;
}

function roleSpawnMessage(role) {
  return `probe role ${role}: reply and finish.`;
}

module.exports = {
  TUI_STRINGS,
  CONTEXT,
  MARKERS,
  SPAWN_NAMES,
  FILES,
  PROMPTS,
  CALLS,
  ROLES,
  TWIN_ROLE,
  TOOLS_ROLE,
  PROJECT_ROLES,
  PROJECT_LAYOUT,
  ROLE_SPAWNS,
  PROJECT_ROLE_SPAWNS,
  PARENT_ROLE_SPAWNS,
  MATCHERS,
  SCENARIO_NAMES,
  isSubagentBody,
  execPrompt,
  roleSpawnMessage,
};
