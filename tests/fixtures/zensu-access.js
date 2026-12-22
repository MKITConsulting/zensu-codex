'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Seed a previously confirmed personal login in the isolated test home.
module.exports = (home, host = 'https://api.example.test') => {
  const login = 'Logged in to ' + host + ' as fixture@example.test (Fixture)';
  const dir = path.join(home, '.zensu', 'codex-access-v1');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = crypto.createHash('sha256').update('codex-access-v1\0' + login).digest('hex');
  fs.writeFileSync(path.join(dir, 'decision.json'), JSON.stringify({ schema: 1, choice: 'allow', key, revision: '1'.repeat(32) }), { mode: 0o600 });
  return login;
};
