import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { buildReport, formatChecks, formatTable, readHumans, readRuns } from '../player/report.mjs';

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

// Checks from a list of scores (null = no answer); the last one is the submission unless the game was closed by the clock.
const checksOf = (scores, { total = 4, submitted = true } = {}) =>
  scores.map((score, step) => ({ t: 'check', step, score, total, usage: { input: 10, output: 5 }, ...(submitted && step === scores.length - 1 ? { final: true, usage: null } : {}) }));
const checkedGame = (scores, options = {}) => ({ caseId: 'c1', contentHash: 'h1', model: 'm', score: options.submitted === false ? 0 : scores.at(-1), total: 4, coins: 0, ms: 1000, checks: checksOf(scores, options) });

test('checks: a finished game keeps its last score in later turns', () => {
  const [row] = buildReport({ players: [checkedGame([1, 4, 4]), checkedGame([1, 2, 2, 3, 2])] });
  assert.deepEqual(row.checks.curve, [
    { turn: 0, score: 1, games: 2 }, { turn: 1, score: 3, games: 2 }, { turn: 2, score: 3, games: 2 }, { turn: 3, score: 3.5, games: 2 }, { turn: 4, score: 3, games: 2 },
  ]);
  assert.deepEqual(row.checks.submitted, { score: 3, games: 2 });
  assert.equal(row.checks.games, 2);
});

test('checks: first right, settled, extra turns and lost', () => {
  const one = (scores, options) => { const c = buildReport({ players: [checkedGame(scores, options)] })[0].checks; return [c.firstRight, c.settled, c.extraTurns, c.lost].map((x) => x?.median !== undefined ? x.median : x); };
  assert.deepEqual(one([1, 4, 4, 4, 4]), [1, 1, 2, 0]); // knew after turn 1, played turns 2 and 3, submitted on turn 4
  assert.deepEqual(one([1, 4, 2, 4, 4]), [1, 3, 0, 0]); // changed its mind once
  assert.deepEqual(one([1, 2, 4]), [2, 2, 0, 0]); // only the submission was right
  assert.deepEqual(one([1, 4, 3]), [1, null, null, 1]); // right, then submitted a wrong verdict
  assert.deepEqual(one([1, 2, 3]), [null, null, null, 0]);
  assert.deepEqual(one([1, 4, 4], { submitted: false }), [1, 1, null, 1]); // the clock closed it before the model submitted
  const bare = { ...checkedGame([1, 4, 4], { submitted: false }), score: null, total: null };
  assert.equal(buildReport({ players: [bare] })[0].checks.lost, 1); // judged from the checks, not from the summary row
});

test('checks: a turn without an answer keeps the score before it and is counted', () => {
  const [row] = buildReport({ players: [checkedGame([null, 2, null, 4])] });
  assert.deepEqual(row.checks.curve, [{ turn: 0, score: null, games: 0 }, { turn: 1, score: 2, games: 1 }, { turn: 2, score: 2, games: 1 }, { turn: 3, score: 4, games: 1 }]);
  assert.equal(row.checks.noAnswer, 2);
  assert.equal(row.checks.asked, 3);
  assert.equal(row.checks.meanTokens, 45);
});

test('checks: the table shows only rows with checks; runs without checks look as before', () => {
  const plain = { caseId: 'c0', contentHash: 'h0', model: 'm', score: 1, total: 4, coins: 0, ms: 1000 };
  const before = buildReport({ players: [plain] });
  assert.equal('checks' in before[0], false);
  assert.equal(formatChecks(before), '');
  const table = formatChecks(buildReport({ players: [plain, checkedGame([1, 4, 4, 4]), { ...checkedGame([1]), checks: undefined }] })).split('\n');
  assert.equal(table.length, 2);
  assert.match(table[0], /^case +who +checked +turn 0 +1 +2 +3 +submitted +first right +settled +extra turns +right, then lost +no answer$/);
  assert.match(table[1], /^c1@h1 +m +1\/2 +1\/4 +4\/4 +4\/4 +4\/4 +4\/4 \(1\/1\) +1 \(1\/1\) +1 \(1\/1\) +1 +0 +0$/);
});

test('checks: the table says when a score does not cover every checked game', () => {
  const table = formatChecks(buildReport({ players: [checkedGame([null, 4, 4]), checkedGame([1, 1], { submitted: false })] })).split('\n');
  assert.match(table[1], /^c1@h1 +m +2\/2 +1\/4 \(1\/2\) +2\.5\/4 +2\.5\/4 +4\/4 \(1\/2\) /);
});

test('checks: a game whose checks were never asked does not count as checked', () => {
  const asked = checkedGame([1, 4, 4, 4]);
  const open = { ...asked, checks: asked.checks.map((c) => (c.final ? c : { ...c, score: null, open: true })) };
  const [row] = buildReport({ players: [asked, open, open] });
  assert.equal(row.games, 3);
  assert.deepEqual(row.checks, buildReport({ players: [asked] })[0].checks);
  assert.equal('checks' in buildReport({ players: [open] })[0], false);
});

test('readRuns attaches the checks file of a game', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'summary.jsonl'), jsonl([{ sessionId: 's1', model: 'm' }, { sessionId: 's2', model: 'm' }, { sessionId: null, model: 'm' }]));
  writeFileSync(join(dir, 's1.checks.jsonl'), jsonl(checksOf([1, 4])));
  assert.deepEqual(readRuns(dir).map((r) => r.checks?.length), [2, undefined, undefined]);
});
