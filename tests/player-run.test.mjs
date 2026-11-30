import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { replayKey } from '../server/replay.mjs';
import { startServer } from '../server/index.mjs';
import { parseArgs, runBenchmark } from '../player/run.mjs';
import { createClient } from '../player/client.mjs';
import { createEnv } from '../player/env.mjs';
import { usesNames } from '../player/briefing.mjs';

const lines = (file) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test('parse_defaults', () => {
  assert.deepEqual(parseArgs(['--model', 'qwen']), {
    model: 'qwen',
    case: 'all',
    runs: 1,
    url: 'http://127.0.0.1:3001',
    serve: false,
    concurrency: 1,
    maxSteps: 80,
    out: 'data/player-runs',
    profiles: 'ops/players.json',
    team: null,
  });
});

test('parse_values', () => {
  const o = parseArgs(['--model', 'm', '--case', 'banana-mystery', '--runs', '3', '--serve', '--team', 'Bots', '--max-steps', '5']);
  assert.equal(o.case, 'banana-mystery');
  assert.equal(o.runs, 3);
  assert.equal(o.serve, true);
  assert.equal(o.team, 'Bots');
  assert.equal(o.maxSteps, 5);
});

test('bad_flag_exits', () => {
  assert.throws(() => parseArgs(['--model', 'm', '--runs', '0']), /--runs/);
  assert.throws(() => parseArgs(['--model', 'm', '--runs', 'x']), /--runs/);
  assert.throws(() => parseArgs(['--runs', '1']), /--model/);
  assert.throws(() => parseArgs(['--model', 'm', '--nope']), /--nope/);
  assert.throws(() => parseArgs(['--model']), /--model/);
});

async function withServer(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'player-run-data-'));
  const server = await startServer(
    {
      PORT: '0',
      ARBITER_ADMIN_PORT: '0',
      ARBITER_DATA_DIR: dataDir,
      ARBITER_CONTENT_DIR: mkdtempSync(join(tmpdir(), 'player-run-content-')),
      ARBITER_ENV: 'test',
      ARBITER_APP_COMMIT: 'test',
      ARBITER_SECRET: 's',
    },
    { publicDir: mkdtempSync(join(tmpdir(), 'player-run-public-')) },
  );
  t.after(() => server.close());
  return { server, dataDir };
}

// A scripted model: ask every character once (by the names the tool enum lists), then submit the first role for all of them.
function scriptedModel(profile) {
  let asked = null;
  return {
    profile,
    chat: async ({ tools }) => {
      const ask = tools.find((x) => x.name === 'ask');
      const verdict = tools.find((x) => x.name === 'submit_verdict');
      const names = ask.parameters.properties.character.enum;
      asked ??= [...names];
      const usage = { input: 10, output: 2 };
      if (asked.length) {
        const character = asked.shift();
        return { content: 'ask', reasoning: null, toolCalls: [{ id: `c${asked.length}`, name: 'ask', args: { character, question: 'Where were you?' } }], usage, ms: 1, raw: {} };
      }
      const role = Object.values(verdict.parameters.properties.roles.properties)[0].enum[0];
      const roles = Object.fromEntries(names.map((n) => [n, role]));
      return { content: 'verdict', reasoning: null, toolCalls: [{ id: 'v', name: 'submit_verdict', args: { roles, confidence: 'low' } }], usage, ms: 1, raw: {} };
    },
    assistantMessage: (turn) => ({ role: 'assistant', content: turn.content, tool_calls: turn.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }),
    toolMessage: (c, text) => ({ role: 'tool', tool_call_id: c.id, content: text }),
  };
}

const deps = { loadProfile: () => ({ name: 'scripted' }), createModel: scriptedModel, log: () => {} };

test('integration_rehearsal, label_in_log, no_cast_in_tool_text', async (t) => {
  const { server, dataDir } = await withServer(t);
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const results = await runBenchmark({ ...parseArgs(['--model', 'scripted', '--case', 'banana-mystery']), url: server.url, out, serve: false }, deps);
  assert.equal(results.length, 1);
  const r = results[0];
  assert.equal(r.outcome, 'verdict');

  const summary = lines(join(out, results[0].runId, 'summary.jsonl'));
  assert.equal(summary.length, 1);
  assert.equal(summary[0].model, 'scripted');
  assert.equal(summary[0].runId, r.runId);
  assert.equal(summary[0].recordFile, join(out, r.runId, `${r.sessionId}.jsonl`));

  const record = lines(summary[0].recordFile);
  assert.equal(record[0].t, 'run_started');
  assert.equal(record.at(-1).t, 'run_finished');

  const log = lines(join(dataDir, 'test', 'sessions', `${r.sessionId}.jsonl`));
  assert.equal(log[0].player, 'scripted');

  const parts = new Set(Object.values(log[0].cast ?? {}));
  assert.ok(parts.size > 0);
  for (const e of record.filter((x) => x.t === 'tool_result' && x.name !== 'submit_verdict')) {
    for (const p of parts) assert.ok(!e.text.includes(p), `cast part ${p} leaked`);
  }
});

