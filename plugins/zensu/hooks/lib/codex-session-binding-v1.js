'use strict';

const path = require('node:path');
const core = require('./session-control-core-v1.js');

function sessionBinding(sessionId) {
  const home = process.env.HOME;
  if (typeof home !== 'string' || home === '') throw new Error('HOME is unset');
  const recordsDir = path.join(home, '.zensu', 'session-control', 'codex', 'v3', 'records');
  const context = core.readContext({ recordsDir, sessionId, expectedHost: 'codex' });
  if (context.plugin_root !== path.resolve(__dirname, '../..')) throw new Error('plugin root does not match the bound runtime');
  return { projectRoot: context.project_root, key: core.sessionKey(sessionId) };
}

module.exports = { sessionBinding };
