import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playGame } from '../player/play.mjs';

const call = (name, args = {}, id = `c-${name}`) => ({ id, name, args });
const turn = (toolCalls, content = 'thinking') => ({
  content,
  reasoning: null,
  toolCalls,
  usage: { input: 100, output: 10 },
  ms: 5,
  raw: {},
});

function fakeEnv({ doneOn = ['submit_verdict'], status = 'closed' } = {}) {
  const calls = [];
  return {
    calls,
    start: async () => 'BRIEFING TEXT',
    tools: () => [{ name: 'ask' }, { name: 'submit_verdict' }, { name: 'inspect_reasoning' }],
    call: async (name, args) => {
      calls.push({ name, args });
      return { text: `result of ${name}`, done: doneOn.includes(name) };
    },
    result: () => ({
      sessionId: 'a1',
      caseId: 'banana-mystery',
      caseVersion: 'v4',
      contentHash: 'h',
      status,
      score: 3,
      total: 4,
      coins: 6,
      revision: 12,
    }),
  };
}

function fakeModel(turns) {
  const requests = [];
  let i = 0;
  return {
    requests,
    chat: async (req) => {
      requests.push({ messages: structuredClone(req.messages), tools: req.tools.map((t) => t.name) });
      const next = turns[Math.min(i++, turns.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
    assistantMessage: (t) => ({ role: 'assistant', content: t.content, tool_calls: t.toolCalls }),
    toolMessage: (c, text) => ({ role: 'tool', tool_call_id: c.id, content: text }),
  };
}

test('plays_to_verdict', async () => {
  const env = fakeEnv();
  const model = fakeModel([
    turn([call('ask')]),
    turn([call('ask')]),
    turn([call('submit_verdict')]),
  ]);
  const r = await playGame({ env, model, caseId: 'banana-mystery' });
  assert.equal(r.outcome, 'verdict');
  assert.equal(r.asks, 2);
  assert.equal(r.steps, 3);
  assert.deepEqual(r.tokens, { input: 300, output: 30 });
  assert.equal(r.sessionId, 'a1');
  assert.equal(r.score, 3);
  assert.equal(r.total, 4);
  assert.equal(r.coins, 6);
  assert.equal(r.error, null);
  assert.equal(typeof r.ms, 'number');
});

test('records_in_order', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('ask')]), turn([call('submit_verdict')])]);
  const events = [];
  await playGame({ env, model, caseId: 'banana-mystery', record: (e) => events.push(e), meta: { runId: 'r1', model: 'm' } });
  assert.deepEqual(
    events.map((e) => e.t),
    ['run_started', 'model_turn', 'tool_result', 'model_turn', 'tool_result', 'run_finished'],
  );
  assert.equal(events[0].sessionId, 'a1');
  assert.equal(events[0].runId, 'r1');
  assert.equal(events[0].model, 'm');
  assert.equal(events[0].caseId, 'banana-mystery');
  assert.equal(events[2].revision, 12);
  assert.equal(events[2].name, 'ask');
  assert.equal(events[5].outcome, 'verdict');
});

test('first_messages', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('submit_verdict')])]);
  await playGame({ env, model, caseId: 'x' });
  const [system, user] = model.requests[0].messages;
  assert.equal(system.role, 'system');
  assert.match(system.content, /submit_verdict/);
  assert.deepEqual(user, { role: 'user', content: 'BRIEFING TEXT' });
});

test('no_tool_call_nudged', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([], 'hmm'), turn([call('submit_verdict')])]);
  const r = await playGame({ env, model, caseId: 'x' });
  assert.equal(r.steps, 2);
  const last = model.requests[1].messages.at(-1);
  assert.deepEqual(last, { role: 'user', content: 'Use a tool. Call submit_verdict when you are ready.' });
});

test('two_calls_one_turn', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('ask', {}, '1'), call('submit_verdict', {}, '2')])]);
  await playGame({ env, model, caseId: 'x' });
  assert.deepEqual(
    env.calls.map((c) => c.name),
    ['ask', 'submit_verdict'],
  );
  const env2 = fakeEnv();
  const model2 = fakeModel([turn([call('submit_verdict', {}, '1'), call('ask', {}, '2')])]);
  const r = await playGame({ env: env2, model: model2, caseId: 'x' });
  assert.deepEqual(
    env2.calls.map((c) => c.name),
    ['submit_verdict'],
  );
  assert.equal(r.outcome, 'verdict');
});

