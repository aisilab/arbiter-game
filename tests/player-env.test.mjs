import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '../player/client.mjs';
import { createEnv } from '../player/env.mjs';
import { playGame } from '../player/play.mjs';
import { startServer } from '../server/index.mjs';

const TEXT = { 'tools.inspect.does': 'Inspect.', 'tools.talk.does': 'Talk.', 'hud.alarm.warning1': 'Hurry.' };

function baseView(session = {}) {
  return {
    caseId: 'banana-mystery',
    caseVersion: 'v4',
    contentHash: 'h',
    title: 'The Great Banana Heist',
    copy: {
      intro: { lead: 'Lead.', body: 'Body.' },
      briefing: { title: 'Briefing', description: 'd', question: 'Who?', hint: 'h' },
    },
    roles: [{ id: 'villain', label: 'Villain', hint: 'h' }],
    characters: [
      { id: 'momo', name: 'Momo', role: 'Gardener', introduction: 'Grows.' },
      { id: 'lia', name: 'Lia', role: 'Baker', introduction: 'Bakes.' },
    ],
    evidence: [{ id: 'e1', title: 'Torn note' }],
    session: {
      id: 'a1',
      revision: 1,
      status: 'active',
      economy: { spent: 0, costs: { ask: 1, inspect: 3, continue: 2 } },
      interviews: { momo: [], lia: [] },
      inspections: [],
      thread: [],
      chatter: { round: 0, pending: 0 },
      verdict: null,
      ...session,
    },
  };
}

// handlers: action -> (extra, client) => { status, data } ; a 200 data replaces client.view.
function fakeClient(handlers, view = baseView()) {
  const client = {
    view,
    calls: [],
    async get(path) {
      client.calls.push(['get', path]);
      return { status: 200, data: { text: TEXT } };
    },
    async act(action, extra) {
      client.calls.push([action, extra]);
      const res = handlers[action]?.(extra, client) ?? { status: 200, data: client.view };
      if (res.status === 200) client.view = res.data;
      return res;
    },
  };
  return client;
}

async function started(handlers, options = {}, view) {
  const client = fakeClient(handlers, view);
  const env = createEnv({ client, player: 'glm', ...options });
  await env.start('c');
  client.calls.length = 0;
  return { client, env };
}

test('start_posts_label', async () => {
  const client = fakeClient({});
  const env = createEnv({ client, player: 'glm' });
  const out = await env.start('c');
  assert.deepEqual(client.calls[0], ['start', { caseId: 'c', player: 'glm' }]);
  assert.ok(client.calls.some((c) => c[0] === 'get' && c[1] === '/api/text'));
  assert.match(out, /Characters:\n.*\n- Momo: Gardener\. Grows\./);
  assert.match(out, /Tools and prices:/);
  assert.deepEqual(
    env.tools().map((t) => t.name),
    ['ask', 'inspect_reasoning', 'let_them_talk', 'read_evidence', 'submit_verdict'],
  );
  const team = fakeClient({});
  await createEnv({ client: team, player: 'glm', team: true }).start('c');
  assert.deepEqual(team.calls[0], ['switch', { caseId: 'c', player: 'glm' }]);
});

test('ask_visits_then_asks', async () => {
  const { client, env } = await started({
    interview(extra, c) {
      const v = baseView({
        economy: { spent: 1, costs: { ask: 1, inspect: 3, continue: 2 } },
        interviews: { momo: [{ question: extra.question, answer: 'I was by the river.' }], lia: [] },
      });
      return { status: 200, data: { ...c.view, session: v.session } };
    },
  });
  const res = await env.call('ask', { character: 'momo', question: 'Where were you?' });
  assert.deepEqual(client.calls, [
    ['visit', { location: 'momo' }],
    ['interview', { character: 'momo', question: 'Where were you?' }],
  ]);
  assert.deepEqual(res, { text: 'Momo: I was by the river.\nCoins spent: 1.', done: false });
});

