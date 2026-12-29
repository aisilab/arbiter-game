import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALL_CASES, CONDITIONS, cells, finished, parseArgs, runAblations } from '../player/ablations.mjs';
import { createClient } from '../player/client.mjs';
import { createEnv } from '../player/env.mjs';
import { parseArgs as parseRunArgs, runBenchmark } from '../player/run.mjs';
import { startServer } from '../server/index.mjs';

const temp = (name) => mkdtempSync(join(tmpdir(), name));

async function game(t, caseId, limits) {
  const server = await startServer(
    { PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: temp('abl-data-'), ARBITER_CONTENT_DIR: temp('abl-content-'), ARBITER_ENV: 'test', ARBITER_SECRET: 's' },
    { publicDir: temp('abl-public-') },
  );
  t.after(() => server.close());
  const client = createClient({ baseUrl: server.url });
  await client.open();
  const env = createEnv({ client, ...limits });
  return { server, client, env, briefing: await env.start(caseId), ids: client.view.characters.map((c) => c.id) };
}
const names = (env) => env.tools().map((x) => x.name);

test('a tool that is off is gone from the tool list and the briefing says so', async (t) => {
  const { env, briefing } = await game(t, 'factory-escape', { off: ['inspect', 'talk'] });
  assert.deepEqual(names(env), ['ask', 'submit_verdict']);
  assert.match(briefing, /inspect_reasoning is not available in this game\./);
  assert.match(briefing, /let_them_talk is not available in this game\./);
  assert.doesNotMatch(briefing, /inspect_reasoning 3/);
  assert.equal((await env.call('inspect_reasoning', { character: 'x' })).text, 'Unknown tool: inspect_reasoning.');
  assert.equal((await env.call('let_them_talk')).text, 'Unknown tool: let_them_talk.');
});

test('without limits the briefing, tools and status stay as they were', async (t) => {
  const { env, briefing, ids } = await game(t, 'banana-mystery', {});
  assert.deepEqual(names(env), ['ask', 'inspect_reasoning', 'let_them_talk', 'submit_verdict']);
  assert.doesNotMatch(briefing, /not available|budget/);
  assert.match((await env.call('ask', { character: ids[0], question: 'Where were you?' })).text, /Coins spent: 1\.$/);
});

test('a budget is shown, keeps a coin for everyone, and is never passed', async (t) => {
  const { env, briefing, ids } = await game(t, 'banana-mystery', { budget: 6 });
  assert.match(briefing, /Your budget is 6 coins\./);
  const ask = (id) => env.call('ask', { character: id, question: 'Where were you?' });
  assert.match((await ask(ids[0])).text, /Coins spent: 1 of 6\.$/);
  // 5 coins left and three characters to ask: an inspection (3) would leave only 2.
  assert.match((await env.call('inspect_reasoning', { character: ids[0] })).text, /Refused: Save coins: you need 3 to ask everyone once\./);
  assert.match((await env.call('let_them_talk')).text, /Coins spent: 3 of 6\.$/);
  assert.match((await ask(ids[0])).text, /Refused: Save coins/);
  for (const id of ids.slice(1)) assert.doesNotMatch((await ask(id)).text, /Refused/);
  assert.match((await ask(ids[1])).text, /Refused: Not enough coins: this costs 1 and you have 0 left\./);
  assert.equal(env.result().coins, 6);
});

test('a budget that cannot reach every character is refused at the start', async (t) => {
  await assert.rejects(game(t, 'banana-mystery', { budget: 3 }), /budget of 3 coins cannot ask every character once/);
});