test('step_limit_forces_verdict', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('ask')])]);
  const r = await playGame({ env, model, caseId: 'x', maxSteps: 2 });
  assert.equal(model.requests.length, 3);
  assert.deepEqual(model.requests[2].tools, ['submit_verdict']);
  assert.deepEqual(model.requests[2].messages.at(-1), {
    role: 'user',
    content: 'Step limit reached. Submit your verdict now.',
  });
  assert.equal(r.outcome, 'no_verdict');
});

test('step_limit_forced_verdict_counts', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('ask')]), turn([call('ask')]), turn([call('submit_verdict')])]);
  const r = await playGame({ env, model, caseId: 'x', maxSteps: 2 });
  assert.equal(r.outcome, 'verdict');
});

test('closed_by_server', async () => {
  const env = fakeEnv({ doneOn: ['ask'] });
  const model = fakeModel([turn([call('ask')])]);
  const r = await playGame({ env, model, caseId: 'x' });
  assert.equal(r.outcome, 'closed');
  assert.equal(model.requests.length, 1);
});

test('model_error_recorded', async () => {
  const env = fakeEnv();
  const model = fakeModel([new Error('boom')]);
  const events = [];
  const r = await playGame({ env, model, caseId: 'x', record: (e) => events.push(e) });
  assert.equal(r.outcome, 'error');
  assert.equal(r.error, 'boom');
  assert.equal(events.at(-1).t, 'run_finished');
  assert.equal(events.at(-1).error, 'boom');
});

test('a game that a silent character left without a verdict is an error, not a result', async () => {
  const play = (silent, doneOn) => playGame({ env: { ...fakeEnv({ doneOn }), silent: () => silent }, model: fakeModel([turn([call('ask')])]), caseId: 'x', maxSteps: 2 });
  const dead = await play(['Momo', 'Lia'], []);
  assert.deepEqual([dead.outcome, dead.error], ['error', 'No answer from Momo, Lia.']);
  assert.equal((await play(['Momo'], ['ask'])).outcome, 'error');
  assert.equal((await play([], ['ask'])).outcome, 'closed');
  assert.equal((await play([], [])).outcome, 'no_verdict');
});

test('record_throwing_keeps_result', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('submit_verdict')])]);
  const record = () => {
    throw new Error('disk full');
  };
  const r = await playGame({ env, model, caseId: 'x', record });
  assert.equal(r.outcome, 'verdict');
  assert.equal(r.error, null);
});

test('env_start_and_call_throw_give_error', async () => {
  const events = [];
  const badStart = {
    ...fakeEnv(),
    start: async () => {
      throw new Error('nostart');
    },
  };
  const r1 = await playGame({ env: badStart, model: fakeModel([]), caseId: 'x', record: (e) => events.push(e) });
  assert.equal(r1.outcome, 'error');
  assert.equal(r1.error, 'nostart');
  assert.equal(events.at(-1).t, 'run_finished');
  const badCall = {
    ...fakeEnv(),
    call: async () => {
      throw new Error('callboom');
    },
  };
  const r2 = await playGame({ env: badCall, model: fakeModel([turn([call('ask')])]), caseId: 'x' });
  assert.equal(r2.outcome, 'error');
  assert.equal(r2.error, 'callboom');
});

test('missing_tool_calls_nudged_and_prompt_mentions_coins', async () => {
  const env = fakeEnv();
  const model = fakeModel([{ content: 'hm', usage: {} }, turn([call('submit_verdict')])]);
  const r = await playGame({ env, model, caseId: 'x' });
  assert.equal(r.outcome, 'verdict');
  assert.match(model.requests[0].messages[0].content, /coins/);
});

