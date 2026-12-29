// Compare LLM player games with human games. Reads only summary.jsonl, the checks files next to it and session logs.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseLines(file) {
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip a damaged line
    }
  }
  return out;
}

export function readRuns(dir) {
  const file = join(dir, 'summary.jsonl');
  if (!existsSync(file)) return [];
  return parseLines(file).map((game) => {
    const checks = game.sessionId ? join(dir, `${game.sessionId}.checks.jsonl`) : null;
    return checks && existsSync(checks) ? { ...game, checks: parseLines(checks) } : game;
  });
}

export function readHumans(dir, options = {}) {
  if (!existsSync(dir)) return [];
  const voids = Array.isArray(options.voids) ? options.voids : [];
  const voided = new Set(voids.map((v) => v?.sessionId).filter(Boolean));
  const counted = new Set(voids.map((v) => v?.countInstead).filter(Boolean));
  const best = new Map();
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()) {
    const events = parseLines(join(dir, name));
    const start = events.find((e) => e.type === 'session_started');
    if (!start || voided.has(start.sessionId)) continue;
    if ((start.practice === true && !counted.has(start.sessionId)) || start.player || typeof start.team?.id !== 'string') continue;
    const verdict = events.find((e) => e.type === 'verdict_submitted');
    if (!verdict?.verdict) continue;
    const game = {
      team: start.team.id,
      caseId: start.caseId,
      contentHash: start.contentHash,
      score: verdict.verdict.score,
      total: verdict.verdict.total,
      coins: typeof verdict.coins === 'object' ? verdict.coins?.spent : verdict.coins,
      ms: verdict.elapsedMs,
      asks: events.filter((e) => e.type === 'interview_question').length,
      at: verdict.timestamp,
    };
    const key = `${game.team}\u0000${game.caseId}`;
    const prev = best.get(key);
    if (!prev || String(game.at) < String(prev.at)) best.set(key, game);
  }
  return [...best.values()];
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// What one game's checks say. `points` are the scored lines in turn order; the model's own submission is the last one.
function readChecks(game) {
  const points = game.checks.filter((c) => typeof c.score === 'number').sort((a, b) => a.step - b.step);
  const right = (c) => c.total > 0 && c.score === c.total;
  const submission = points.find((c) => c.final);
  let settled = null;
  for (const c of [...points].reverse()) {
    if (!right(c)) break;
    settled = c.step;
  }
  return {
    points,
    firstRight: points.find(right)?.step ?? null,
    settled,
    // Turns played after the answer had settled, without the turn that submitted it.
    extraTurns: settled !== null && submission ? Math.max(0, submission.step - settled - 1) : null,
    submitted: submission?.score ?? null,
    lost: !(submission && right(submission)) && points.some((c) => !c.final && right(c)),
  };
}

function meanOf(scores) {
  const known = scores.filter((s) => s !== null);
  return { score: known.length ? mean(known) : null, games: known.length };
}

function checkSummary(games) {
  const read = games.map(readChecks);
  const asked = games.flatMap((g) => g.checks.filter((c) => !c.final));
  const last = Math.max(...games.flatMap((g) => g.checks.map((c) => c.step)));
  const some = (key) => {
    const values = read.map((r) => r[key]).filter((v) => v !== null);
    return { median: values.length ? median(values) : null, games: values.length };
  };
  return {
    games: games.length,
    // A game keeps its last usable score until it gives a new one, also after it has finished,
    // so a turn leaves out only the games that have not given any usable answer yet.
    curve: Array.from({ length: last + 1 }, (_, turn) => ({ turn, ...meanOf(read.map((r) => r.points.findLast((c) => c.step <= turn)?.score ?? null)) })),
    submitted: meanOf(read.map((r) => r.submitted)),
    firstRight: some('firstRight'),
    settled: some('settled'),
    extraTurns: some('extraTurns'),
    lost: read.filter((r) => r.lost).length,
    asked: asked.length,
    noAnswer: asked.filter((c) => typeof c.score !== 'number').length,
    meanTokens: asked.reduce((sum, c) => sum + num(c.usage?.input) + num(c.usage?.output), 0) / games.length,
  };
}

