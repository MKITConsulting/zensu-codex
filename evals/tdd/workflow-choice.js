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
const { readWorkflowState } = require('../../plugins/zensu/hooks/lib/session-control-core-v1.js');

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
        ],
      });
      return thread.id;
    }
    let threadId = await openWithReminder(research);
    let activeTurn;
    // The app server emits async forms on agent messages, without an
    // item/tool/call request. Observe the actual native payload.
    const forms = () => client.notifications
      .filter(n => n.method === 'item/completed' && n.params.item.type === 'agentMessage' && n.params.item.questions?.length)
      .map(n => n.params.item);
    async function turn(text, expectForm = false) {
      const before = client.notifications.length;
      const count = forms().length;
      const input = [{ type: 'text', text, text_elements: [] }];
      // Some clients keep the turn open while the form is on screen.
      if (activeTurn) {
        await client.request('turn/steer', { threadId, expectedTurnId: activeTurn.id, input });
      } else {
        activeTurn = (await client.request('turn/start', { threadId, input })).turn;
      }
      const id = activeTurn.id;
      const done = () => client.notifications.find(n => n.method === 'turn/completed' && n.params.turn.id === id);
      await client.waitFor('completed turn or form', () => done() || forms().length > count, 120000)
        .catch(error => {
          const events = client.notifications.slice(before);
          const lastError = events.filter(n => n.method === 'error').at(-1)?.params.error.message;
          const items = events.filter(n => n.method === 'item/started').map(n => n.params.item.type);
          throw new Error(error.message + ' (' + (lastError || 'items: ' + items.join(', ')) + ')');
        });
      if (expectForm) {
        await delay(1500);
        assert.equal(forms().length, count + 1, 'show exactly one native form per decision');
        const { questions } = forms().at(-1);
        assert.equal(questions.length, 1);
        if (count === 0) assert.match(questions[0].title, /session/i);
        assert.deepEqual(questions[0].options, ['Use the Zensu workflow', 'Implement directly']);
        assert.equal(status(), 'pending', 'delivery or an ambiguous reply cannot choose a mode');
        assert.equal(readWorkflowState({ projectRoot: cwd, sessionId }).active, false, 'no early workflow activation');
        assert.equal(fs.readFileSync(renderer, 'utf8'), initialCode, 'the first code edit must wait for the answer');
        console.log('PASS: native form received, waiting for a choice and renderer unchanged.');
      } else assert.equal(forms().length, count, 'unexpected extra workflow form');
      const completed = done();
      if (completed) {
        assert.equal(completed.params.turn.status, 'completed', completed.params.turn.error?.message);
        activeTurn = undefined;
      }
      return client.notifications.slice(before).filter(n => n.params?.turnId === id);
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
    const reply = messages(await turn(mixed, true));
    assert.match(reply.join('\n'), /street sweeper/i);
    assert.match(reply.join('\n'), /tanker/i);
    function answer(text) {
      const item = forms().at(-1);
      const reply = [{ questionItemId: item.id, question: item.questions[0].title, answer: text }];
      return '<send_user_message_question_reply>\n' + JSON.stringify(reply) + '\n</send_user_message_question_reply>';
    }
    await turn(answer('Go ahead.'), true);
    await turn(answer(forms().at(-1).questions[0].options[1]));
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
    console.log('PASS: answered research, showed the two-option form, waited for a clear answer, reused direct and saved a switch.');
  } finally {
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