test('all_cases', async (t) => {
  const { server } = await withServer(t);
  const ids = (await (await fetch(`${server.url}/api/cases`)).json().catch(() => null))?.cases?.map((c) => c.id);
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const played = [];
  const results = await runBenchmark(
    { ...parseArgs(['--model', 'scripted']), url: server.url, out },
    { ...deps, createModel: (p) => scriptedModel(p) },
  );
  for (const r of results) played.push(r.caseId);
  assert.ok(results.length >= 2);
  if (ids) assert.deepEqual([...played].sort(), [...ids].sort());
  assert.ok(existsSync(join(out, results[0].runId, 'summary.jsonl')));
  mkdirSync(out, { recursive: true });
});

test('setup_failure_leaves_record', async () => {
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const failing = async () => {
    throw new Error('connection refused');
  };
  const results = await runBenchmark({ ...parseArgs(['--model', 'scripted', '--case', 'banana-mystery']), url: 'http://127.0.0.1:1', out }, { ...deps, fetch: failing });
  assert.equal(results.length, 1);
  assert.equal(results[0].outcome, 'error');
  const rec = lines(results[0].recordFile);
  assert.equal(rec[0].t, 'run_started');
  assert.equal(rec.at(-1).t, 'run_finished');
});

test('team_name_is_validated', async () => {
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const fetchFn = async () => new Response('{}', { status: 200 });
  for (const team of ['A very long team name here', 'Bad-name!']) {
    await assert.rejects(runBenchmark({ ...parseArgs(['--model', 'm', '--case', 'banana-mystery', '--team', team]), out }, { ...deps, fetch: fetchFn }), /--team/);
  }
});

test('keep_flag', () => {
  assert.equal(parseArgs(['--model', 'x', '--serve', '--keep']).keep, true);
  assert.throws(() => parseArgs(['--model', 'x', '--keep']), /--keep/);
});

test('serve_prints_links, link_matches_server, notes_in_log, secret_never_printed', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'player-run-data-'));
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const printed = [];
  let used = null;
  const env = { ARBITER_DATA_DIR: dataDir, ARBITER_CONTENT_DIR: mkdtempSync(join(tmpdir(), 'player-run-content-')), ARBITER_APP_COMMIT: 'test' };
  const startServerDep = async (e) => {
    used = e.ARBITER_SECRET;
    const server = await startServer(e, { publicDir: mkdtempSync(join(tmpdir(), 'player-run-public-')) });
    t.after(() => server.close());
    return server;
  };
  let status = null;
  const waitForStop = async () => {
    const u = new URL(printed.find((m) => m.startsWith('Replay: ')).slice(8));
    status = (await fetch(`${u.origin}/api/replay/${u.searchParams.get('replay')}?key=${u.searchParams.get('key')}`)).status;
  };
  const [r] = await runBenchmark(
    { ...parseArgs(['--model', 'scripted', '--case', 'banana-mystery', '--serve', '--keep']), out },
    { ...deps, env, startServer: startServerDep, log: (m) => printed.push(m), waitForStop },
  );
  assert.match(used, /^[0-9a-f]{64}$/);
  const link = r.replay;
  assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/\?replay=[0-9a-f-]+&key=[0-9a-f]{64}$/);
  assert.ok(printed.includes(`Replay: ${link}`));
  assert.ok(!printed.join('\n').includes(used));
  assert.equal(status, 200);
  const log = lines(join(dataDir, 'players', 'sessions', `${r.sessionId}.jsonl`));
  assert.ok(log.some((e) => e.type === 'player_note'));
});

test('no_link_without_secret_on_remote', async (t) => {
  const { server } = await withServer(t);
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const printed = [];
  const [r] = await runBenchmark({ ...parseArgs(['--model', 'scripted', '--case', 'banana-mystery']), url: server.url, out }, { ...deps, env: {}, log: (m) => printed.push(m) });
  assert.equal(r.replay, undefined);
  assert.ok(!printed.some((m) => m.startsWith('Replay:')));
});