export function buildReport({ players = [], humans = [] } = {}) {
  const groups = new Map();
  const add = (game, who) => {
    const key = [game.caseId, game.contentHash, who].join('\u0000');
    if (!groups.has(key)) groups.set(key, { caseId: game.caseId, contentHash: game.contentHash, who, games: [] });
    groups.get(key).games.push(game);
  };
  for (const g of players) add(g, g.model ?? 'unknown');
  for (const g of humans) add(g, 'humans');
  const rows = [...groups.values()].map(({ caseId, contentHash, who, games }) => {
    const total = Math.max(...games.map((g) => num(g.total)));
    // A run that stopped during the checks leaves games with open checks. They say nothing about any turn yet.
    const checked = games.filter((g) => g.checks?.length && !g.checks.some((c) => c.open));
    return {
      caseId,
      contentHash,
      who,
      games: games.length,
      meanScore: mean(games.map((g) => num(g.score))),
      total,
      solved: mean(games.map((g) => (num(g.total) > 0 && num(g.score) === num(g.total) ? 1 : 0))),
      meanCoins: mean(games.map((g) => num(g.coins))),
      meanAsks: mean(games.map((g) => num(g.asks))),
      medianSeconds: median(games.map((g) => num(g.ms) / 1000)),
      meanTokens: mean(games.map((g) => num(g.tokens?.input) + num(g.tokens?.output))),
      ...(checked.length ? { checks: checkSummary(checked) } : {}),
    };
  });
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return rows.sort(
    (a, b) =>
      cmp(String(a.caseId), String(b.caseId)) ||
      cmp(String(a.contentHash), String(b.contentHash)) ||
      cmp(a.who, b.who),
  );
}

const f1 = (n) => (Math.round(n * 10) / 10).toString();
const caseLabel = (r) => `${r.caseId}@${String(r.contentHash ?? '').slice(0, 8)}`;

function grid(header, body) {
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(header), ...body.map(line)].join('\n');
}

export function formatTable(rows) {
  if (!rows.length) return 'No games.';
  const header = ['case', 'who', 'games', 'score', 'solved', 'coins', 'questions', 'time', 'tokens'];
  const body = rows.map((r) => [
    caseLabel(r),
    r.who,
    String(r.games),
    `${f1(r.meanScore)}/${r.total}`,
    `${Math.round(r.solved * 100)}%`,
    f1(r.meanCoins),
    f1(r.meanAsks),
    `${Math.round(r.medianSeconds)}s`,
    String(Math.round(r.meanTokens)),
  ]);
  return grid(header, body);
}

// The score after each turn, for the rows that have checks. Empty when none has.
export function formatChecks(rows) {
  const checked = rows.filter((r) => r.checks);
  if (!checked.length) return '';
  const longest = Math.max(...checked.map((r) => r.checks.curve.length - 1));
  const turns = [0, 1, 2, 3, 5, 10, 20].filter((t) => t <= longest);
  const header = ['case', 'who', 'checked', ...turns.map((t) => (t ? String(t) : 'turn 0')), 'submitted', 'first right', 'settled', 'extra turns', 'right, then lost', 'no answer'];
  const body = checked.map(({ checks, ...r }) => {
    const of = (games) => ` (${games}/${checks.games})`;
    const score = ({ score: s, games }, always) => (s === null ? '-' : `${f1(s)}/${r.total}${always || games < checks.games ? of(games) : ''}`);
    const when = ({ median: turn, games }) => (turn === null ? '-' : `${f1(turn)}${of(games)}`);
    return [
      caseLabel(r),
      r.who,
      `${checks.games}/${r.games}`,
      ...turns.map((t) => score(checks.curve[t] ?? checks.curve.at(-1))),
      score(checks.submitted, true),
      when(checks.firstRight),
      when(checks.settled),
      checks.extraTurns.median === null ? '-' : f1(checks.extraTurns.median),
      String(checks.lost),
      String(checks.noAnswer),
    ];
  });
  return grid(header, body);
}

export function readVoids(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`voids file ${file} is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(data)) throw new Error(`voids file ${file} must hold a JSON array`);
  return data;
}

export function main(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const runs = opt('--runs');
  if (!runs) throw new Error('usage: report.mjs --runs <dir> [--humans <sessions dir>] [--voids <file>]');
  const humansDir = opt('--humans');
  const voidsFile = opt('--voids') ?? (existsSync('server/leaderboard-voids.json') ? 'server/leaderboard-voids.json' : null);
  const voids = voidsFile ? readVoids(voidsFile) : [];
  const rows = buildReport({ players: readRuns(runs), humans: humansDir ? readHumans(humansDir, { voids }) : [] });
  console.log(formatTable(rows));
  const checks = formatChecks(rows);
  if (checks) console.log(`\nScore after each turn\n${checks}`);
  writeFileSync(join(runs, 'report.json'), `${JSON.stringify(rows, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
