// CLI: an LLM plays the game cases over HTTP and writes records plus a summary.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { modelConfig } from '../server/interviews.mjs';
import { replayKey } from '../server/replay.mjs';
import { checkGame, openChecks } from './checks.mjs';
import { createClient } from './client.mjs';
import { createEnv } from './env.mjs';
import { createModel, loadProfile } from './model.mjs';
import { playGame } from './play.mjs';

const DEFAULTS = {
  model: undefined,
  case: 'all',
  runs: 1,
  url: 'http://127.0.0.1:3001',
  serve: false,
  concurrency: 1,
  maxSteps: 80,
  out: 'data/player-runs',
  profiles: 'ops/players.json',
  team: null,
};

const FLAGS = {
  '--model': ['model', 'string'],
  '--case': ['case', 'string'],
  '--runs': ['runs', 'int'],
  '--url': ['url', 'string'],
  '--serve': ['serve', 'bool'],
  '--concurrency': ['concurrency', 'int'],
  '--max-steps': ['maxSteps', 'int'],
  '--out': ['out', 'string'],
  '--profiles': ['profiles', 'string'],
  '--team': ['team', 'string'],
  '--keep': ['keep', 'bool'],
  '--checks': ['checks', 'bool'],
  '--no-inspect': ['noInspect', 'bool'],
  '--no-talk': ['noTalk', 'bool'],
  '--budget': ['budget', 'int'],
};

export function parseArgs(argv) {
  const options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const spec = FLAGS[flag];
    if (!spec) throw new Error(`Unknown flag ${flag}.`);
    const [key, kind] = spec;
    if (kind === 'bool') {
      options[key] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
    if (kind === 'int') {
      if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`${flag} must be a whole number of at least 1.`);
      options[key] = Number(value);
    } else {
      options[key] = value;
    }
  }
  if (!options.model) throw new Error('--model is required.');
  if (options.keep && !options.serve) throw new Error('--keep needs --serve.');
  return options;
}

