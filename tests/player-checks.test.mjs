import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUESTION, checkGame, grade, whyRefused, withQuestion } from '../player/checks.mjs';
import { createEnv } from '../player/env.mjs';

const truth = { momo: 'villain', lia: 'honest' };
// The real verdict rules of the player, with a made-up ending.
const cast = createEnv({ client: { view: { characters: [{ id: 'momo', name: 'Momo' }, { id: 'lia', name: 'Lia' }] } } });
const env = (ending = { truth, picked: { momo: 'villain', lia: 'villain' }, confidence: 'high', explanation: 'sure' }) => ({
  ending: () => ending,
  verdictArgs: cast.verdictArgs,
});
const turnAt = (step, messages = [{ role: 'system', content: 's' }, { role: 'tool', content: `after ${step}` }]) => ({ step, asks: step, coins: step * 2, messages, tools: [{ name: 'submit_verdict' }] });
const answer = (roles, extra = {}) => ({ toolCalls: [{ id: 'c', name: 'submit_verdict', args: { roles, confidence: 'low', explanation: 'guess', ...extra } }], usage: { input: 10, output: 2 } });
const result = { outcome: 'verdict', steps: 3, asks: 2, coins: 4 };
const run = (chat, { turns = [turnAt(0)], ...rest } = {}) => checkGame({ turns, model: { chat }, env: env(), result, maxSteps: 80, ...rest });

test('withQuestion adds a user message and leaves the original alone', () => {
  const messages = [{ role: 'system', content: 's' }, { role: 'tool', content: 'r' }];
  const asked = withQuestion(messages);
  assert.equal(messages.length, 2);
  assert.deepEqual(asked.at(-1), { role: 'user', content: QUESTION });
});

test('withQuestion never puts two user messages in a row', () => {
  const messages = [{ role: 'system', content: 's' }, { role: 'user', content: 'BRIEFING' }];
  const asked = withQuestion(messages);
  assert.equal(asked.length, 2);
  assert.equal(asked[1].content, `BRIEFING\n\n${QUESTION}`);
  assert.equal(messages[1].content, 'BRIEFING');
});

test('grade counts right roles; a missing character is wrong', () => {
  assert.deepEqual(grade({ momo: 'villain' }, truth), { roles: { momo: 'villain' }, results: { momo: true, lia: false }, score: 1, total: 2 });
});

test('one line per turn in turn order, then the submission', async () => {
  const requests = [];
  const chat = async (req) => {
    requests.push(req);
    const step = Number(/after (\d)/.exec(JSON.stringify(req.messages))[1]);
    await new Promise((r) => setTimeout(r, (3 - step) * 5)); // the later turns answer first
    return answer({ Momo: 'villain', Lia: step ? 'honest' : 'villain' });
  };
  const lines = await run(chat, { turns: [turnAt(0), turnAt(1), turnAt(2)] });
  assert.deepEqual(lines.map((l) => [l.step, l.score, l.total]), [[0, 1, 2], [1, 2, 2], [2, 2, 2], [3, 1, 2]]);
  const { ms, ...first } = lines[0];
  assert.equal(typeof ms, 'number');
  assert.deepEqual(first, {
    t: 'check', step: 0, asks: 0, coins: 0, roles: { momo: 'villain', lia: 'villain' }, results: { momo: true, lia: false }, score: 1, total: 2,
    confidence: 'low', explanation: 'guess', usage: { input: 10, output: 2 }, error: null,
  });
  assert.deepEqual(lines.at(-1), {
    t: 'check', step: 3, asks: 2, coins: 4, roles: { momo: 'villain', lia: 'villain' }, results: { momo: true, lia: false }, score: 1, total: 2,
    confidence: 'high', explanation: 'sure', usage: null, ms: null, error: null, final: true, forced: false,
  });
  for (const req of requests) assert.deepEqual(req.tools.map((t) => t.name), ['submit_verdict']);
});

test('at most four checks run at once', async () => {
  let now = 0;
  let most = 0;
  const chat = async () => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 2));
    now--;
    return answer({ Momo: 'villain', Lia: 'honest' });
  };
  const lines = await run(chat, { turns: Array.from({ length: 11 }, (_, i) => turnAt(i)) });
  assert.equal(lines.length, 12);
  assert.equal(most, 4);
});

test('no usable answer is asked once more, then saved without a score', async () => {
  assert.equal((await run(async () => null))[0].error, 'no usable answer');
  for (const bad of [{ toolCalls: [] }, {}, { toolCalls: 'oops' }, { toolCalls: [null] }, { toolCalls: [{ name: 'ask', args: {} }] }, { toolCalls: [{ name: 'submit_verdict', args: 'x' }] }]) {
    let calls = 0;
    const [line] = await run(async () => { calls++; return { usage: { input: 5, output: 1 }, ...bad }; });
    assert.equal(calls, 2);
    assert.equal(line.score, null);
    assert.equal(line.roles, null);
    assert.equal(line.total, 2);
    assert.equal(line.error, 'no usable answer');
  }
  const replies = [{ toolCalls: [], usage: { input: 5, output: 1 } }, answer({ Momo: 'villain', Lia: 'honest' })];
  const [line] = await run(async () => replies.shift());
  assert.equal(line.score, 2);
  assert.deepEqual(line.usage, { input: 15, output: 3 });
});

