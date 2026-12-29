import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONDITIONS, parseArgs, runAblations } from '../player/ablations.mjs';
import { QUESTION } from '../player/checks.mjs';
import { parseArgs as parseRecheckArgs, recheck } from '../player/recheck.mjs';
import { runBenchmark } from '../player/run.mjs';

const temp = (name) => mkdtempSync(join(tmpdir(), name));

// Asks everyone once, says nothing useful once (so the player nudges it), then submits. `checks` answers the hidden checks.
function scripted(seen, checks) {
  return () => ({
    chat: async ({ messages, tools }) => {
      const usage = { input: 1, output: 1 };
      const props = tools.find((x) => x.name === 'submit_verdict').parameters.properties.roles.properties;
      const names = Object.keys(props);
      const roles = Object.fromEntries(names.map((n) => [n, props[n].enum[0]]));
      const verdict = { content: 'Done.', toolCalls: [{ id: 'v', name: 'submit_verdict', args: { roles, confidence: 'low' } }], usage };
      if (messages.at(-1).content?.endsWith(QUESTION)) {
        seen.push(structuredClone(messages));
        return checks(verdict);
      }
      const turn = messages.filter((m) => m.role === 'assistant').length;
      if (turn === 0) return { content: 'Let me think.', toolCalls: [], usage };
      if (turn > 2) return verdict;
      const pair = turn === 1 ? names.slice(0, 2) : names.slice(2);
      return { content: 'Ask.', toolCalls: pair.map((n, i) => ({ id: `c${turn}${i}`, name: 'ask', args: { character: n, question: 'Where were you?' } })), usage };
    },
    assistantMessage: (t) => ({ role: 'assistant', content: t.content, calls: t.toolCalls }),
    toolMessage: (c, text) => ({ role: 'tool', id: c.id, content: text }),
  });
}

test('recheck asks again only where the request failed, with the same conversation', async () => {
  const data = temp('recheck-data-');
  const env = { ARBITER_DATA_DIR: data, ARBITER_CONTENT_DIR: temp('recheck-content-'), ARBITER_SECRET: 's' };
  const first = [];
  let n = 0;
  const failing = scripted(first, (verdict) => {
    if (++n === 1) return verdict; // one check works, the rest meet a dead endpoint
    throw new Error('Model request failed: 404');
  });
  const deps = { env, loadProfile: () => ({ name: 'm' }), log: () => {} };
  const [row] = await runBenchmark({ model: 'm', case: 'banana-mystery', serve: true, checks: true, budget: 9, out: temp('recheck-out-') }, { ...deps, createModel: failing });
  const dir = join(row.recordFile, '..');
  const file = join(dir, `${row.sessionId}.checks.jsonl`);
  const read = () => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const before = read();
  assert.equal(before.filter((c) => /request failed/.test(c.error ?? '')).length, 3);

  const second = [];
  const fixed = await recheck({ model: 'm', dir }, { ...deps, createModel: scripted(second, (verdict) => verdict) });
  assert.equal(fixed, 3);
  const after = read();
  assert.equal(after.length, before.length);
  assert.ok(after.every((c) => typeof c.score === 'number' && c.error === null));
  assert.deepEqual(after.map((c) => [c.step, c.asks, c.coins]), before.map((c) => [c.step, c.asks, c.coins]));
  assert.deepEqual(after.filter((c) => !c.rechecked), before.filter((c) => c.error === null));
  const key = (m) => m.length;
  assert.deepEqual(second.sort((a, b) => key(a) - key(b)), first.filter((m) => second.some((s) => s.length === m.length)).sort((a, b) => key(a) - key(b)));
  assert.equal(second.length, 3);

  assert.equal(await recheck({ model: 'm', dir }, { ...deps, createModel: scripted([], (v) => v) }), 0);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.checks.jsonl')).length, 1);
});

