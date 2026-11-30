// Compare LLM player games with human games. Reads only summary.jsonl and session logs.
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
  return existsSync(file) ? parseLines(file) : [];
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

export function formatTable(rows) {
  if (!rows.length) return 'No games.';
  const f1 = (n) => (Math.round(n * 10) / 10).toString();
  const header = ['case', 'who', 'games', 'score', 'solved', 'coins', 'questions', 'time', 'tokens'];
  const body = rows.map((r) => [
    `${r.caseId}@${String(r.contentHash ?? '').slice(0, 8)}`,
    r.who,
    String(r.games),
    `${f1(r.meanScore)}/${r.total}`,
    `${Math.round(r.solved * 100)}%`,
    f1(r.meanCoins),
    f1(r.meanAsks),
    `${Math.round(r.medianSeconds)}s`,
    String(Math.round(r.meanTokens)),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(header), ...body.map(line)].join('\n');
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
  writeFileSync(join(runs, 'report.json'), `${JSON.stringify(rows, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
