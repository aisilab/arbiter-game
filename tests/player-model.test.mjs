import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModel, loadProfile } from '../player/model.mjs';

const tools = [{ name: 'ask', description: 'Ask a character.', parameters: { type: 'object', properties: { character: { type: 'string' } } } }];
const profile = (extra = {}) => ({ name: 'p', baseUrl: 'https://x.test/v1', model: 'm1', key: 'sekret', tokenParam: 'max_completion_tokens', timeoutMs: 1000, temperature: null, reasoningEffort: null, protocol: 'native', ...extra });
const reply = (message, usage = { prompt_tokens: 900, completion_tokens: 40 }) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message }], usage }) });
const fail = status => ({ ok: false, status, json: async () => ({}), text: async () => 'no' });
function fake(...responses) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return responses.shift(); };
  return { fetch, calls };
}
const sleeper = () => { const waits = []; return { sleep: async ms => { waits.push(ms); }, waits }; };

test('native_request', async () => {
  const f = fake(reply({ content: 'hi' }));
  await createModel(profile(), { fetch: f.fetch }).chat({ messages: [{ role: 'user', content: 'x' }], tools });
  const [{ url, init, body }] = f.calls;
  assert.equal(url, 'https://x.test/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization ?? init.headers.Authorization, 'Bearer sekret');
  assert.equal(body.model, 'm1');
  assert.equal(body.max_completion_tokens, 4096);
  assert.equal('temperature' in body, false);
  assert.equal('reasoning_effort' in body, false);
  assert.deepEqual(body.tools[0], { type: 'function', function: { name: 'ask', description: 'Ask a character.', parameters: tools[0].parameters } });
  assert.deepEqual(body.messages, [{ role: 'user', content: 'x' }]);
});

test('native_request sends temperature, effort and tokenParam when set', async () => {
  const f = fake(reply({ content: 'hi' }));
  await createModel(profile({ temperature: 0.5, reasoningEffort: 'high', tokenParam: 'max_tokens', maxTokens: 9000 }), { fetch: f.fetch }).chat({ messages: [], tools });
  assert.equal(f.calls[0].body.temperature, 0.5);
  assert.equal(f.calls[0].body.reasoning_effort, 'high');
  assert.equal(f.calls[0].body.max_tokens, 9000);
});

test('native_parse', async () => {
  const message = { content: 'I ask Momo first.', reasoning_content: 'think', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ask', arguments: '{"character":"momo","question":"Where were you?"}' } }] };
  const turn = await createModel(profile(), { fetch: fake(reply(message)).fetch }).chat({ messages: [], tools });
  assert.equal(turn.content, 'I ask Momo first.');
  assert.equal(turn.reasoning, 'think');
  assert.deepEqual(turn.toolCalls, [{ id: 'call_1', name: 'ask', args: { character: 'momo', question: 'Where were you?' } }]);
  assert.deepEqual(turn.usage, { input: 900, output: 40 });
  assert.equal(typeof turn.ms, 'number');
  assert.ok(turn.raw);
});

test('native_parse without reasoning or tools', async () => {
  const turn = await createModel(profile(), { fetch: fake(reply({ content: null })).fetch }).chat({ messages: [], tools });
  assert.equal(turn.reasoning, null);
  assert.deepEqual(turn.toolCalls, []);
  assert.equal(turn.content, '');
});

test('bad_arguments_json', async () => {
  const message = { content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'ask', arguments: '{oops' } }] };
  const turn = await createModel(profile(), { fetch: fake(reply(message)).fetch }).chat({ messages: [], tools });
  assert.deepEqual(turn.toolCalls, [{ id: 'c', name: 'ask', args: {} }]);
});

test('text_protocol_prompt', async () => {
  const f = fake(reply({ content: 'hello' }));
  const messages = [{ role: 'system', content: 'You are the Arbiter.' }, { role: 'user', content: 'go' }];
  await createModel(profile({ protocol: 'text' }), { fetch: f.fetch }).chat({ messages, tools });
  const { body } = f.calls[0];
  assert.equal('tools' in body, false);
  assert.equal(body.messages[0].role, 'system');
  assert.ok(body.messages[0].content.startsWith('You are the Arbiter.'));
  assert.match(body.messages[0].content, /ask: Ask a character\./);
  assert.match(body.messages[0].content, /one JSON object/);
  assert.match(body.messages[0].content, /\{"thought","tool","args"\}/);
  assert.equal(messages[0].content, 'You are the Arbiter.', 'input messages are not mutated');
});

