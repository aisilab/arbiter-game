import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { QUESTION } from '../player/checks.mjs';
import { recheck } from '../player/recheck.mjs';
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