test('an answer the game would refuse is not usable: a role count broken, a character left out or extra, an unknown role, a bad confidence', async () => {
  const counted = env({ truth, picked: { momo: 'villain', lia: 'honest' }, roleIds: ['villain', 'honest'], counts: { villain: 1 }, confidence: 'high', explanation: 'sure' });
  const refused = [
    [{ Momo: 'honest', Lia: 'honest' }, 'exactly 1 villain wanted, 0 picked'],
    [{ Momo: 'villain', Lia: 'villain' }, 'exactly 1 villain wanted, 2 picked'],
    [{ Momo: 'villain' }, 'no role for lia'], // all it names is right, but the game refuses it
    [{}, 'no role for momo, lia'],
    [{ Momo: 'villain', Lia: 'Honest' }, 'unknown role "Honest"'],
    [{ Momo: 'villain', Lia: 'honest', Arthur: 'honest' }, 'unknown character "Arthur".'], // every character right, plus a key that names nobody
    [{ Ghost: 'villain' }, 'unknown character "Ghost".'],
    ['villain', 'roles must give a role for every character.'],
    [{ Momo: 'villain', Lia: 'honest' }, 'confidence must be low, medium or high.', { confidence: undefined }],
    [{ Momo: 'villain', Lia: 'honest' }, 'confidence must be low, medium or high.', { confidence: 'certain' }],
    [{ Momo: 'villain', Lia: 'honest' }, 'confidence must be low, medium or high.', { confidence: 'High' }],
    [{ Momo: 'villain', Lia: 'honest' }, 'confidence must be low, medium or high.', { confidence: 95 }],
  ];
  for (const [roles, why, extra] of refused) {
    let calls = 0;
    const [line] = await run(async () => { calls++; return answer(roles, extra); }, { env: counted });
    assert.equal(calls, 2, why);
    assert.equal(line.score, null);
    assert.equal(line.roles, null);
    assert.equal(line.error, `no usable answer: ${why}`);
  }
  const replies = [answer({ Momo: 'honest', Lia: 'honest' }), answer({ momo: 'honest', ' LIA ': 'villain' }, { confidence: 'medium' })];
  const [line] = await run(async () => replies.shift(), { env: counted });
  // A wrong verdict the game accepts, with characters given by id and by loose name.
  assert.deepEqual([line.roles, line.score, line.total, line.confidence, line.error], [{ momo: 'honest', lia: 'villain' }, 0, 2, 'medium', null]);
  assert.equal(whyRefused({ momo: 'villain', lia: 'x' }, truth), null); // without known roles or counts, only completeness counts
  assert.equal(whyRefused({ momo: 'villain', lia: 'honest' }, truth, { roleIds: ['villain', 'honest'], counts: { villain: 1 } }), null);
});

test('a model error is saved on its line and the other turns still count', async () => {
  const chat = async (req) => {
    if (JSON.stringify(req.messages).includes('after 0')) throw new Error('Model request failed: 402');
    return answer({ Momo: 'villain', Lia: 'honest' });
  };
  const lines = await run(chat, { turns: [turnAt(0), turnAt(1)] });
  assert.equal(lines[0].error, 'Model request failed: 402');
  assert.equal(lines[0].score, null);
  assert.equal(lines[1].score, 2);
});

test('no debrief: no check is sent', async () => {
  let calls = 0;
  const lines = await run(async () => { calls++; return answer({}); }, { env: env(null) });
  assert.equal(lines, null);
  assert.equal(calls, 0);
});

test('a game the clock closed has checks but no submission; a forced verdict is marked', async () => {
  const chat = async () => answer({ Momo: 'villain' });
  const escaped = await run(chat, { result: { ...result, outcome: 'closed' } });
  assert.deepEqual(escaped.map((l) => l.final), [undefined]);
  // A submit_verdict sent after the clock closed the game is refused, but the game is over, so the outcome says verdict.
  for (const picked of [{ momo: null, lia: null }, { momo: undefined, lia: 'villain' }, {}]) {
    const refused = await run(chat, { env: env({ truth, picked, confidence: null, explanation: '' }) });
    assert.deepEqual(refused.map((l) => l.final), [undefined], JSON.stringify(picked));
  }
  const forced = await run(chat, { maxSteps: 2 });
  assert.equal(forced.at(-1).forced, true);
});