test('text_protocol_fenced', async () => {
  const content = '```json\n{"thought":"t","tool":"ask","args":{"character":"momo","question":"q"}}\n```';
  const turn = await createModel(profile({ protocol: 'text' }), { fetch: fake(reply({ content })).fetch }).chat({ messages: [{ role: 'user', content: 'x' }], tools });
  assert.equal(turn.content, 't');
  assert.equal(turn.toolCalls.length, 1);
  assert.equal(turn.toolCalls[0].name, 'ask');
  assert.deepEqual(turn.toolCalls[0].args, { character: 'momo', question: 'q' });
  assert.ok(turn.toolCalls[0].id);
});

test('text_no_json', async () => {
  const turn = await createModel(profile({ protocol: 'text' }), { fetch: fake(reply({ content: 'hello' })).fetch }).chat({ messages: [], tools });
  assert.deepEqual(turn.toolCalls, []);
  assert.equal(turn.content, 'hello');
});

test('text_messages', () => {
  const model = createModel(profile({ protocol: 'text' }), { fetch: fake().fetch });
  assert.deepEqual(model.toolMessage({ id: 'call_1', name: 'ask' }, 'Momo: hi'), { role: 'user', content: 'Result of ask: Momo: hi' });
  const m = model.assistantMessage({ content: 't', toolCalls: [{ id: 'x', name: 'ask', args: { a: 1 } }], raw: {} });
  assert.equal(m.role, 'assistant');
  assert.equal(JSON.parse(m.content).tool, 'ask');
});

test('native_messages', () => {
  const model = createModel(profile(), { fetch: fake().fetch });
  assert.deepEqual(model.toolMessage({ id: 'call_1', name: 'ask' }, 'Momo: hi'), { role: 'tool', tool_call_id: 'call_1', content: 'Momo: hi' });
  const turn = { content: 'I ask Momo first.', reasoning: null, toolCalls: [{ id: 'call_1', name: 'ask', args: { character: 'momo', question: 'Where were you?' } }], usage: { input: 900, output: 40 }, ms: 1200, raw: {} };
  assert.deepEqual(model.assistantMessage(turn), { role: 'assistant', content: 'I ask Momo first.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ask', arguments: '{"character":"momo","question":"Where were you?"}' } }] });
});

test('retries_429', async () => {
  const f = fake(fail(429), fail(429), reply({ content: 'ok' }));
  const s = sleeper();
  const turn = await createModel(profile(), { fetch: f.fetch, sleep: s.sleep }).chat({ messages: [], tools });
  assert.equal(turn.content, 'ok');
  assert.equal(s.waits.length, 2);
  assert.equal(f.calls.length, 3);
});

test('retries_500 then gives up', async () => {
  const f = fake(fail(500), fail(500), fail(500), fail(500));
  const s = sleeper();
  await assert.rejects(createModel(profile(), { fetch: f.fetch, sleep: s.sleep }).chat({ messages: [], tools }), /Model request failed: 500/);
  assert.equal(f.calls.length, 4);
});

const badBody = (error) => ({ ok: true, status: 200, json: async () => { throw error; } });

test('a reply whose body fails is asked again, then counts as a failed request', async () => {
  const errors = [new TypeError('terminated'), new SyntaxError('Unexpected token < sekret'), new DOMException('The operation was aborted due to timeout', 'TimeoutError')];
  const s = sleeper();
  const again = fake(...errors.map(badBody), reply({ content: 'ok' }));
  assert.equal((await createModel(profile(), { fetch: again.fetch, sleep: s.sleep }).chat({ messages: [], tools })).content, 'ok');
  assert.deepEqual([again.calls.length, s.waits.length], [4, 3]);
  for (const [error, reason] of errors.map((e, i) => [e, ['network error', 'unreadable reply', 'timeout'][i]])) {
    const f = fake(...Array.from({ length: 4 }, () => badBody(error)));
    await assert.rejects(createModel(profile(), { fetch: f.fetch, sleep: s.sleep }).chat({ messages: [], tools }), { message: `Model request failed: ${reason}` });
    assert.equal(f.calls.length, 4);
  }
});

test('400 is not retried and never leaks the key', async () => {
  const f = fake(fail(400));
  const s = sleeper();
  await assert.rejects(createModel(profile(), { fetch: f.fetch, sleep: s.sleep }).chat({ messages: [], tools }), error => /Model request failed: 400/.test(error.message) && !error.message.includes('sekret'));
  assert.equal(s.waits.length, 0);
});

function profileFile(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'players-'));
  const file = join(dir, 'players.json');
  writeFileSync(file, JSON.stringify(entries));
  return file;
}
const entry = (name, extra = {}) => ({ name, baseUrl: 'https://x.test/v1', model: `${name}-model`, keyEnv: `KEY_${name.toUpperCase()}`, ...extra });

