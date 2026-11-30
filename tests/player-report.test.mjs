import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { buildReport, formatTable, readHumans, readRuns } from '../player/report.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'player-report-'));
const jsonl = (events) => `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
const session = (dir, name, opts) => {
  const { sessionId, team = 't1', practice, player, caseId = 'c1', hash = 'h1', verdict, at, questions = 0 } = opts;
  const events = [{ type: 'session_started', sessionId, timestamp: '2026-01-01T00:00:00Z', team: team ? { id: team, name: team } : null, practice, player, caseId, contentHash: hash }];
  for (let i = 0; i < questions; i++) events.push({ type: 'interview_question', timestamp: '2026-01-01T00:00:01Z' });
  if (verdict) events.push({ type: 'verdict_submitted', timestamp: at, verdict, coins: { spent: 2, budget: 10 }, elapsedMs: 1000 });
  writeFileSync(join(dir, `${name}.jsonl`), jsonl(events));
};

test('first_verdict_per_team', () => {
  const dir = tmp();
  session(dir, 'b', { verdict: { score: 1, total: 4 }, at: '2026-01-02T00:00:00Z' });
  session(dir, 'a', { verdict: { score: 3, total: 4 }, at: '2026-01-01T00:00:00Z' });
  const humans = readHumans(dir);
  assert.equal(humans.length, 1);
  assert.equal(humans[0].score, 3);
});

test('practice_skipped', () => {
  const dir = tmp();
  session(dir, 'a', { practice: true, verdict: { score: 3, total: 4 }, at: '2026-01-01T00:00:00Z' });
  assert.deepEqual(readHumans(dir), []);
});

test('player_games_not_human', () => {
  const dir = tmp();
  session(dir, 'a', { player: 'gpt', verdict: { score: 3, total: 4 }, at: '2026-01-01T00:00:00Z' });
  session(dir, 'b', { team: '', verdict: { score: 3, total: 4 }, at: '2026-01-01T00:00:00Z' });
  assert.deepEqual(readHumans(dir), []);
});

test('human fields', () => {
  const dir = tmp();
  session(dir, 'a', { questions: 3, verdict: { score: 3, total: 4 }, at: '2026-01-01T00:00:00Z' });
  const [h] = readHumans(dir);
  assert.deepEqual(
    { caseId: h.caseId, contentHash: h.contentHash, total: h.total, coins: h.coins, ms: h.ms, asks: h.asks },
    { caseId: 'c1', contentHash: 'h1', total: 4, coins: 2, ms: 1000, asks: 3 },
  );
});

test('row_values', () => {
  const players = [
    { caseId: 'c1', contentHash: 'h1', model: 'm', score: 4, total: 4, coins: 6, ms: 60000 },
    { caseId: 'c1', contentHash: 'h1', model: 'm', score: 2, total: 4, coins: 10, ms: 120000 },
  ];
  const [row] = buildReport({ players, humans: [] });
  assert.deepEqual(
    {
      games: row.games,
      meanScore: row.meanScore,
      total: row.total,
      solved: row.solved,
      meanCoins: row.meanCoins,
      medianSeconds: row.medianSeconds,
    },
    { games: 2, meanScore: 3, total: 4, solved: 0.5, meanCoins: 8, medianSeconds: 90 },
  );
});

test('hash_mismatch_separate', () => {
  const g = (contentHash) => ({ caseId: 'c1', contentHash, model: 'm', score: 1, total: 4, coins: 0, ms: 1000 });
  assert.equal(buildReport({ players: [g('h1'), g('h2')], humans: [] }).length, 2);
});

test('groups_by_model', () => {
  const g = (model) => ({ caseId: 'c1', contentHash: 'h1', model, score: 1, total: 4, coins: 0, ms: 1000 });
  const humans = [{ caseId: 'c1', contentHash: 'h1', score: 2, total: 4, coins: 1, ms: 2000, asks: 3 }];
  const rows = buildReport({ players: [g('a'), g('b'), g('a')], humans });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.who).sort(), ['a', 'b', 'humans']);
  assert.equal(rows.find((r) => r.who === 'a').games, 2);
});

test('empty_inputs', () => {
  const dir = tmp();
  mkdirSync(join(dir, 'none'));
  assert.deepEqual(readRuns(join(dir, 'none')), []);
  assert.deepEqual(readHumans(join(dir, 'none')), []);
  assert.deepEqual(readHumans(join(dir, 'missing')), []);
  assert.deepEqual(buildReport({ players: [], humans: [] }), []);
  assert.equal(formatTable([]), 'No games.');
});

test('table_columns', () => {
  const players = [{ caseId: 'c1', contentHash: 'h1', model: 'm', score: 1, total: 4, coins: 0, ms: 1000 }];
  const header = formatTable(buildReport({ players, humans: [] })).split('\n')[0];
  for (const c of ['case', 'who', 'games', 'score', 'solved', 'coins', 'questions', 'time', 'tokens']) {
    assert.ok(header.includes(c), c);
  }
});

test('readRuns parses summary.jsonl', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'summary.jsonl'), jsonl([{ model: 'm', score: 1 }]));
  assert.equal(readRuns(dir).length, 1);
});

test('damaged and blank lines are skipped', () => {
  const dir = tmp();
  session(dir, 'a', { verdict: { score: 3, total: 4 }, at: '2026-01-01T00:00:00Z' });
  const f = join(dir, 'a.jsonl');
  writeFileSync(f, `\n{bad\n${readFileSync(f, 'utf8')}\n`);
  assert.equal(readHumans(dir).length, 1);
});

test('voided_session_skipped', () => {
  const dir = tmp();
  session(dir, 'a', { sessionId: 'v1', verdict: { score: 0, total: 5 }, at: '2026-01-01T00:00:00Z' });
  session(dir, 'b', { sessionId: 'p1', practice: true, verdict: { score: 2, total: 5 }, at: '2026-01-02T00:00:00Z' });
  const humans = readHumans(dir, { voids: [{ sessionId: 'v1', countInstead: 'p1' }] });
  assert.equal(humans.length, 1);
  assert.equal(humans[0].score, 2);
});

test('void_without_replacement', () => {
  const dir = tmp();
  session(dir, 'a', { sessionId: 'v1', verdict: { score: 0, total: 5 }, at: '2026-01-01T00:00:00Z' });
  assert.deepEqual(readHumans(dir, { voids: [{ sessionId: 'v1' }] }), []);
});

test('no_voids_unchanged', () => {
  const dir = tmp();
  session(dir, 'a', { sessionId: 'v1', verdict: { score: 0, total: 5 }, at: '2026-01-01T00:00:00Z' });
  session(dir, 'b', { sessionId: 'p1', practice: true, verdict: { score: 2, total: 5 }, at: '2026-01-02T00:00:00Z' });
  const humans = readHumans(dir);
  assert.equal(humans.length, 1);
  assert.equal(humans[0].score, 0);
});

test('voids_file_malformed', () => {
  const dir = tmp();
  const bad = join(dir, 'bad-voids.json');
  writeFileSync(bad, '{not json');
  const r = spawnSync(process.execPath, [new URL('../player/report.mjs', import.meta.url).pathname, '--runs', dir, '--humans', dir, '--voids', bad], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /bad-voids\.json/);
});