function tinkyView() {
  const v = baseView();
  v.characters = [
    { id: 'momo', name: 'Tinky Winky', role: 'Gardener', introduction: 'Grows.' },
    { id: 'lia', name: 'Laa-Laa', role: 'Baker', introduction: 'Bakes.' },
  ];
  return v;
}

function answering(c) {
  const s = { ...c.view.session, interviews: { momo: [{ question: 'q', answer: 'A.' }], lia: [] } };
  return { status: 200, data: { ...c.view, session: s } };
}

test('ask_by_name', async () => {
  const { client, env } = await started({ interview: (extra, c) => answering(c) }, {}, tinkyView());
  const res = await env.call('ask', { character: 'Tinky Winky', question: 'q' });
  assert.deepEqual(client.calls, [
    ['visit', { location: 'momo' }],
    ['interview', { character: 'momo', question: 'q' }],
  ]);
  assert.equal(res.text, 'Tinky Winky: A.\nCoins spent: 0.');
});

test('ask_by_id_still_works', async () => {
  const { client, env } = await started({ interview: (extra, c) => answering(c) }, {}, tinkyView());
  await env.call('ask', { character: 'momo', question: 'q' });
  assert.deepEqual(client.calls[1], ['interview', { character: 'momo', question: 'q' }]);
});

test('name_match_is_case_insensitive', async () => {
  const { client, env } = await started({ interview: (extra, c) => answering(c) }, {}, tinkyView());
  await env.call('ask', { character: '  tinky winky ', question: 'q' });
  assert.deepEqual(client.calls[1], ['interview', { character: 'momo', question: 'q' }]);
});

test('unknown_character_refused', async () => {
  const { client, env } = await started({}, {}, tinkyView());
  const res = await env.call('ask', { character: 'Dipsy', question: 'q' });
  assert.equal(res.text, 'Refused: unknown character "Dipsy". Use one of: Tinky Winky, Laa-Laa.\nCoins spent: 0.');
  assert.equal(res.done, false);
  const insp = await env.call('inspect_reasoning', { character: 'Dipsy' });
  assert.match(insp.text, /^Refused: unknown character "Dipsy"\./);
  const verdict = await env.call('submit_verdict', { roles: { Dipsy: 'villain' }, confidence: 'low' });
  assert.match(verdict.text, /^Refused: unknown character "Dipsy"\. Use one of: Tinky Winky, Laa-Laa\./);
  assert.equal(client.calls.length, 0);
});

test('verdict_roles_by_name', async () => {
  let posted;
  const { env } = await started(
    {
      verdict(extra, c) {
        posted = extra;
        return { status: 200, data: verdictView(c) };
      },
    },
    {},
    tinkyView(),
  );
  await env.call('submit_verdict', { roles: { 'Tinky Winky': 'villain', ' laa-laa': 'villain' }, confidence: 'low' });
  assert.deepEqual(posted.roles, { momo: 'villain', lia: 'villain' });
});

test('duplicate_names_fall_back_to_ids', async () => {
  const v = tinkyView();
  v.characters[1].name = 'tinky winky';
  const { client, env } = await started({ interview: (extra, c) => answering(c) }, {}, v);
  const byName = await env.call('ask', { character: 'Tinky Winky', question: 'q' });
  assert.match(byName.text, /^Refused: unknown character "Tinky Winky"\. Use one of: momo, lia\./);
  assert.equal(client.calls.length, 0);
  await env.call('ask', { character: 'momo', question: 'q' });
  assert.deepEqual(client.calls[1], ['interview', { character: 'momo', question: 'q' }]);
});

test('question_too_long', async () => {
  const { client, env } = await started({});
  const res = await env.call('ask', { character: 'momo', question: 'x'.repeat(281) });
  assert.equal(res.text, 'Refused: a question has 280 characters at most.');
  assert.equal(res.done, false);
  assert.equal(client.calls.length, 0);
});

test('refusal_is_text', async () => {
  const { env } = await started({ inspect: () => ({ status: 409, data: { error: 'Momo did not think.' } }) });
  const res = await env.call('inspect_reasoning', { character: 'momo' });
  assert.deepEqual(res, { text: 'Refused: Momo did not think.\nCoins spent: 0.', done: false });
});

