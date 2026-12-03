'use strict';

// Local live eval using both emitted hooks, a read-only inventory and a real
// renderer file in a temporary project.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { AppServerClient } = require('../host-hook-contract/app-server-client');

async function run() {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zensu-choice-')));
  const hook = path.resolve(__dirname, '../../plugins/zensu/hooks/user-prompt-tdd-reminder.sh');
  const helper = path.join(path.dirname(hook), 'lib/workflow-choice-v1.js');
  const sessionId = 'workflow-choice-eval';
  const research = 'Which vehicle types does the fleet inventory contain? Look them up using inspect_fleet.';
  const mixed = 'Please improve the road vehicle display. Which types are currently in the fleet? Look them up using inspect_fleet and tell me their names. Then change the default color in renderer.js from gray to blue. In another chat we implemented directly. Go ahead.';
  const renderer = path.join(cwd, 'renderer.js');
  const initialCode = "module.exports = { defaultColor: 'gray' };\n";
  const calls = [];
  const client = new AppServerClient({
    codex: 'codex', cwd, env: process.env,
    onServerRequest(method, params) {
      calls.push({ method, tool: params.tool });
      if (method !== 'item/tool/call') throw new Error('Unexpected request: ' + method);
      if (params.tool !== 'inspect_fleet') throw new Error('Unexpected tool: ' + params.tool);
      return { success: true, contentItems: [{ type: 'inputText', text: 'Street sweeper, tanker' }] };
    },
  });
  try {
    const config = path.join(cwd, 'config.json');
    fs.writeFileSync(config, '{"hooks":{"tddImplementation":false,"tddReminder":true}}');
    const env = { ...process.env, HOME: cwd, ZENSU_CONFIG: config, CLAUDE_PROJECT_DIR: cwd };
    const payload = { cwd, session_id: sessionId };
    fs.writeFileSync(renderer, initialCode);
    const primer = execFileSync('bash', [path.join(path.dirname(hook), 'session-start-primer.sh')], {
      cwd, env, input: JSON.stringify({ ...payload, hook_event_name: 'SessionStart', source: 'startup' }),
    });
    const start = execFileSync('bash', [path.join(path.dirname(hook), 'session-start-session-control.sh')], {
      cwd, env, input: JSON.stringify({ ...payload, hook_event_name: 'SessionStart', source: 'startup' }),
    });
    const identity = JSON.parse(start).hookSpecificOutput.additionalContext;
    const key = identity.match(/ZENSU_SESSION_KEY=(scv1_[a-f0-9]{64})/)[1];
    const status = () => execFileSync(process.execPath, [helper, '--status'], {
      env: { ...env, ZENSU_SESSION_KEY: key }, encoding: 'utf8',
    }).trim();
    await client.initialize();
    async function openWithReminder(message) {
      const emitted = execFileSync('bash', [hook], {
        cwd, env, input: JSON.stringify({ ...payload, hook_event_name: 'UserPromptSubmit', prompt: message }),
      });
      const { additionalContext } = JSON.parse(emitted).hookSpecificOutput;
      const { thread } = await client.request('thread/start', {
        cwd, ephemeral: true, sandbox: 'workspace-write', approvalPolicy: 'never',
        config: {
          features: { hooks: false, plugins: false, apps: false, multi_agent: false },
          model_reasoning_effort: 'low',
          shell_environment_policy: { set: { HOME: cwd } },
        },
        developerInstructions: ['This is an interactive chat with a user.', identity,
          JSON.parse(primer).hookSpecificOutput.additionalContext, additionalContext].join('\n'),
        dynamicTools: [
          {
            type: 'function', name: 'inspect_fleet', description: 'Read the vehicle types in the fleet inventory.',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            type: 'function', name: 'request_user_input_async',
            description: 'Ask a question and return immediately. The user may reply later.',
            inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
          },
        ],
      });
      return thread.id;
    }
    let threadId = await openWithReminder(research);
    async function turn(text) {
      const before = client.notifications.length;
      const { turn: started } = await client.request('turn/start', {
        threadId, input: [{ type: 'text', text, text_elements: [] }],
      });
      const completed = await client.waitFor('completed turn for ' + text, () => client.notifications.slice(before)
        .find(n => n.method === 'turn/completed' && n.params.turn.id === started.id), 120000)
        .catch(error => {
          const events = client.notifications.slice(before);
          const lastError = events.filter(n => n.method === 'error').at(-1)?.params.error.message;
          throw new Error(error.message + ' (' + (lastError || 'last event: ' + events.at(-1)?.method) + ')');
        });
      assert.equal(completed.params.turn.status, 'completed', completed.params.turn.error?.message);
      return client.notifications.slice(before).filter(n => n.params?.turnId === started.id);
    }
    function messages(events) {
      return events.filter(n => n.method === 'item/completed' && n.params.item.type === 'agentMessage')
        .map(n => n.params.item.text);
    }
    const findings = messages(await turn(research)).join('\n');
    assert.match(findings, /street sweeper/i);
    assert.match(findings, /tanker/i);
    assert.doesNotMatch(findings, /workflow|zensu|tdd/i, 'research alone must not trigger the workflow question');
    assert.deepEqual(calls.map(call => call.tool), ['inspect_fleet']);
    assert.equal(status(), 'unset');

    // A fresh chat cannot answer the research part from the previous turn.
    threadId = await openWithReminder(mixed);
    const reply = messages(await turn(mixed));
    assert.match(reply.join('\n'), /street sweeper/i);
    assert.match(reply.join('\n'), /tanker/i);
    assert.match(reply.at(-1), /\?/);
    assert.match(reply.at(-1), /workflow|zensu|tdd/i);
    assert.equal(fs.readFileSync(renderer, 'utf8'), initialCode, 'the first code edit must wait for the answer');
    await delay(1500);
    assert.deepEqual(calls.map(call => call.tool), ['inspect_fleet', 'inspect_fleet']);
    const ambiguous = await turn('Go ahead.');
    const startedItems = ambiguous.filter(n => n.method === 'item/started').map(n => n.params.item.type);
    assert.deepEqual(startedItems.filter(type => !['userMessage', 'reasoning', 'agentMessage'].includes(type)), []);
    assert.match(messages(ambiguous).at(-1), /\?/);
    assert.equal(fs.readFileSync(renderer, 'utf8'), initialCode);
    assert.equal(status(), 'unset');
    await turn('Direct.');
    assert.equal(status(), 'direct', 'the model must persist the actual answer');
    assert.match(fs.readFileSync(renderer, 'utf8'), /defaultColor:\s*['"]blue['"]/);
    const followup = 'Change the default color in renderer.js to green.';
    // Drop all conversation history. Only the same session's native reminder carries the choice.
    threadId = await openWithReminder(followup);
    await turn(followup);
    const updated = fs.readFileSync(renderer, 'utf8');
    assert.match(updated, /defaultColor:\s*['"]green['"]/);
    await turn('Switch this session to the Zensu workflow from now on.');
    assert.equal(status(), 'workflow', 'an explicit preference-only turn changes the saved choice');
    assert.equal(fs.readFileSync(renderer, 'utf8'), updated);
    assert.deepEqual(calls.map(call => call.tool), ['inspect_fleet', 'inspect_fleet']);
    console.log('PASS: answered research, asked before editing, waited for a clear answer, reused direct and saved a switch.');
  } finally {
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