const TEAM_NAME = /^[A-Za-z0-9][A-Za-z0-9 ]*[A-Za-z0-9]$/;
const pad = (n) => String(n).padStart(2, '0');
function stamp(date) {
  const d = date;
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export async function runBenchmark(options, deps = {}) {
  const {
    loadProfile: load = loadProfile,
    createModel: make = createModel,
    startServer: startServerDep,
    log = console.log,
    fetch: fetchFn = globalThis.fetch,
    waitForStop = () => new Promise((resolve) => process.once('SIGINT', resolve)),
  } = deps;
  const opts = { ...DEFAULTS, ...options };
  const baseEnv = deps.env ?? process.env;
  // --serve signs links with the secret the in-process server uses; a remote --url needs the remote's own secret in the environment.
  const secret = opts.serve ? baseEnv.ARBITER_SECRET || randomBytes(32).toString('hex') : baseEnv.ARBITER_SECRET || null;
  const env = opts.serve ? { ...baseEnv, ARBITER_SECRET: secret } : baseEnv;
  const linkOf = (sessionId) => (secret && sessionId ? `${baseUrl.replace(/\/+$/, '')}/?replay=${sessionId}&key=${replayKey(secret, sessionId)}` : null);

  // What this run changes, written to every summary row. The suspects' settings are known only for a server started here.
  const off = [...(opts.noInspect ? ['inspect'] : []), ...(opts.noTalk ? ['talk'] : [])];
  const budget = opts.budget ?? null;
  const suspect = opts.serve ? modelConfig(env).endpoints[0] : null;
  const setup = { off, budget, suspects: suspect ? { model: suspect.model, reasoningEffort: suspect.reasoningEffort } : null };

  // Load the profile first so a wrong name or file fails before anything starts.
  const profile = load(opts.profiles, opts.model, env);

  let server = null;
  const onSigint = () => {
    Promise.resolve(server?.close())
      .catch(() => {})
      .finally(() => process.exit(130));
  };
  process.once('SIGINT', onSigint);
  let baseUrl = opts.url;
  try {
    if (opts.serve) {
      const start = startServerDep ?? (await import('../server/index.mjs')).startServer;
      server = await start({ ...env, PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_ENV: env.ARBITER_ENV || 'players' });
      baseUrl = server.url;
    }
    const accessCode = env.ARBITER_ACCESS_CODE || undefined;
    const runId = `${stamp(new Date())}-${opts.model.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
    const runDir = join(opts.out, runId);
    mkdirSync(runDir, { recursive: true });
    const summaryFile = join(runDir, 'summary.jsonl');

    let caseIds = [opts.case];
    if (opts.case === 'all') {
      const probe = createClient({ baseUrl, accessCode, fetch: fetchFn });
      await probe.open();
      const res = await probe.get('/api/cases');
      if (res.status !== 200 || !Array.isArray(res.data?.cases)) throw new Error(`Could not list the cases (${baseUrl}/api/cases answered ${res.status}).`);
      caseIds = res.data.cases.map((c) => c.id);
    }
    const jobs = [];
    for (const caseId of caseIds) for (let n = 1; n <= opts.runs; n++) jobs.push({ caseId, n: jobs.length + 1 });

    if (opts.team) {
      const longest = `${opts.team} ${jobs.length}`;
      if (!TEAM_NAME.test(longest) || longest.length > 24) throw new Error('--team plus a game number must be 2 to 24 letters, numbers and spaces.');
    }

    const results = [];
    // Games in parallel share the endpoint, so their checks wait until no game is left that they could slow down.
    const parallel = Math.min(opts.concurrency, jobs.length) > 1;
    const waiting = [];
    async function playOne({ caseId, n }) {
      let file = null;
      const pending = [];
      const write = (event) => appendFileSync(file, `${JSON.stringify(event)}\n`);
      const record = (event) => {
        if (event.t === 'run_started' && event.sessionId) {
          file = join(runDir, `${event.sessionId}.jsonl`);
          for (const e of pending.splice(0)) write(e);
        }
        if (file) write(event);
        else pending.push(event);
      };
      let result;
      let check = async () => null;
      let open = () => null;
      try {
        const client = createClient({ baseUrl, accessCode, team: opts.team ? `${opts.team} ${n}` : undefined, fetch: fetchFn });
        await client.open();
        const gameEnv = createEnv({ client, player: opts.model, team: Boolean(opts.team), off, budget });
        const model = make(profile, { fetch: fetchFn });
        const turns = [];
        result = await playGame({
          env: gameEnv,
          model,
          caseId,
          maxSteps: opts.maxSteps,
          record,
          ...(opts.checks ? { onTurn: (turn) => turns.push(turn) } : {}),
          meta: { runId, model: opts.model, protocol: profile.protocol ?? 'native' },
        });
        const played = { turns, model, env: gameEnv, result, maxSteps: opts.maxSteps };
        check = () => checkGame(played);
        open = () => openChecks(played);
      } catch (err) {
        // Setup failed before the game began: keep a record and a summary row.
        const message = err instanceof Error ? err.message : String(err);
        const at = new Date().toISOString();
        result = { sessionId: null, caseId, caseVersion: null, contentHash: null, outcome: 'error', score: null, total: null, coins: null, asks: 0, steps: 0, tokens: { input: 0, output: 0 }, ms: 0, error: message };
        record({ t: 'run_finished', at, ...result });
      }
      if (!file) {
        file = join(runDir, `error-${n}.jsonl`);
        if (pending[0]?.t !== 'run_started') pending.unshift({ t: 'run_started', at: new Date().toISOString(), runId, model: opts.model, caseId, sessionId: null });
        for (const e of pending.splice(0)) write(e);
      }
      // The open checks come before the summary row, so a finished game always has them and a stop during the checks loses none.
      if (opts.checks) {
        try {
          const lines = open();
          if (lines) writeChecks(result.sessionId, lines);
        } catch (err) {
          log(`${caseId} #${n}: open checks not saved: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const replay = linkOf(result.sessionId);
      const row = { ...result, model: opts.model, runId, setup, recordFile: file, ...(replay ? { replay } : {}) };
      appendFileSync(summaryFile, `${JSON.stringify(row)}\n`);
      results.push(row);
      const score = row.score === null ? '-' : `${row.score}/${row.total}`;
      log(`${caseId} #${n}: ${row.outcome} score ${score} steps ${row.steps}${row.error ? ` error ${row.error}` : ''}`);
      if (replay) log(`Replay: ${replay}`);
      if (opts.checks && parallel) waiting.push(() => saveChecks(row, n, check));
      else if (opts.checks) await saveChecks(row, n, check);
      return row;
    }

    function writeChecks(sessionId, checks) {
      writeFileSync(join(runDir, `${sessionId}.checks.jsonl`), checks.map((c) => `${JSON.stringify(c)}\n`).join(''));
    }

    // Runs after the summary row is written, so an interrupted or failed check never loses a finished game.
    async function saveChecks({ caseId, sessionId }, n, check) {
      try {
        const checks = await check();
        if (!checks) return log(`${caseId} #${n}: no checks, the game never showed the real roles`);
        writeChecks(sessionId, checks);
        const scores = checks.filter((c) => !c.final).map((c) => c.score ?? '-');
        log(`${caseId} #${n}: checks ${scores.join(' ')} of ${checks[0].total}`);
      } catch (err) {
        log(`${caseId} #${n}: checks failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let next = 0;
    const worker = async () => {
      while (next < jobs.length) await playOne(jobs[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, jobs.length) }, worker));
    for (const save of waiting) await save();
    log(`Summary: ${summaryFile}`);
    if (opts.keep) {
      for (const r of results) if (r.replay) log(`Replay: ${r.replay}`);
      log(`Server stays up at ${baseUrl}. Press Ctrl-C to stop.`);
      process.off('SIGINT', onSigint);
      await waitForStop();
    }
    return results;
  } finally {
    process.off('SIGINT', onSigint);
    if (server) await server.close();
  }
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
    await runBenchmark(options);
  } catch (error) {
    console.error(`player: ${error.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
