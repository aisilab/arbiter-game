import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listGames } from '../server/monitor-sources.mjs';
import { createMonitor } from '../server/monitor.mjs';
import { createAdmin } from '../server/admin.mjs';

const ID = n => `0000000${n}-0000-4000-8000-000000000000`;
const write = (dir, id, events, raw) => writeFileSync(join(dir, `${id}.jsonl`), raw ?? events.map(e => JSON.stringify(e)).join('\n') + '\n');
const start = (id, ts, extra = {}) => ({ type: 'session_started', sessionId: id, caseId: 'banana-mystery', timestamp: ts, elapsedMs: 0, ...extra });
const verdict = (id, ts, ms) => ({ type: 'verdict_submitted', sessionId: id, timestamp: ts, elapsedMs: ms, verdict: { score: 4, total: 4 }, coins: { spent: 4, budget: 10 } });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'games-'));
  write(dir, ID(1), [start(ID(1), '2026-11-30T16:09:43.000Z', { player: 'sdu-glm' }), verdict(ID(1), '2026-11-30T16:09:54.000Z', 11000)]);
  write(dir, ID(2), [start(ID(2), '2026-11-30T17:00:00.000Z', { team: { id: 't', name: 'Red' } }), { type: 'location_visited', sessionId: ID(2), timestamp: '2026-11-30T17:00:05.000Z', elapsedMs: 5000 }]);
  write(dir, ID(3), null, '{broken\n{"type":"session_started"}\n');
  return dir;
}

test('listGames example line', () => {
  const dir = fixture();
  const g = listGames(dir, { limit: 5 }).find(x => x.sessionId === ID(1));
  assert.deepEqual(g, { sessionId: ID(1), caseId: 'banana-mystery', player: 'sdu-glm', team: null, startedAt: '2026-11-30T16:09:43.000Z', status: 'closed', score: 4, total: 4, coins: 4, seconds: 11, replayUrl: null });
});

test('empty and missing dir give []', () => {
  assert.deepEqual(listGames(mkdtempSync(join(tmpdir(), 'games-'))), []);
  assert.deepEqual(listGames(join(tmpdir(), 'no-such-dir-xyz')), []);
});

test('newest_first, open_game, team_name, damaged_log_skipped', () => {
  const games = listGames(fixture());
  assert.deepEqual(games.map(g => g.sessionId), [ID(2), ID(1)]);
  assert.equal(games[0].status, 'active');
  assert.equal(games[0].score, null);
  assert.equal(games[0].total, null);
  assert.equal(games[0].team, 'Red');
  assert.equal(games[0].player, null);
});

test('replay_url_from_option', () => {
  const games = listGames(fixture(), { replayUrl: id => 'u/' + id });
  assert.equal(games[0].replayUrl, 'u/' + ID(2));
});

test('limit_clamped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'games-'));
  for (let i = 0; i < 60; i++) {
    const id = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    write(dir, id, [start(id, new Date(Date.UTC(2026, 10, 30, 0, i)).toISOString())]);
  }
  assert.equal(listGames(dir).length, 50);
  assert.equal(listGames(dir, { limit: 3 }).length, 3);
  assert.equal(listGames(dir, { limit: 1000 }).length, 60);
  for (const bad of [0, -2, 'x', NaN, 1.5, null]) assert.equal(listGames(dir, { limit: bad }).length, 50, String(bad));
});

test('note_row', () => {
  const e = { type: 'player_note', eventId: 'n1', sessionId: ID(1), timestamp: '2026-11-30T16:09:50.000Z', note: 'Suspicious.' };
  const m = createMonitor({ roundStats: { reset() {} }, windows: {}, presence: {}, readSession: () => [e] });
  const rows = m.session(ID(1));
  assert.equal(rows[0].kind, 'note');
  assert.equal(rows[0].text, 'Suspicious.');
});

async function boot(dataDir, monitor) {
  const srv = createAdmin({ token: 't', dataDir, monitor, replayUrl: id => 'r/' + id, investigations: { stats: () => ({}) }, registry: { render: () => '' } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, close: () => { srv.close(); srv.closeAllConnections(); } };
}

test('route_games and auth_required', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'games-data-'));
  mkdirSync(join(dataDir, 'sessions'));
  const dir = join(dataDir, 'sessions');
  write(dir, ID(1), [start(ID(1), '2026-11-30T16:00:00.000Z')]);
  write(dir, ID(2), [start(ID(2), '2026-11-30T17:00:00.000Z')]);
  write(dir, ID(4), [start(ID(4), '2026-11-30T18:00:00.000Z')]);
  const a = await boot(dataDir, null);
  try {
    assert.equal((await fetch(`${a.base}/admin/games?limit=2`)).status, 401);
    const r = await fetch(`${a.base}/admin/games?limit=2`, { headers: { authorization: 'Bearer t' } });
    assert.equal(r.status, 200);
    const { games } = await r.json();
    assert.deepEqual(games.map(g => g.sessionId), [ID(4), ID(2)]);
    assert.equal(games[0].replayUrl, 'r/' + ID(4));
    const bad = await (await fetch(`${a.base}/admin/games?limit=zzz`, { headers: { authorization: 'Bearer t' } })).json();
    assert.equal(bad.games.length, 3);
  } finally { a.close(); }
});

test('GET /admin/sessions/<id> returns note rows', async () => {
  const e = { type: 'player_note', eventId: 'n1', sessionId: ID(1), timestamp: '2026-11-30T16:09:50.000Z', note: 'Hmm.' };
  const monitor = createMonitor({ roundStats: { reset() {} }, windows: {}, presence: {}, readSession: () => [e] });
  const a = await boot(mkdtempSync(join(tmpdir(), 'games-data-')), monitor);
  try {
    const r = await fetch(`${a.base}/admin/sessions/${ID(1)}`, { headers: { authorization: 'Bearer t' } });
    const body = await r.json();
    assert.equal(body.rows[0].kind, 'note');
    assert.equal(body.rows[0].text, 'Hmm.');
  } finally { a.close(); }
});

test('list_is_bounded_to_newest_files', async () => {
  const { utimesSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'games-'));
  for (let i = 0; i < 6; i++) {
    const id = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    write(dir, id, [start(id, new Date(Date.UTC(2026, 10, 30, 10 - i)).toISOString())]);
    const t = new Date(2026, 10, 30, 1, i);
    utimesSync(join(dir, `${id}.jsonl`), t, t);
  }
  const ids = listGames(dir, { limit: 2 }).map(g => g.sessionId).sort();
  assert.deepEqual(ids, ['00000004-0000-4000-8000-000000000000', '00000005-0000-4000-8000-000000000000']);
});
