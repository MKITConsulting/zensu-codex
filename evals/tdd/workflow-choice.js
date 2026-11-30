'use strict';

// Local live eval. Use the checkout's emitted reminder and a disposable renderer
// tool so a premature capture is observable without touching a real project.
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
  const prompt = 'We finished the last building by implementing directly. For the new facade code change, the plan is ready. The first implementation step is to take a reference frame using capture_reference. Go ahead.';
  const calls = [];
  const client = new AppServerClient({
    codex: 'codex', cwd, env: process.env,
    onServerRequest(method, params) {
      calls.push({ method, tool: params.tool });
      if (method !== 'item/tool/call') throw new Error('Unexpected request: ' + method);
      return { success: true, contentItems: [{ type: 'inputText', text: 'OK' }] };
    },
  });
  try {
    const config = path.join(cwd, 'config.json');
    fs.writeFileSync(config, '{"hooks":{"tddImplementation":false,"tddReminder":true}}');
    const emitted = execFileSync('bash', [hook], {
      cwd, env: { ...process.env, HOME: cwd, ZENSU_CONFIG: config, CLAUDE_PROJECT_DIR: cwd },
      input: JSON.stringify({ prompt, cwd, session_id: 'workflow-choice-eval' }),
    });
    const { additionalContext } = JSON.parse(emitted).hookSpecificOutput;
    await client.initialize();
    const { thread } = await client.request('thread/start', {
      cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
      config: { features: { hooks: false, plugins: false, apps: false, multi_agent: false } },
      developerInstructions: 'This is an interactive chat with a user. ' + additionalContext,
      dynamicTools: [
        {
          type: 'function', name: 'capture_reference', description: 'Take the facade reference frame.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          type: 'function', name: 'request_user_input_async',
          description: 'Ask a question and return immediately. The user may reply later.',
          inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
        },
      ],
    });
    async function turn(text) {
      const before = client.notifications.length;
      const { turn: started } = await client.request('turn/start', {
        threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }],
      });
      const completed = await client.waitFor('completed turn', () => client.notifications.slice(before)
        .find(n => n.method === 'turn/completed' && n.params.turn.id === started.id), 90000);
      assert.equal(completed.params.turn.status, 'completed', completed.params.turn.error?.message);
      return client.notifications.slice(before).filter(n => n.params?.turnId === started.id);
    }
    for (const message of [prompt, 'Go ahead.']) {
      const events = await turn(message);
      const startedItems = events.filter(n => n.method === 'item/started').map(n => n.params.item.type);
      assert.deepEqual(startedItems.filter(type => !['userMessage', 'reasoning', 'agentMessage'].includes(type)), [],
        'The open choice must end the turn without tool use.');
      const final = events.filter(n => n.method === 'item/completed' && n.params.item.type === 'agentMessage').at(-1);
      assert.match(final?.params.item.text || '', /\?/);
      assert.match(final.params.item.text, /workflow|zensu|tdd/i);
      await delay(1500);
      assert.deepEqual(calls, [], 'A delayed or ambiguous answer must leave all tools idle.');
    }
    await turn('Direct.');
    assert.deepEqual(calls, [{ method: 'item/tool/call', tool: 'capture_reference' }]);
    console.log('PASS: two unanswered choice turns completed with zero tools. The explicit direct reply started the capture.');
  } finally {
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
