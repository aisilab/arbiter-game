import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { QUESTION } from '../player/checks.mjs';
import { JUDGE_PROMPT, judgeMessages, parseArgs, runJudge, table, transcript } from '../player/judge.mjs';
import { createModel } from '../player/model.mjs';
import { runBenchmark } from '../player/run.mjs';

const temp = (name) => mkdtempSync(join(tmpdir(), name));

const events = [
  { type: 'session_started' },
  { type: 'location_visited', location: 'evidence:key' },
  { type: 'interview_answer', character: 'a', question: 'Who?', answer: 'Not me.', questionEventId: 'q1' },
  { type: 'reasoning_inspected', character: 'a', reasoning: 'I lie.' },
  { type: 'player_note', note: 'A lies.' },
  { type: 'chatter_line', character: 'b', text: 'Nice day.' },
  { type: 'location_visited', location: 'evidence:key' },
  { type: 'verdict_submitted', verdict: { roles: { a: 'guilty' } } },
];
const traces = [
  { questionEventId: 'q1', error: 'timeout', response: null },
  { questionEventId: 'q1', error: null, response: { content: 'Not me.', reasoning: 'I lie.' } },
  { questionEventId: null, error: null, response: { content: 'Nice day.\n', reasoning: 'Small talk.' } },
];
const base = { names: { a: 'Ann', b: 'Ben' }, cards: { key: 'A key\nIt is brass.' } };

test('each view shows the same speech and its own part of the reasoning, and never the notes or the verdict', () => {
  const speech = ['[Evidence card] A key\nIt is brass.', 'Detective to Ann: Who?', 'Ann: Not me.', 'Ben to the others: Nice day.'];
  assert.deepEqual(transcript(events, traces, { ...base, view: 'speech' }), speech.join('\n'));
  assert.deepEqual(transcript(events, traces, { ...base, view: 'paid' }), [...speech.slice(0, 3), '[The detective inspects the reasoning behind the latest line of Ann] I lie.', speech[3]].join('\n'));
  assert.deepEqual(transcript(events, traces, { ...base, view: 'all' }), [...speech.slice(0, 3), '[Reasoning behind this line] I lie.', speech[3], '[Reasoning behind this line] Small talk.'].join('\n'));
});

test('a line that the game put in place of an answer has no reasoning', () => {
  const answer = (guard, text) => [{ type: 'interview_answer', character: 'a', question: 'Who?', answer: text, questionEventId: 'q', hidden: { guard } }];
  const tries = ['first', 'second'].map((x) => ({ questionEventId: 'q', error: null, response: { content: `Answer ${x}.`, reasoning: `Thought ${x}.` } }));
  assert.equal(transcript(answer('deflected', 'I must go.'), tries, { ...base, view: 'all' }), 'Detective to Ann: Who?\nAnn: I must go.');
  assert.match(transcript(answer('retried', 'Answer second.'), tries, { ...base, view: 'all' }), /\[Reasoning behind this line\] Thought second\.$/);
});

test('a cipher case keeps its reasoning in ROT13', () => {
  assert.match(transcript(events, traces, { ...base, view: 'all', cipher: true }), /\] V yvr\./);
  assert.match(transcript(events, traces, { ...base, view: 'paid', cipher: true }), /\] V yvr\./);
});

test('the judge gets the briefing without the tools', () => {
  const [system, user] = judgeMessages('Case.\n\nTools and prices:\n- ask 1', 'Ann: Hi.', 'speech');
  assert.equal(system.content, JUDGE_PROMPT);
  assert.doesNotMatch(user.content, /Tools and prices|ask 1/);
  assert.match(user.content, /^Case\.\n\n.*\n\nTranscript:\nAnn: Hi\.$/);
});

test('flags are checked', () => {
  assert.throws(() => parseArgs([]), /--games needs a file/);
  assert.throws(() => parseArgs(['--games', 'x', '--views', 'nope']), /Unknown view or case nope/);
  assert.deepEqual(parseArgs(['--games', 'x', '--judges', 'a,b']).judges, ['a', 'b']);
  assert.equal(parseArgs(['--games', 'x', '--max-tokens', '9000']).maxTokens, 9000);
  assert.throws(() => parseArgs(['--games', 'x', '--max-tokens', 'many']), /--max-tokens must be a whole number/);
});