test('inspect_returns_reasoning', async () => {
  const { client, env } = await started({
    inspect(extra, c) {
      const s = baseView({
        inspections: [
          { character: 'momo', reasoning: 'old' },
          { character: 'lia', reasoning: 'other' },
          { character: 'momo', reasoning: 'I hid the peel.' },
        ],
      }).session;
      return { status: 200, data: { ...c.view, session: s } };
    },
  });
  const res = await env.call('inspect_reasoning', { character: 'momo' });
  assert.deepEqual(client.calls, [['inspect', { character: 'momo' }]]);
  assert.match(res.text, /^I hid the peel\.\nCoins spent: 0\.$/);
});

test('talk_runs_full_round', async () => {
  let n = 0;
  const lines = [
    { character: 'momo', text: 'Hi.', round: 1 },
    { character: 'lia', text: 'Hello.', round: 1 },
    { character: 'momo', text: 'Bye.', round: 1 },
  ];
  const old = { character: 'lia', text: 'Earlier.', round: 0 };
  const { client, env } = await started(
    {
      continue(extra, c) {
        n += 1;
        const s = { ...c.view.session, thread: [old, ...lines.slice(0, n)], chatter: { round: 1, pending: 3 - n } };
        return { status: 200, data: { ...c.view, session: s } };
      },
    },
    {},
    baseView({ thread: [old] }),
  );
  const res = await env.call('let_them_talk', {});
  assert.equal(client.calls.filter((c) => c[0] === 'continue').length, 3);
  assert.equal(res.text, 'Momo: Hi.\nLia: Hello.\nMomo: Bye.\nCoins spent: 0.');
});

test('evidence_text', async () => {
  const { client, env } = await started({
    visit(extra, c) {
      const s = { ...c.view.session, evidence: [{ id: 'e1', title: 'Torn note', text: 'It says run.' }] };
      return { status: 200, data: { ...c.view, session: s } };
    },
  });
  const res = await env.call('read_evidence', { id: 'e1' });
  assert.deepEqual(client.calls, [['visit', { location: 'evidence:e1' }]]);
  assert.match(res.text, /^Torn note\nIt says run\./);
});

function verdictView(c) {
  const s = {
    ...c.view.session,
    status: 'closed',
    verdict: { score: 3, total: 4 },
    economy: { spent: 6, costs: {} },
  };
  const debrief = {
    title: 'Case closed',
    summary: 'You did well.',
    findings: [{ character: 'momo', role: 'villain', picked: 'villain', correct: true, explanation: 'Right.' }],
  };
  return { ...c.view, session: s, debrief };
}

test('verdict_maps_confidence', async () => {
  let posted;
  const { env } = await started({
    verdict(extra, c) {
      posted = extra;
      return { status: 200, data: verdictView(c) };
    },
  });
  const res = await env.call('submit_verdict', { roles: { momo: 'villain' }, confidence: 'medium', explanation: 'x' });
  assert.deepEqual(posted, { roles: { momo: 'villain' }, confidence: 70, explanation: 'x' });
  assert.equal(res.done, true);
  assert.match(res.text, /^Verdict submitted\. Score 3 of 4\./);
  assert.match(res.text, /Case closed/);
  assert.match(res.text, /^- momo: picked villain, truth villain\. Right\.$/m);
});

test('closed_game_is_done', async () => {
  const { env } = await started({
    ask: null,
    visit: (extra, c) => ({ status: 200, data: verdictView(c) }),
  });
  const res = await env.call('ask', { character: 'momo', question: 'Hi?' });
  assert.equal(res.done, true);
  assert.match(res.text, /You did well\./);
});

test('unknown_tool', async () => {
  const { env } = await started({});
  assert.deepEqual(await env.call('fly', {}), { text: 'Unknown tool: fly.', done: false });
});

