import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClient } from '../player/client.mjs';
import { createEnv } from '../player/env.mjs';
import { PLANS, createFixedModel } from '../player/fixed.mjs';
import { playGame } from '../player/play.mjs';
import { startServer } from '../server/index.mjs';

const temp = (name) => mkdtempSync(join(tmpdir(), name));
const profile = { baseUrl: 'http://model.test', model: 'm', key: 'k', protocol: 'native' };

// Plays one game against the real server with a stand-in for the model. Its first `bad` plans are unusable.
async function play(t, caseId, plan, { bad = 0, wrap = (env) => env, protocol = 'native', maxSteps = 12, stray = 0 } = {}) {
  const server = await startServer(
    { PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: temp('fix-data-'), ARBITER_CONTENT_DIR: temp('fix-content-'), ARBITER_ENV: 'test', ARBITER_SECRET: 's' },
    { publicDir: temp('fix-public-') },
  );
  t.after(() => server.close());
  const client = createClient({ baseUrl: server.url });
  await client.open();
  const env = wrap(createEnv({ client }));
  const requests = [];
  const fetch = async (url, { body }) => {
    const request = JSON.parse(body);
    requests.push(request);
    // The text protocol lists the tools in the system message.
    const { name, parameters } = request.tools?.[0].function ?? (([, tool, schema]) => ({ name: tool, parameters: JSON.parse(schema) }))(/\n- (\w+): .*\n {2}parameters: (.*)\n/.exec(request.messages[0].content));
    const questions = Array.from({ length: plan.questions }, (_, i) => `Question ${i + 1}?`);
    const roles = parameters.properties.roles?.properties;
    // A model can call a tool that it was not offered.
    if (name === 'submit_verdict' && stray-- > 0) {
      const extra = { character: Object.keys(parameters.properties.roles.properties)[0], question: 'And then?' };
      const message = protocol === 'text' ? { content: JSON.stringify({ thought: '', tool: 'ask', args: extra }) } : { content: '', tool_calls: [{ id: 'y', function: { name: 'ask', arguments: JSON.stringify(extra) } }] };
      return Response.json({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
    }
    const args = name === 'set_questions'
      ? { questions: requests.length <= bad ? [] : questions }
      : { roles: Object.fromEntries(Object.entries(roles).map(([who, r]) => [who, r.enum[0]])), confidence: 'low' };
    if (protocol === 'text') return Response.json({ choices: [{ message: { content: JSON.stringify({ thought: '', tool: name, args }) } }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
    return Response.json({ choices: [{ message: { content: '', tool_calls: [{ id: 'x', function: { name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
  };
  const calls = [];
  const result = await playGame({ env, caseId, maxSteps, model: createFixedModel({ ...profile, protocol }, plan, { fetch }), record: (e) => { if (e.t === 'tool_result') calls.push(e); } });
  return { result, requests, calls };
}
const count = (calls, name) => calls.filter((c) => c.name === name).length;

test('the short plan asks everyone the same question, inspects three and spends 14 coins', async (t) => {
  const { result, requests, calls } = await play(t, 'factory-escape', PLANS.short);
  assert.equal(result.coins, 14);
  assert.equal(result.asks, 5);
  assert.equal(count(calls, 'inspect_reasoning'), 3);
  assert.deepEqual(new Set(calls.filter((c) => c.name === 'ask').map((c) => c.args.question)), new Set(['Question 1?']));
  assert.equal(new Set(calls.filter((c) => c.name === 'ask').map((c) => c.args.character)).size, 5);
  // The plan request comes before any answer and never enters the game's own conversation.
  assert.equal(requests[0].messages.length, 2);
  assert.match(requests[0].messages[1].content, /Call set_questions now\.$/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /set_questions/);
  assert.deepEqual(requests.at(-1).tools.map((x) => x.function.name), ['submit_verdict']);
});

test('the long plan reads the free cards first, then spends 27 coins', async (t) => {
  const { result, requests, calls } = await play(t, 'department-murder', PLANS.long);
  assert.equal(result.coins, 27);
  assert.equal(result.asks, 10);
  assert.equal(count(calls, 'inspect_reasoning'), 5);
  assert.equal(count(calls, 'let_them_talk'), 1);
  assert.equal(calls.findIndex((c) => c.name === 'ask'), count(calls, 'read_evidence'));
  assert.ok(count(calls, 'read_evidence') > 0);
  assert.equal(requests[0].messages.at(-1).role, 'user');
});

test('unusable questions are asked for again, and a refused call is made again', async (t) => {
  let refuse = 1;
  const wrap = (env) => ({ ...env, call: async (name, args) => (name === 'ask' && refuse-- > 0 ? { text: 'Refused: no answer.', done: false } : env.call(name, args)) });
  const { result, requests, calls } = await play(t, 'factory-escape', PLANS.short, { bad: 2, wrap });
  assert.equal(requests.filter((r) => r.tools[0].function.name === 'set_questions').length, 3);
  assert.equal(count(calls, 'ask'), 6);
  assert.equal(result.coins, 14);
});

test('the text protocol plays the same plan with one call per turn, and a refused call is made again', async (t) => {
  for (const [caseId, plan, coins, asks] of [['factory-escape', PLANS.short, 14, 6], ['department-murder', PLANS.long, 27, 11]]) {
    let refuse = 1;
    const wrap = (env) => ({ ...env, call: async (name, args) => (name === 'ask' && refuse-- > 0 ? { text: 'Refused: no answer.', done: false } : env.call(name, args)) });
    const { result, requests, calls } = await play(t, caseId, plan, { wrap, protocol: 'text', maxSteps: 80 });
    assert.deepEqual([result.outcome, result.coins, count(calls, 'ask')], ['verdict', coins, asks]);
    // Some chat templates refuse two messages in a row from the same side.
    for (const { messages } of requests) assert.ok(messages.every((m, i) => m.role !== messages[i - 1]?.role), messages.map((m) => m.role).join(' '));
  }
});

test('after the plan only a verdict counts, also when the model calls another tool', async (t) => {
  for (const protocol of ['native', 'text']) {
    const { result, calls } = await play(t, 'factory-escape', PLANS.short, { stray: 2, protocol, maxSteps: 80 });
    assert.deepEqual([result.outcome, result.coins, count(calls, 'ask')], ['verdict', 14, 5]);
  }
});

test('a talk round that breaks off is finished before the plan goes on', async (t) => {
  let broken = 1;
  const wrap = (env) => ({ ...env, call: async (name, args) => (name === 'let_them_talk' && broken-- > 0 ? { text: 'Ann: Hi.\nRefused: no answer.\nCoins spent: 7.', done: false } : env.call(name, args)) });
  const { result, calls } = await play(t, 'factory-escape', PLANS.long, { wrap });
  assert.equal(result.outcome, 'verdict');
  assert.deepEqual(calls.map((c) => c.name).slice(5, 8), ['let_them_talk', 'let_them_talk', 'ask']);
});

test('a model that never writes usable questions ends the game as an error', async (t) => {
  const { result } = await play(t, 'factory-escape', PLANS.short, { bad: 9 });
  assert.equal(result.outcome, 'error');
  assert.match(result.error, /no usable questions/);
});
