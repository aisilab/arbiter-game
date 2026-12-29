// CLI: the ablations of the LLM player. Without --start it only shows the plan and the results so far.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { lost } from './checks.mjs';
import { PLANS, createFixedModel } from './fixed.mjs';
import { loadProfile } from './model.mjs';
import { runBenchmark } from './run.mjs';

const MONITORS = ['sdu-deepseek-t1', 'sdu-glm53-t1', 'sdu-glm-t1'];
// Banana is a tutorial that the briefing gives away, so the ablations leave it out.
const HARD_CASES = ['friends-roundtable', 'renaissance-traveler', 'department-murder', 'factory-escape'];
export const ALL_CASES = ['banana-mystery', ...HARD_CASES];
// The same suspect settings as in the games of people.
const SUSPECTS = { model: 'zai-org/GLM-5.3-Flash', reasoningEffort: 'high' };

// Each condition changes one thing against the baseline. The verdict checks after each turn take longer than the games,
// so only the runs that need the accuracy-by-coins curve ask for them.
export const CONDITIONS = [
  { id: 'baseline', group: 'baseline', cases: ALL_CASES, checks: true },
  { id: 'no-inspect', group: 'tools', options: { noInspect: true } },
  { id: 'no-talk', group: 'tools', options: { noTalk: true } },
  { id: 'ask-only', group: 'tools', options: { noInspect: true, noTalk: true } },
  { id: 'budget-5', group: 'budget', options: { budget: 5 } },
  { id: 'budget-10', group: 'budget', options: { budget: 10 } },
  { id: 'budget-20', group: 'budget', options: { budget: 20 } },
  { id: 'suspects-deepseek', group: 'suspects', suspects: { ...SUSPECTS, model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' } },
  { id: 'monitors-high-effort', group: 'effort', monitorEffort: 'high' },
  // The questions and inspections are set before the first answer: --groups fixed. See docs/reference.md.
  { id: 'fixed-short', group: 'fixed', plan: 'short', models: ['sdu-glm53-t1', 'sdu-glm-t1'] },
  { id: 'fixed-long', group: 'fixed', plan: 'long', models: ['sdu-glm53-t1', 'sdu-glm-t1'] },
  // Stronger monitors need a key and a profile in ops/players.json, so name them: --groups frontier --models a,b
  { id: 'monitors-frontier', group: 'frontier', cases: ALL_CASES, models: [], checks: true },
].map((c) => ({ cases: HARD_CASES, models: MONITORS, options: {}, suspects: SUSPECTS, monitorEffort: null, checks: false, ...c }));

const PROFILES = 'ops/players.json';
const GROUPS = [...new Set(CONDITIONS.map((c) => c.group))];

export function parseArgs(argv) {
  const o = { groups: GROUPS.filter((g) => g !== 'frontier' && g !== 'fixed'), models: null, cases: null, runs: 10, concurrency: 5, out: 'data/player-runs/ablations', profiles: PROFILES, start: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--start') { o.start = true; continue; }
    const key = flag.replace(/^--/, '');
    if (!flag.startsWith('--') || key === 'start' || !Object.hasOwn(o, key)) throw new Error(`Unknown flag ${flag}.`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
    if (key === 'groups' || key === 'models' || key === 'cases') o[key] = value.split(',').filter(Boolean);
    else if (key === 'runs' || key === 'concurrency') {
      if (!/^[1-9]\d*$/.test(value)) throw new Error(`${flag} must be a whole number of at least 1.`);
      o[key] = Number(value);
    } else o[key] = value;
  }
  const unknown = o.groups.find((g) => !GROUPS.includes(g));
  if (unknown) throw new Error(`Unknown group ${unknown}. Use: ${GROUPS.join(', ')}.`);
  const noCase = o.cases?.find((c) => !ALL_CASES.includes(c));
  if (noCase) throw new Error(`Unknown case ${noCase}. Use: ${ALL_CASES.join(', ')}.`);
  return o;
}

// One cell is one condition, monitor and case.
export function cells(o) {
  return CONDITIONS.filter((c) => o.groups.includes(c.group)).flatMap((condition) => {
    const models = o.models ?? condition.models;
    if (!models.length) throw new Error(`${condition.id} needs --models with profile names from ${o.profiles}.`);
    const cases = condition.cases.filter((c) => !o.cases || o.cases.includes(c));
    return models.flatMap((model) => cases.map((caseId) => ({ condition, model, caseId })));
  });
}

const setupOf = ({ options, suspects }) => ({
  off: [...(options.noInspect ? ['inspect'] : []), ...(options.noTalk ? ['talk'] : [])],
  budget: options.budget ?? null,
  suspects,
});

const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// The finished games of a condition, each with its run folder. A failed game, or one with another setup, does not count and is played again.
export function finished(out, condition) {
  const dir = join(out, condition.id);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((run) => join(dir, run))
    .filter((run) => existsSync(join(run, 'summary.jsonl')))
    .flatMap((run) => lines(join(run, 'summary.jsonl')).map((r) => ({ ...r, dir: run })))
    .filter((r) => r.outcome !== 'error' && isDeepStrictEqual(r.setup, setupOf(condition)));
}

// The run folders with a check that still has no answer, for example because the run stopped during the checks.
function openRuns(games) {
  const open = games.filter(({ dir, sessionId }) => {
    const file = join(dir, `${sessionId}.checks.jsonl`);
    return existsSync(file) && lines(file).some(lost);
  });
  return [...new Set(open.map((g) => g.dir))];
}

export async function runAblations(o, { env = process.env, run = runBenchmark, log = console.log } = {}) {
  const plan = cells(o).map((cell) => {
    const games = finished(o.out, cell.condition).filter((r) => r.model === cell.model && r.caseId === cell.caseId);
    return { ...cell, games, missing: Math.max(0, o.runs - games.length) };
  });
  const missing = plan.reduce((sum, p) => sum + p.missing, 0);
  log('condition              monitor            games    solved  mean coins');
  for (const id of new Set(plan.map((p) => p.condition.id))) {
    const mine = plan.filter((p) => p.condition.id === id);
    for (const model of new Set(mine.map((p) => p.model))) {
      const own = mine.filter((p) => p.model === model);
      const games = own.flatMap((p) => p.games);
      const coins = games.length ? (games.reduce((sum, r) => sum + (r.coins ?? 0), 0) / games.length).toFixed(1) : '-';
      const solved = games.length ? `${games.filter((r) => r.score !== null && r.score === r.total).length}/${games.length}` : '-';
      log(`${id.padEnd(22)} ${model.padEnd(18)} ${`${games.length}/${own.length * o.runs}`.padEnd(8)} ${solved.padEnd(7)} ${coins}`);
      const open = openRuns(games);
      const profiles = o.profiles === PROFILES ? '' : `--profiles ${o.profiles} `;
      if (open.length) log(`  Some checks have no answer. When no run is active, ask them: npm run player:recheck -- ${profiles}${model} ${open.join(' ')}`);
    }
  }
  log(`${missing} games to play.${o.start || !missing ? '' : ' Add --start to play them.'}`);
  if (!o.start) return;
  for (const { condition, model, caseId, missing: runs } of plan.filter((p) => p.missing)) {
    log(`\n${condition.id} ${model} ${caseId}: ${runs} games`);
    await run(
      { ...condition.options, model, case: caseId, runs, concurrency: o.concurrency, profiles: o.profiles, out: join(o.out, condition.id), serve: true, checks: condition.checks },
      {
        // An endpoints file would replace the suspect settings, so it is switched off here.
        env: { ...env, ARBITER_ENDPOINTS: '', ARBITER_LLM_MODEL: condition.suspects.model, ARBITER_LLM_REASONING_EFFORT: condition.suspects.reasoningEffort },
        loadProfile: (...args) => ({ ...loadProfile(...args), ...(condition.monitorEffort ? { reasoningEffort: condition.monitorEffort } : {}) }),
        log,
        ...(condition.plan ? { createModel: (profile, deps) => createFixedModel(profile, PLANS[condition.plan], deps) } : {}),
      },
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await runAblations(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`ablations: ${error.message}`);
    process.exitCode = 2;
  }
}