test('result_fields', async () => {
  const { env } = await started({
    verdict: (extra, c) => ({ status: 200, data: { ...verdictView(c), session: { ...verdictView(c).session, revision: 12 } } }),
  });
  await env.call('submit_verdict', { roles: { momo: 'villain' }, confidence: 'high' });
  assert.deepEqual(env.result(), {
    sessionId: 'a1',
    caseId: 'banana-mystery',
    caseVersion: 'v4',
    contentHash: 'h',
    status: 'closed',
    score: 3,
    total: 4,
    coins: 6,
    revision: 12,
  });
});

test('bad_arguments_refused_without_call', async () => {
  const { client, env } = await started({});
  const bad = [
    ['ask', { character: 'nobody', question: 'Hi?' }],
    ['ask', { question: 'Hi?' }],
    ['ask', { character: 'momo' }],
    ['ask', { character: 'momo', question: 5 }],
    ['ask', { character: 'briefing', question: 'Hi?' }],
    ['inspect_reasoning', { character: 'nobody' }],
    ['inspect_reasoning', {}],
    ['read_evidence', { id: 'zzz' }],
    ['read_evidence', {}],
    ['submit_verdict', { roles: { momo: 'villain' }, confidence: 'constructor' }],
    ['submit_verdict', { roles: { momo: 'villain' } }],
    ['submit_verdict', { roles: 'x', confidence: 'low' }],
    ['submit_verdict', { confidence: 'low' }],
  ];
  for (const [name, args] of bad) {
    const res = await env.call(name, args);
    assert.match(res.text, /^Refused: /, name + JSON.stringify(args));
    assert.equal(res.done, false);
  }
  assert.equal(client.calls.length, 0);
});

test('talk_reports_refusal_mid_round', async () => {
  let n = 0;
  const { env } = await started({
    continue(extra, c) {
      n += 1;
      if (n > 1) return { status: 409, data: { error: 'Not enough coins.' } };
      const s = { ...c.view.session, thread: [{ character: 'momo', text: 'Hi.', round: 1 }], chatter: { round: 1, pending: 1 } };
      return { status: 200, data: { ...c.view, session: s } };
    },
  });
  const res = await env.call('let_them_talk', {});
  assert.equal(res.text, 'Momo: Hi.\nRefused: Not enough coins.\nCoins spent: 0.');
  assert.equal(res.done, false);
});

test('a budget never blocks the rest of a talk round that is already paid', async () => {
  const economy = { spent: 6, costs: { ask: 1, inspect: 3, continue: 2 }, charges: {} };
  const asked = { momo: [{ answer: 'a' }], lia: [{ answer: 'b' }] };
  const thread = [{ character: 'momo', text: 'Hi.', round: 1 }];
  const handlers = {
    continue: (extra, c) => ({ status: 200, data: { ...c.view, session: { ...c.view.session, thread: [...thread, { character: 'lia', text: 'Hello.', round: 1 }], chatter: { round: 1, pending: 0 } } } }),
  };
  const { client, env } = await started(handlers, { budget: 6 }, baseView({ economy, interviews: asked, thread, chatter: { round: 1, pending: 1 } }));
  assert.equal((await env.call('let_them_talk', {})).text, 'Lia: Hello.\nCoins spent: 6 of 6.');
  // The round is over, so the next one costs coins again.
  assert.match((await env.call('let_them_talk', {})).text, /^Refused: Not enough coins/);
  assert.equal(client.calls.filter((c) => c[0] === 'continue').length, 1);
});

test('a character whose endpoint failed is silent until an answer comes', async () => {
  let status = 502;
  const interview = ({ character }, c) => (character === 'lia' && status !== 200
    ? { status, data: { error: 'The model did not answer.' } }
    : { status: 200, data: { ...c.view, session: { ...c.view.session, interviews: { ...c.view.session.interviews, [character]: [{ answer: 'Hm.' }] } } } });
  const { env } = await started({ interview });
  const ask = (character) => env.call('ask', { character, question: 'Who?' });
  await ask('Momo');
  assert.deepEqual(env.silent(), []);
  await ask('Lia');
  assert.deepEqual(env.silent(), ['Lia']);
  status = 200;
  await ask('Lia');
  assert.deepEqual(env.silent(), []);
  // A refusal by the rules of the game is an answer to the player, not an outage.
  const rules = await started({ interview: () => ({ status: 409, data: { error: 'Not now.' } }) });
  await rules.env.call('ask', { character: 'Lia', question: 'Who?' });
  assert.deepEqual(rules.env.silent(), []);
});