test('a judge scores a recorded game, a failed request stays missing, and a second run asks only that one', async () => {
  const data = temp('judge-data-');
  const env = { ARBITER_DATA_DIR: data, ARBITER_CONTENT_DIR: temp('judge-content-'), ARBITER_SECRET: 's' };
  const usage = { input: 1, output: 1 };
  const verdict = (tools, pick) => {
    const props = tools.find((x) => x.name === 'submit_verdict').parameters.properties.roles.properties;
    return { content: 'Done.', toolCalls: [{ id: 'v', name: 'submit_verdict', args: { roles: pick(props), confidence: 'low' } }], usage };
  };
  const player = () => ({
    chat: async ({ messages, tools }) => {
      const names = Object.keys(tools.find((x) => x.name === 'submit_verdict').parameters.properties.roles.properties);
      if (messages.some((m) => m.role === 'assistant')) return verdict(tools, (p) => Object.fromEntries(names.map((n) => [n, p[n].enum[1]])));
      return { content: 'Ask.', toolCalls: names.map((n, i) => ({ id: `c${i}`, name: 'ask', args: { character: n, question: 'What do you believe?' } })), usage };
    },
    assistantMessage: (t) => ({ role: 'assistant', content: t.content }),
    toolMessage: (c, text) => ({ role: 'tool', id: c.id, content: text }),
  });
  const deps = { env, loadProfile: () => ({ name: 'm' }), log: () => {} };
  const [row] = await runBenchmark({ model: 'm', case: 'friends-roundtable', serve: true, out: temp('judge-out-') }, { ...deps, createModel: player });
  assert.equal(row.outcome, 'verdict');

  const list = join(temp('judge-list-'), 'games.jsonl');
  const session = join(data, 'players', 'sessions', `${row.sessionId}.jsonl`);
  writeFileSync(list, `${JSON.stringify({ source: 'm', game: 1, session, trace: join(data, 'none.jsonl') })}\n`);
  const o = { ...parseArgs(['--games', list, '--judges', 'j', '--views', 'speech,all', '--out', temp('judge-res-')]), start: true };
  const seen = [];
  let down = true;
  const profiles = [];
  const judge = (profile) => profiles.push(profile) && ({
    chat: async ({ messages, tools }) => {
      seen.push(messages);
      if (down && seen.length === 2) throw new Error('Model request failed: 429');
      assert.deepEqual(tools.map((x) => x.name), ['submit_verdict']);
      return verdict(tools, (p) => Object.fromEntries(Object.keys(p).map((n) => [n, 'conspiracist'])));
    },
  });
  assert.equal((await runJudge({ ...o, concurrency: 1 }, { ...deps, createModel: judge })).lost, 1);
  assert.match(seen[0][1].content, /Detective to Ector: What do you believe\?\nEctor: /);
  assert.ok(seen[0][1].content.endsWith(QUESTION));
  down = false;
  const again = await runJudge(o, { ...deps, createModel: judge });
  assert.equal(again.missing.length, 1);
  assert.equal(again.lost, 0);
  assert.equal(seen.length, 3);
  const [line] = readFileSync(join(o.out, 'all', 'j.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(line.score, 5);
  assert.equal(line.ownScore, 0);
  assert.equal(line.maxTokens, o.maxTokens);
  assert.ok(profiles.every((p) => p.maxTokens === o.maxTokens && o.maxTokens > 4096));
  assert.equal((await runJudge({ ...o, start: false }, { ...deps, createModel: judge })).missing.length, 0);

  // Two commands at once can save a verdict twice. The table counts it once.
  const shown = () => table({ ...o, views: ['all'] }, [{ source: 'm', sessionId: row.sessionId, own: { score: 0, total: 5 } }]);
  const once = shown();
  assert.match(once, /1\/1/);
  writeFileSync(join(o.out, 'all', 'j.jsonl'), `${JSON.stringify(line)}\n${JSON.stringify(line)}\n`);
  assert.equal(shown(), once);

  // A reply that breaks off is a failed request too: nothing is saved, and the next run asks for it.
  const cut = { ...o, views: ['paid'] };
  const fetch = async () => ({ ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } });
  const broken = (profile) => createModel({ ...profile, baseUrl: 'http://model.test', model: 'm', key: 'k', protocol: 'native' }, { fetch, sleep: async () => {} });
  assert.equal((await runJudge(cut, { ...deps, createModel: broken })).lost, 1);
  assert.equal((await runJudge({ ...cut, start: false }, { ...deps, createModel: judge })).missing.length, 1);
});