test('a run that stops during the checks keeps them open, the plan says so, and recheck asks them', async () => {
  const env = { ARBITER_DATA_DIR: temp('recheck-data-'), ARBITER_CONTENT_DIR: temp('recheck-content-'), ARBITER_SECRET: 's' };
  const out = temp('recheck-out-');
  const stopped = temp('recheck-stopped-');
  let copied = false;
  // The folder as a stop at the first check leaves it.
  const copying = scripted([], (verdict) => { if (!copied) cpSync(out, stopped, { recursive: true }); copied = true; return verdict; });
  const deps = { env, loadProfile: () => ({ name: 'm' }), log: () => {} };
  const rows = await runBenchmark({ model: 'm', case: 'banana-mystery', serve: true, checks: true, runs: 2, concurrency: 2, out: join(out, 'baseline') }, { ...deps, createModel: copying });
  const dirOf = (root) => join(root, 'baseline', rows[0].runId);
  const read = (root, row) => readFileSync(join(dirOf(root), `${row.sessionId}.checks.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const plain = ({ ms, usage, rechecked, ...line }) => line;
  for (const row of rows) {
    assert.deepEqual(read(stopped, row).map((c) => [c.step, c.asks, c.coins, c.final]), read(out, row).map((c) => [c.step, c.asks, c.coins, c.final]));
    assert.ok(read(stopped, row).every((c) => c.final || (c.score === null && c.open)));
  }

  const said = [];
  const plan = (root) => runAblations(parseArgs(['--groups', 'baseline', '--models', 'm', '--out', root]), { env, log: (l) => said.push(l) });
  // The plan counts only games with the suspects of the ablations, so the rows get that setup here.
  const setup = { off: [], budget: null, suspects: CONDITIONS[0].suspects };
  for (const root of [out, stopped]) writeFileSync(join(dirOf(root), 'summary.jsonl'), rows.map((r) => `${JSON.stringify({ ...r, setup })}\n`).join(''));
  await plan(out);
  assert.ok(!said.some((l) => /player:recheck/.test(l)), said.join('\n'));
  await plan(stopped);
  assert.ok(said.some((l) => l.endsWith(`npm run player:recheck -- m ${dirOf(stopped)}`)), said.join('\n'));
  await runAblations(parseArgs(['--groups', 'baseline', '--models', 'm', '--out', stopped, '--profiles', 'other.json']), { env, log: (l) => said.push(l) });
  assert.ok(said.some((l) => l.endsWith(`npm run player:recheck -- --profiles other.json m ${dirOf(stopped)}`)), said.join('\n'));

  const fixed = await recheck({ model: 'm', dir: dirOf(stopped) }, { ...deps, createModel: scripted([], (verdict) => verdict) });
  assert.equal(fixed, rows.reduce((sum, row) => sum + read(out, row).filter((c) => !c.final).length, 0));
  for (const row of rows) assert.deepEqual(read(stopped, row).map(plain), read(out, row).map(plain));
});

test('a recheck and a run that work on the same checks keep the answers of each other', async () => {
  const env = { ARBITER_DATA_DIR: temp('recheck-data-'), ARBITER_CONTENT_DIR: temp('recheck-content-'), ARBITER_SECRET: 's' };
  const deps = { env, loadProfile: () => ({ name: 'm' }), log: () => {} };
  const dead = () => { throw new Error('Model request failed: 404'); };
  const out = temp('recheck-out-');
  const files = () => readdirSync(out).flatMap((run) => readdirSync(join(out, run)).filter((f) => f.endsWith('.checks.jsonl')).map((f) => join(out, run, f)));
  const read = (path) => readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const answer = (path) => writeFileSync(path, read(path).map((c) => `${JSON.stringify(c.final ? c : { ...c, score: 2, error: null, open: undefined, by: 'other' })}\n`).join(''));
  const others = (path) => read(path).filter((c) => c.by === 'other').length;
  // The run gets no answer, and meanwhile a recheck wrote all of them.
  let first = true;
  const [row] = await runBenchmark({ model: 'm', case: 'banana-mystery', serve: true, checks: true, out }, { ...deps, createModel: scripted([], () => { if (first) answer(files()[0]); first = false; return dead(); }) });
  const [path] = files();
  const all = read(path).length - 1;
  assert.equal(others(path), all);
  // The same the other way round: a recheck without answers leaves those of the run.
  writeFileSync(path, read(path).map((c) => `${JSON.stringify(c.final ? c : { ...c, score: null, open: true })}\n`).join(''));
  first = true;
  await recheck({ model: 'm', dir: join(path, '..') }, { ...deps, createModel: scripted([], () => { if (first) answer(path); first = false; return dead(); }) });
  assert.equal(others(path), all);
  assert.equal(row.outcome, 'verdict');
});

test('recheck takes a profile file', () => {
  assert.deepEqual(parseRecheckArgs(['m', 'a', 'b']), { model: 'm', dirs: ['a', 'b'] });
  assert.deepEqual(parseRecheckArgs(['m', '--profiles', 'p.json', 'a']), { model: 'm', dirs: ['a'], profiles: 'p.json' });
  for (const bad of [[], ['m'], ['m', 'a', '--profiles'], ['m', 'a', '--nope']]) assert.throws(() => parseRecheckArgs(bad), /usage: npm run player:recheck/);
});