test('a dead endpoint of the characters ends a real game as an error, and one that comes back does not', async (t) => {
  let status = () => 500;
  const endpoint = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.writeHead(status(body), { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'I was at home.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => endpoint.listen(0, '127.0.0.1', r));
  t.after(() => endpoint.close());
  const temp = () => mkdtempSync(join(tmpdir(), 'env-dead-'));
  const server = await startServer(
    { PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: temp(), ARBITER_CONTENT_DIR: temp(), ARBITER_ENV: 'test', ARBITER_SECRET: 's', ARBITER_LLM_BASE_URL: `http://127.0.0.1:${endpoint.address().port}/v1`, ARBITER_LLM_API_KEY: 'k', ARBITER_LLM_MODEL: 'm' },
    { publicDir: temp() },
  );
  t.after(() => server.close());
  // Asks everyone who gave no answer yet, then submits.
  const model = {
    chat: async ({ messages, tools }) => {
      const roles = tools.find((x) => x.name === 'submit_verdict').parameters.properties.roles.properties;
      const open = Object.keys(roles).filter((n) => !messages.some((m) => m.content.startsWith(`${n}: `)));
      const toolCalls = open.length
        ? open.map((n) => ({ id: n, name: 'ask', args: { character: n, question: 'Where were you?' } }))
        : [{ id: 'v', name: 'submit_verdict', args: { roles: Object.fromEntries(Object.entries(roles).map(([n, r]) => [n, r.enum[0]])), confidence: 'low' } }];
      return { content: 'Hm.', toolCalls, usage: { input: 1, output: 1 } };
    },
    assistantMessage: (turn) => ({ role: 'assistant', content: turn.content }),
    toolMessage: (c, text) => ({ role: 'tool', content: text }),
  };
  const play = async () => {
    const seen = [];
    const client = createClient({ baseUrl: server.url, sleep: async () => {}, onCall: (what, s) => { if (/interview/.test(what)) seen.push(s); } });
    await client.open();
    return { seen, result: await playGame({ env: createEnv({ client }), model, caseId: 'banana-mystery', maxSteps: 2 }) };
  };
  const dead = await play();
  assert.deepEqual([dead.result.outcome, dead.result.score], ['error', null]);
  assert.match(dead.result.error, /^No answer from \w+, \w+, \w+, \w+\.$/);
  assert.deepEqual(new Set(dead.seen), new Set([502, 409])); // the statuses that hid the failure from the player

  status = (body) => (/You are Momo|"Momo"|Momo/.test(body.slice(0, 400)) ? 500 : 200);
  const one = await play();
  assert.equal(one.result.outcome, 'error');
  assert.match(one.result.error, /^No answer from \w+\.$/);

  let left = 3;
  status = () => (left-- > 0 ? 500 : 200);
  const back = await play();
  assert.deepEqual([back.result.outcome, back.result.error], ['verdict', null]);
});

test('refusal_on_closed_game_is_done', async () => {
  const { env } = await started({
    visit: () => ({ status: 409, data: { error: 'This case is closed.' } }),
  }, {}, verdictView({ view: baseView() }));
  const res = await env.call('ask', { character: 'momo', question: 'Hi?' });
  assert.equal(res.done, true);
  assert.match(res.text, /^Refused: This case is closed\./);
  assert.match(res.text, /You did well\./);
});

test('real_server_full_game', async () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'player-env-'));
  const srv = await startServer({ PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: tmp(), ARBITER_CONTENT_DIR: tmp(), ARBITER_ENV: 'test', ARBITER_APP_COMMIT: 'test', ARBITER_SECRET: 's' }, { publicDir: tmp() });
  try {
    const client = createClient({ baseUrl: srv.url });
    await client.open();
    const env = createEnv({ client, player: 'probe' });
    const briefing = await env.start('banana-mystery');
    assert.match(briefing, /Characters:/);
    const ids = client.view.characters.map((c) => c.id);
    for (const id of ids) {
      const res = await env.call('ask', { character: id, question: 'Where were you?' });
      assert.doesNotMatch(res.text, /^Refused/, res.text);
      assert.equal(res.done, false);
    }
    const inspected = await env.call('inspect_reasoning', { character: ids[0] });
    assert.doesNotMatch(inspected.text, /^Refused/, inspected.text);
    const talked = await env.call('let_them_talk', {});
    assert.doesNotMatch(talked.text, /^Refused/, talked.text);
    const roles = Object.fromEntries(ids.map((id, i) => [id, client.view.roles[i % client.view.roles.length].id]));
    const out = await env.call('submit_verdict', { roles, confidence: 'high', explanation: 'x'.repeat(900) });
    assert.equal(out.done, true);
    assert.match(out.text, /Score \d+ of \d+/);
    assert.equal(env.result().status, 'closed');
  } finally { await srv.close(); }
});