test('keep_waits_then_closes', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'player-run-data-'));
  const out = mkdtempSync(join(tmpdir(), 'player-run-out-'));
  const printed = [];
  let closed = false;
  const env = { ARBITER_DATA_DIR: dataDir, ARBITER_CONTENT_DIR: mkdtempSync(join(tmpdir(), 'player-run-content-')), ARBITER_APP_COMMIT: 'test' };
  const startServerDep = async (e) => {
    const server = await startServer(e, { publicDir: mkdtempSync(join(tmpdir(), 'player-run-public-')) });
    const close = server.close.bind(server);
    server.close = async () => { closed = true; return close(); };
    return server;
  };
  let waited = false;
  await runBenchmark(
    { ...parseArgs(['--model', 'scripted', '--case', 'banana-mystery', '--serve', '--keep']), out },
    { ...deps, env, startServer: startServerDep, log: (m) => printed.push(m), waitForStop: async () => { waited = true; assert.equal(closed, false); } },
  );
  assert.equal(waited, true);
  assert.equal(closed, true);
  assert.equal(printed.filter((m) => m.startsWith('Replay:')).length, 2);
  assert.ok(printed.some((m) => /^Server stays up at http:\/\/\S+\. Press Ctrl-C to stop\.$/.test(m)));
});

const ID = '123e4567-e89b-42d3-a456-426614174000';

test('link_cli', () => {
  const script = fileURLToPath(new URL('../scripts/replay-link.mjs', import.meta.url));
  const ran = spawnSync(process.execPath, [script, '--session', ID, '--url', 'http://127.0.0.1:3001'], { env: { ...process.env, ARBITER_SECRET: 's' }, encoding: 'utf8' });
  assert.equal(ran.stdout.trim(), `http://127.0.0.1:3001/?replay=${ID}&key=${replayKey('s', ID)}`);
  assert.ok(!ran.stdout.includes('ARBITER_SECRET'));
  const bare = { ...process.env };
  delete bare.ARBITER_SECRET;
  const missing = spawnSync(process.execPath, [script, '--session', ID], { env: bare, encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ARBITER_SECRET/);
  const bad = spawnSync(process.execPath, [script, '--session', '../x'], { env: { ...process.env, ARBITER_SECRET: 's' }, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /UUID/);
  assert.equal(bad.stdout, '');
});

test('out_path_with_spaces_and_tool_results_present', async (t) => {
  const { server } = await withServer(t);
  const out = join(mkdtempSync(join(tmpdir(), 'player-run-out-')), 'my runs');
  const [r] = await runBenchmark({ ...parseArgs(['--model', 'scripted', '--case', 'banana-mystery']), url: server.url, out }, deps);
  const rec = lines(r.recordFile);
  assert.ok(rec.filter((x) => x.t === 'tool_result' && x.name === 'ask').length >= 2);
});

const wordIn = (word, text) => new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(text);

test('briefing_never_names_hidden_parts', async (t) => {
  const { server, dataDir } = await withServer(t);
  const ids = (await (await fetch(`${server.url}/api/cases`)).json()).cases.map((c) => c.id);
  assert.ok(ids.length >= 2);
  for (const caseId of ids) {
    for (let game = 0; game < 6; game++) {
      const client = createClient({ baseUrl: server.url });
      await client.open();
      const env = createEnv({ client, player: 'scripted' });
      const briefing = await env.start(caseId);
      const view = client.view;
      const where = `${caseId} game ${game}`;
      const cast = lines(join(dataDir, 'test', 'sessions', `${view.session.id}.jsonl`))[0].cast;
      assert.ok(cast && Object.keys(cast).length > 0, `${where}: no cast in the log`);
      const parts = [...new Set(Object.values(cast))];
      const byName = usesNames(view);
      const briefingLines = briefing.split('\n')
      // A character's own briefing line never names its part.
      for (const c of view.characters) {
        const part = cast[c.id];
        assert.ok(part, `${where}: no part dealt to ${c.id}`);
        const own = briefingLines.filter((l) => l.startsWith(byName ? `- ${c.name}` : `- ${c.id}:`));
        assert.ok(own.length >= 1, `${where}: no briefing line for ${c.id}`);
        for (const l of own) assert.ok(!wordIn(part, l), `${where}: ${c.id} line names its part ${part}: ${l}`);
      }

      // The cast object is nowhere in the briefing or the tool specs; no hidden part id (5+ letters, not a public role id) is in the tool specs.
      const tools = JSON.stringify(env.tools());
      assert.ok(!tools.includes(JSON.stringify(cast)) && !briefing.includes(JSON.stringify(cast)), `${where}: cast object leaked`);
      const publicRoles = new Set((view.roles || []).map((r) => r.id.toLowerCase()));
      for (const p of parts.filter((x) => x.length >= 5 && !publicRoles.has(x.toLowerCase()))) {
        assert.ok(!wordIn(p, tools), `${where}: tool specs name hidden part ${p}`);
      }

      // The view the client holds.
      assert.equal(view.session.cast, undefined, `${where}: session.cast in view`);
      assert.equal(view.session.talkSeed, undefined, `${where}: session.talkSeed in view`);
      assert.equal(view.debrief, null, `${where}: debrief in an open game`);
      for (const c of view.characters) {
        for (const p of parts) assert.ok(!c.role || !wordIn(p, c.role), `${where}: ${c.id} role "${c.role}" names part ${p}`);
      }
    }
  }
});