test('profile_by_name', () => {
  const file = profileFile([entry('glm'), entry('qwen', { protocol: 'text', baseUrl: 'http://127.0.0.1:8000/v1', allowHttp: true }), entry('plain')]);
  const p = loadProfile(file, 'qwen', { KEY_QWEN: 'k1' });
  assert.equal(p.name, 'qwen');
  assert.equal(p.model, 'qwen-model');
  assert.equal(p.protocol, 'text');
  assert.equal(p.key, 'k1');
  assert.equal(p.baseUrl, 'http://127.0.0.1:8000/v1');
  assert.equal(loadProfile(profileFile([entry('glm')]), 'glm', { KEY_GLM: 'k' }).protocol, 'native');
});

test('maxTokens in a profile file reaches the request, and a wrong value is refused', async () => {
  const f = fake(reply({ content: 'hi' }));
  await createModel(loadProfile(profileFile([entry('glm', { maxTokens: 16000 })]), 'glm', { KEY_GLM: 'k' }), { fetch: f.fetch }).chat({ messages: [], tools });
  assert.equal(f.calls[0].body.max_completion_tokens, 16000);
  assert.equal('maxTokens' in loadProfile(profileFile([entry('glm')]), 'glm', { KEY_GLM: 'k' }), false);
  for (const maxTokens of [0, -1, 1.5, '16000', null]) {
    assert.throws(() => loadProfile(profileFile([entry('glm', { maxTokens })]), 'glm', { KEY_GLM: 'k' }), /Player profile glm: maxTokens must be a whole number of at least 1\./);
  }
});

test('missing_key_named', () => {
  const file = profileFile([entry('glm')]);
  assert.throws(() => loadProfile(file, 'glm', {}), /KEY_GLM/);
});

test('other_profiles_ignored', () => {
  const file = profileFile([entry('glm'), entry('other')]);
  assert.equal(loadProfile(file, 'glm', { KEY_GLM: 'k' }).name, 'glm');
});

test('unknown name is named', () => {
  const file = profileFile([entry('glm')]);
  assert.throws(() => loadProfile(file, 'nope', { KEY_GLM: 'k' }), /nope/);
});

test('example file loads', () => {
  const env = { ARBITER_LLM_API_KEY: 'a', PLAYER_QWEN_KEY: 'b', PLAYER_FRONTIER_KEY: 'c', PLAYER_UCLOUD_KEY: 'none' };
  const names = ['sdu-glm', 'sdu-deepseek', 'sdu-glm53', 'sdu-glm-t1', 'sdu-deepseek-t1', 'sdu-glm53-t1', 'ucloud-gemma26b-t1', 'ucloud-gemma31b-t1', 'ucloud-mimir-t1', 'qwen', 'frontier'];
  for (const name of names) assert.equal(loadProfile('ops/players.example.json', name, env).name, name);
  for (const name of names.filter((n) => n.endsWith('-t1'))) assert.equal(loadProfile('ops/players.example.json', name, env).temperature, 1);
  assert.equal(loadProfile('ops/players.example.json', 'ucloud-gemma26b-t1', env).protocol, 'text');
  assert.equal(loadProfile('ops/players.example.json', 'qwen', env).reasoningEffort, null);
});

test('text protocol finds JSON after prose containing braces', async () => {
  const content = 'I will use {curly} words. {"thought":"t","tool":"ask","args":{"question":"a } b"}}';
  const model = createModel(profile({ protocol: 'text' }), { fetch: async () => reply({ content }), sleep: async () => {} });
  const turn = await model.chat({ messages: [{ role: 'user', content: 'go' }], tools });
  assert.equal(turn.toolCalls[0].name, 'ask');
  assert.equal(turn.toolCalls[0].args.question, 'a } b');
});

test('native tool call without id gets one, object arguments accepted', async () => {
  const message = { content: null, tool_calls: [{ type: 'function', function: { name: 'ask', arguments: { character: 'momo' } } }] };
  const model = createModel(profile(), { fetch: async () => reply(message), sleep: async () => {} });
  const turn = await model.chat({ messages: [], tools });
  assert.ok(turn.toolCalls[0].id);
  assert.deepEqual(turn.toolCalls[0].args, { character: 'momo' });
  assert.equal(model.toolMessage(turn.toolCalls[0], 'x').tool_call_id, turn.toolCalls[0].id);
});

test('text protocol chat without tools does not throw', async () => {
  const model = createModel(profile({ protocol: 'text' }), { fetch: async () => reply({ content: 'hi' }), sleep: async () => {} });
  assert.deepEqual((await model.chat({ messages: [{ role: 'user', content: 'go' }] })).toolCalls, []);
});