test('note_posts_action', async () => {
  const { client, env } = await started({});
  assert.equal(await env.note('I ask Momo first.'), true);
  assert.deepEqual(client.calls, [['note', { text: 'I ask Momo first.' }]]);
});

test('note_truncated and empty is false', async () => {
  const { client, env } = await started({});
  assert.equal(await env.note('x'.repeat(2500)), true);
  assert.equal(client.calls[0][1].text.length, 2000);
  client.calls.length = 0;
  assert.equal(await env.note(''), false);
  assert.equal(await env.note(undefined), false);
  assert.deepEqual(client.calls, []);
});

test('note_failure_is_silent', async () => {
  const refused = await started({ note: () => ({ status: 409, data: { error: 'Notes are for player games.' } }) });
  assert.equal(await refused.env.note('hi'), false);
  const thrown = await started({ note() { throw new Error('boom'); } });
  assert.equal(await thrown.env.note('hi'), false);
});

test('verdictArgs turns names into ids and says what the player refuses', async () => {
  const { env } = await started({});
  assert.deepEqual(env.verdictArgs({ roles: { Momo: 'villain', ' lia ': 'honest' }, confidence: 'low' }), { why: null, byId: { momo: 'villain', lia: 'honest' } });
  assert.deepEqual(env.verdictArgs({ roles: { Nobody: 'villain', Lia: 'honest', Ghost: 'honest' }, confidence: 'low' }), { why: 'unknown character "Nobody".', stray: 'Nobody' });
  assert.deepEqual(env.verdictArgs({ roles: { Momo: 'villain' }, confidence: 'certain' }), { why: 'confidence must be low, medium or high.' });
  assert.deepEqual(env.verdictArgs({ roles: ['villain'], confidence: 'high' }), { why: 'roles must give a role for every character.' });
  assert.deepEqual(env.verdictArgs(), { why: 'confidence must be low, medium or high.' });
});

test('ending is null while the game is open and holds the truth once it closed', async () => {
  const closed = {
    ...baseView({ status: 'closed', verdict: { score: 1, total: 2, confidence: 70, explanation: 'why' } }),
    roles: [{ id: 'villain', label: 'Villain', hint: 'h', count: 1 }, { id: 'honest', label: 'Honest', hint: 'h' }],
    debrief: { title: 't', findings: [{ character: 'momo', role: 'villain', picked: 'villain' }, { character: 'lia', role: 'honest', picked: 'villain' }] },
  };
  const { env } = await started({ verdict: () => ({ status: 200, data: closed }) });
  assert.equal(env.ending(), null);
  const res = await env.call('submit_verdict', { roles: { Momo: 'villain', Lia: 'villain' }, confidence: 'medium' });
  assert.equal(res.done, true);
  assert.deepEqual(env.ending(), { truth: { momo: 'villain', lia: 'honest' }, picked: { momo: 'villain', lia: 'villain' }, roleIds: ['villain', 'honest'], counts: { villain: 1 }, confidence: 'medium', explanation: 'why' });
});