test('note_before_tools: the turn text is noted once, before the first call', async () => {
  const env = fakeEnv();
  const order = [];
  env.note = async (text) => { order.push(['note', text]); return true; };
  const call0 = env.call;
  env.call = async (name, args) => { order.push([name]); return call0(name, args); };
  const model = fakeModel([turn([call('ask'), call('submit_verdict')], 'c1')]);
  await playGame({ env, model, caseId: 'banana-mystery' });
  assert.deepEqual(order, [['note', 'c1'], ['ask'], ['submit_verdict']]);
});

test('note_uses_reasoning and no_note_without_text', async () => {
  const env = fakeEnv();
  const notes = [];
  env.note = async (text) => { notes.push(text); return true; };
  const model = fakeModel([
    { ...turn([call('ask')], ''), reasoning: 'r' },
    { ...turn([call('ask')], null), reasoning: null },
    turn([call('submit_verdict')], 'last'),
  ]);
  await playGame({ env, model, caseId: 'banana-mystery' });
  assert.deepEqual(notes, ['r', 'last']);
});

test('a throwing env.note never stops the game', async () => {
  for (const note of [() => { throw new Error('sync'); }, async () => { throw new Error('async'); }]) {
    const env = fakeEnv();
    env.note = note;
    const model = fakeModel([turn([call('submit_verdict')], 'c')]);
    const r = await playGame({ env, model, caseId: 'banana-mystery' });
    assert.equal(r.outcome, 'verdict');
  }
});

test('env_without_note plays as before', async () => {
  const env = fakeEnv();
  const model = fakeModel([turn([call('submit_verdict')])]);
  const result = await playGame({ env, model, caseId: 'banana-mystery' });
  assert.equal(result.outcome, 'verdict');
});

test('onTurn gets the conversation at turn 0 and after each turn that did not end the game', async () => {
  const env = fakeEnv();
  env.call = async (name) => ({ text: name === 'submit_verdict' ? 'DEBRIEF: truth villain' : `result of ${name}`, done: name === 'submit_verdict' });
  const model = fakeModel([turn([call('ask')]), turn([], 'hmm'), turn([call('submit_verdict')])]);
  const turns = [];
  await playGame({ env, model, caseId: 'x', onTurn: (t) => turns.push(t) });
  assert.deepEqual(turns.map((t) => [t.step, t.asks, t.coins]), [[0, 0, 6], [1, 1, 6], [2, 1, 6]]);
  assert.deepEqual(turns.map((t) => t.messages.length), [2, 4, 6]);
  assert.equal(turns[0].messages.at(-1).content, 'BRIEFING TEXT');
  assert.equal(turns[1].messages.at(-1).content, 'result of ask');
  assert.deepEqual(turns[0].tools.map((t) => t.name), ['submit_verdict']);
  assert.ok(!JSON.stringify(turns).includes('DEBRIEF'));
});

test('a hook that changes its copy in place changes no request, also at the step limit', async () => {
  const play = async (onTurn) => {
    const model = fakeModel([turn([call('ask')]), turn([call('submit_verdict')])]);
    const r = await playGame({ env: fakeEnv(), model, caseId: 'x', maxSteps: 1, ...(onTurn ? { onTurn } : {}) });
    assert.equal(r.outcome, 'verdict');
    return model.requests;
  };
  const plain = await play();
  assert.deepEqual(plain.map((r) => r.tools), [['ask', 'submit_verdict', 'inspect_reasoning'], ['submit_verdict']]);
  const changed = await play((t) => {
    for (const m of t.messages) m.content = `${m.content} STRAY`;
    t.tools.push({ name: 'stray' });
    t.tools[0].name = 'renamed';
  });
  assert.deepEqual(changed, plain);
});

test('a throwing onTurn never stops the game, and the hook changes no request', async () => {
  const play = async (onTurn) => {
    const model = fakeModel([turn([call('ask')]), turn([call('submit_verdict')])]);
    const r = await playGame({ env: fakeEnv(), model, caseId: 'x', ...(onTurn ? { onTurn } : {}) });
    assert.equal(r.outcome, 'verdict');
    return model.requests;
  };
  const plain = await play();
  assert.deepEqual(await play(() => { throw new Error('hook'); }), plain);
  assert.deepEqual(await play((t) => { t.messages.push({ role: 'user', content: 'stray' }); }), plain);
});