test('run flags: limits parse, reach the player, and are written to the summary', async () => {
  const o = parseRunArgs(['--model', 'm', '--no-inspect', '--no-talk', '--budget', '9']);
  assert.equal(o.noInspect, true);
  assert.equal(o.noTalk, true);
  assert.equal(o.budget, 9);
  const seen = [];
  const model = () => ({
    chat: async ({ messages, tools }) => { seen.push([messages[1].content, tools.map((x) => x.name)]); throw new Error('stop'); },
    assistantMessage: () => ({}), toolMessage: () => ({}),
  });
  const env = {
    ARBITER_DATA_DIR: temp('abl-data-'), ARBITER_CONTENT_DIR: temp('abl-content-'), ARBITER_LLM_API_KEY: 'k', ARBITER_LLM_MODEL: 'suspect-model',
    ARBITER_LLM_BASE_URL: 'https://example.test/v1', ARBITER_LLM_REASONING_EFFORT: 'high',
  };
  const [row] = await runBenchmark({ ...o, case: 'banana-mystery', serve: true, out: temp('abl-out-') }, { env, loadProfile: () => ({ name: 'm' }), createModel: model, log: () => {} });
  assert.deepEqual(row.setup, { off: ['inspect', 'talk'], budget: 9, suspects: { model: 'suspect-model', reasoningEffort: 'high' } });
  assert.match(seen[0][0], /Your budget is 9 coins\./);
  assert.deepEqual(seen[0][1], ['ask', 'submit_verdict']);
});

test('the plan: one id per condition, suspects at high effort like the human games', () => {
  assert.equal(new Set(CONDITIONS.map((c) => c.id)).size, CONDITIONS.length);
  for (const c of CONDITIONS) assert.equal(c.suspects.reasoningEffort, 'high', c.id);
  const base = cells(parseArgs(['--groups', 'baseline']));
  assert.equal(base.length, 3 * ALL_CASES.length);
  assert.ok(base.every((c) => c.condition.checks), 'the baseline draws the accuracy-by-coins curve');
  assert.ok(!cells(parseArgs([])).some((c) => c.condition.group === 'frontier'), 'frontier needs a key, so it must be named');
  assert.throws(() => parseArgs(['--groups', 'nope']), /Unknown group nope/);
  assert.throws(() => cells(parseArgs(['--groups', 'frontier'])), /--models/);
});

test('nothing is played without --start; --start plays only what is missing', async () => {
  const out = temp('abl-plan-');
  const condition = CONDITIONS.find((c) => c.id === 'no-inspect');
  const setup = { off: ['inspect'], budget: null, suspects: condition.suspects };
  const row = { model: 'sdu-glm-t1', caseId: 'factory-escape', outcome: 'verdict', score: 5, total: 5, coins: 7, setup };
  mkdirSync(join(out, 'no-inspect', 'r1'), { recursive: true });
  // One good game, one that failed, and one from suspects with another effort: only the first counts.
  const rows = [row, { ...row, outcome: 'error', score: null }, { ...row, setup: { ...setup, suspects: { ...setup.suspects, reasoningEffort: 'low' } } }];
  writeFileSync(join(out, 'no-inspect', 'r1', 'summary.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  assert.equal(finished(out, condition).length, 1);

  const args = ['--groups', 'tools', '--models', 'sdu-glm-t1', '--runs', '3', '--out', out];
  const calls = [];
  const deps = { log: () => {}, env: { OVERRIDE_LLM_REASONING_EFFORT: 'low', ARBITER_ENDPOINTS: 'x.json' }, run: async (o, d) => { calls.push([o, d]); } };
  await runAblations(parseArgs(args), deps);
  assert.equal(calls.length, 0);
  await runAblations(parseArgs([...args, '--start']), deps);
  assert.equal(calls.length, 3 * 4);
  const [o, d] = calls.find(([x]) => x.case === 'factory-escape' && x.out.endsWith('no-inspect'));
  assert.equal(o.runs, 2);
  assert.equal(o.noInspect, true);
  assert.equal(o.checks, false);
  assert.equal(o.serve, true);
  assert.equal(d.env.ARBITER_LLM_REASONING_EFFORT, 'high');
  assert.equal(d.env.ARBITER_ENDPOINTS, '');
  assert.equal(d.env.ARBITER_LLM_MODEL, 'zai-org/GLM-5.3-Flash');
});

test('--cases plays only the named cases', () => {
  const plan = cells(parseArgs(['--groups', 'tools', '--models', 'm', '--cases', 'factory-escape']));
  assert.deepEqual(plan.map((c) => `${c.condition.id} ${c.caseId}`), ['no-inspect factory-escape', 'no-talk factory-escape', 'ask-only factory-escape']);
  assert.equal(cells(parseArgs(['--groups', 'tools', '--models', 'm'])).length, 12);
  assert.throws(() => parseArgs(['--cases', 'nope']), /Unknown case nope/);
});
