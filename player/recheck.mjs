// CLI: ask again the checks that a dead endpoint or a stopped run lost. The games stay as they are: each conversation is rebuilt from its record.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/index.mjs';
import { checkTurn, lost, writeChecks } from './checks.mjs';
import { createClient } from './client.mjs';
import { createEnv } from './env.mjs';
import { createModel, loadProfile } from './model.mjs';
import { NUDGE, SYSTEM_PROMPT } from './play.mjs';

const AT_ONCE = 4;
const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// The conversation after each turn, as the model saw it. Index 0 is the briefing only.
export function conversations(record, briefing, model) {
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: briefing }];
  const after = [messages.slice()];
  const results = record.filter((e) => e.t === 'tool_result');
  for (const turn of record.filter((e) => e.t === 'model_turn')) {
    messages.push(model.assistantMessage(turn));
    const mine = results.filter((r) => r.step === turn.step);
    turn.toolCalls.slice(0, mine.length).forEach((call, i) => messages.push(model.toolMessage(call, mine[i].text)));
    if (!turn.toolCalls.length) messages.push({ role: 'user', content: NUDGE });
    after[turn.step] = messages.slice();
  }
  return after;
}

// Gives the briefing of a recorded game again, from a rehearsal server that calls no model and keeps its own data folder.
// The characters' introductions depend on the deal, so each game opens with its recorded cast. Open one game at a time.
export async function briefings(env = process.env) {
  let cast = null;
  const server = await startServer(
    { ...env, PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_ENV: 'recheck', ARBITER_DATA_DIR: mkdtempSync(join(tmpdir(), 'arbiter-briefings-')), ARBITER_LLM_API_KEY: '', ARBITER_LLM_MODEL: '', ARBITER_ENDPOINTS: '' },
    { shuffle: () => Object.values(cast) },
  );
  return {
    close: () => server.close(),
    async open({ caseId, contentHash, cast: dealt }, { off = [], budget = null } = {}) {
      cast = dealt;
      const client = createClient({ baseUrl: server.url, accessCode: env.ARBITER_ACCESS_CODE || undefined });
      await client.open();
      const player = createEnv({ client, off, budget });
      const briefing = await player.start(caseId);
      if (client.view.contentHash !== contentHash) throw new Error(`${caseId} changed since the game was played.`);
      const { roles, characters } = client.view;
      return {
        briefing,
        player,
        names: Object.fromEntries(characters.map((c) => [c.id, c.name])),
        rules: { roleIds: roles.map((r) => r.id), counts: Object.fromEntries(roles.filter((r) => typeof r.count === 'number').map((r) => [r.id, r.count])) },
        tools: player.tools().filter((t) => t.name === 'submit_verdict'),
      };
    },
  };
}

// Returns how many lost checks now have an answer. `dir` is one run folder.
export async function recheck({ model: name, dir, profiles = 'ops/players.json' }, deps = {}) {
  const { env = process.env, loadProfile: load = loadProfile, createModel: make = createModel, log = console.log } = deps;
  const rows = lines(join(dir, 'summary.jsonl')).filter((r) => r.model === name && r.outcome !== 'error');
  const todo = rows
    .map((row) => ({ row, file: join(dir, `${row.sessionId}.checks.jsonl`) }))
    .filter(({ file }) => existsSync(file) && lines(file).some(lost));
  if (!todo.length) return 0;
  const model = make(load(profiles, name, env), {});
  const games = await briefings(env);
  let fixed = 0;
  try {
    for (const { row, file } of todo) {
      const game = lines(join(env.ARBITER_DATA_DIR || 'data', env.ARBITER_ENV || 'players', 'sessions', `${row.sessionId}.jsonl`));
      const { cast } = game.find((e) => e.type === 'session_started');
      const { truth } = game.find((e) => e.type === 'verdict_submitted').verdict;
      const { briefing, player, rules, tools } = await games.open({ ...row, cast }, { off: row.setup?.off ?? [], budget: row.setup?.budget ?? null });
      const after = conversations(lines(join(dir, `${row.sessionId}.jsonl`)), briefing, model);
      const checks = lines(file);
      const open = checks.flatMap((c, i) => (lost(c) ? [i] : []));
      let next = 0;
      const worker = async () => {
        while (next < open.length) {
          const i = open[next++];
          const { step, asks, coins } = checks[i];
          const line = await checkTurn({ step, asks, coins, messages: after[step], tools }, { model, env: player, truth, rules });
          if (!lost(line)) { checks[i] = { ...line, rechecked: true }; fixed++; }
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
      writeChecks(file, checks);
      log(`${row.caseId} ${row.sessionId}: ${checks.filter(lost).length} of ${open.length} still lost`);
    }
  } finally {
    await games.close();
  }
  return fixed;
}

export function parseArgs(argv) {
  const rest = [...argv];
  const at = rest.indexOf('--profiles');
  const [, profiles] = at < 0 ? [] : rest.splice(at, 2);
  const [model, ...dirs] = rest;
  if (!dirs.length || (at >= 0 && !profiles) || rest.some((a) => a.startsWith('--'))) throw new Error('usage: npm run player:recheck -- [--profiles FILE] PROFILE RUN_FOLDER...');
  return { model, dirs, ...(profiles ? { profiles } : {}) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { dirs, ...options } = parseArgs(process.argv.slice(2));
    for (const dir of dirs) console.log(`${dir}: ${await recheck({ ...options, dir })} checks answered`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
