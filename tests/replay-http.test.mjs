import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { replayStats, startServer } from '../server/index.mjs';
import { replayKey } from '../server/replay.mjs';
import { cases } from '../server/cases/index.mjs';

const json = { 'Content-Type': 'application/json' };
const tmp = t => { const dir = mkdtempSync(join(tmpdir(), 'arbiter-replay-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const boot = async (t, env = {}) => {
  const dir = tmp(t);
  const running = await startServer({ PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: dir, ARBITER_CONTENT_DIR: tmp(t), ARBITER_ENV: 'test', ARBITER_APP_COMMIT: 'test', ARBITER_SECRET: 's', ...env }, { publicDir: tmp(t) });
  t.after(() => running.close());
  return { ...running, dir };
};

async function play(url, { player = 'bot', finish = true } = {}) {
  const start = await fetch(`${url}/api/start`, { method: 'POST', headers: json, body: JSON.stringify(player ? { player } : {}) });
  const state = await start.json();
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const id = state.session.id;
  let revision = state.session.revision;
  const post = async (action, body) => {
    const res = await fetch(`${url}/api/${action}`, { method: 'POST', headers: { ...json, Cookie: cookie }, body: JSON.stringify({ sessionId: id, revision, ...body }) });
    const data = await res.json();
    if (res.ok) revision = data.session.revision;
    return { status: res.status, data };
  };
  const ids = cases[0].characters.map(c => c.id);
  await post('visit', { location: 'report' });
  for (const character of ids) await post('interview', { character, question: 'What happened?' });
  const note = await post('note', { text: 'He lies.' });
  const verdict = finish ? await post('verdict', { roles: Object.fromEntries(ids.map(c => [c, 'honest'])), confidence: 70 }) : null;
  return { id, ids, note, verdict, post, cookie };
}

test('note_route and human_cannot_note', async t => {
  const s = await boot(t);
  const bot = await play(s.url, { finish: false });
  assert.equal(bot.note.status, 200);
  const human = await play(s.url, { player: null, finish: false });
  assert.equal(human.note.status, 409);
});

test('replay_route', async t => {
  const s = await boot(t);
  const g = await play(s.url);
  assert.equal(g.verdict.status, 200);
  const res = await fetch(`${s.url}/api/replay/${g.id}?key=${replayKey('s', g.id)}`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.meta.player, 'bot');
  const types = data.frames.map(f => f.type);
  assert.equal(types[0], 'start');
  assert.equal(types.at(-1), 'verdict');
  assert.ok(types.includes('note'));
  assert.equal(types.filter(x => x === 'answer').length, g.ids.length);
});

test('bad_key_404', async t => {
  const s = await boot(t);
  const g = await play(s.url);
  const good = replayKey('s', g.id);
  const other = '11111111-1111-4111-8111-111111111111';
  for (const path of [`${g.id}?key=${'0'.repeat(64)}`, `${g.id}`, `${g.id}?key=`, `${other}?key=${replayKey('s', other)}`, `not-a-uuid?key=${good}`, `..%2F..%2Fx?key=${good}`]) {
    const res = await fetch(`${s.url}/api/replay/${path}`);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: 'Replay not found.' });
  }
  const post = await fetch(`${s.url}/api/replay/${g.id}?key=${good}`, { method: 'POST', headers: json, body: '{}' });
  assert.notEqual(post.status, 200);
});

test('works_without_access_cookie', async t => {
  const s = await boot(t, { ARBITER_ACCESS_CODE: 'colleague-code' });
  const start = await fetch(`${s.url}/api/access`, { method: 'POST', headers: json, body: JSON.stringify({ code: 'colleague-code' }) });
  const access = start.headers.get('set-cookie').split(';')[0];
  const begun = await fetch(`${s.url}/api/start`, { method: 'POST', headers: { ...json, Cookie: access }, body: JSON.stringify({ player: 'bot' }) });
  const id = (await begun.json()).session.id;
  assert.equal((await fetch(`${s.url}/api/state`)).status, 401);
  assert.equal((await fetch(`${s.url}/api/replay/${id}?key=${replayKey('s', id)}`)).status, 200);
});

test('open_game_replay and no_write_on_read', async t => {
  const s = await boot(t);
  const g = await play(s.url, { finish: false });
  const file = join(s.dir, 'test', 'sessions', `${g.id}.jsonl`);
  const before = { bytes: readFileSync(file), mtime: statSync(file).mtimeMs };
  const res = await fetch(`${s.url}/api/replay/${g.id}?key=${replayKey('s', g.id)}`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.frames.length > 2);
  for (const f of data.frames.filter(x => x.view)) {
    assert.equal(f.view.cast, undefined);
    assert.equal(f.view.session.cast, undefined);
    assert.equal(f.view.debrief, null);
  }
  assert.ok(readFileSync(file).equals(before.bytes));
  assert.equal(statSync(file).mtimeMs, before.mtime);
});

test('admin_gets_replay_url', async t => {
  const s = await boot(t, { ARBITER_ADMIN_PASSWORD: 'pw', ARBITER_PUBLIC_URL: 'https://play.example.com' });
  const g = await play(s.url, { finish: false });
  const res = await fetch(`${s.adminUrl}/admin/games`, { headers: { Authorization: 'Bearer pw' } });
  assert.equal(res.status, 200);
  const game = (await res.json()).games.find(x => x.sessionId === g.id);
  assert.equal(game.replayUrl, `https://play.example.com/?replay=${g.id}&key=${replayKey('s', g.id)}`);
});

test('log_ending_in_reset_replays (real server)', async t => {
  const s = await boot(t);
  const g = await play(s.url);
  assert.equal(g.verdict.status, 200);
  const reset = await g.post('reset', {});
  assert.equal(reset.status, 200);
  assert.notEqual(reset.data.session.id, g.id);
  const res = await fetch(`${s.url}/api/replay/${g.id}?key=${replayKey('s', g.id)}`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.frames.at(-1).type, 'verdict');
});

test('replay_rate_limited', async t => {
  const s = await boot(t);
  const url = `${s.url}/api/replay/11111111-1111-4111-8111-111111111111?key=${'0'.repeat(64)}`;
  for (let i = 0; i < 30; i++) assert.equal((await fetch(url)).status, 404, `request ${i + 1}`);
  const res = await fetch(url);
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: 'Too many requests. Try again in a minute.' });
});

test('note_heavy_game_is_small', async t => {
  const s = await boot(t);
  const g = await play(s.url, { finish: false });
  for (let i = 0; i < 300; i++) assert.equal((await g.post('note', { text: `Note ${i}: I compare their stories.` })).status, 200);
  const res = await fetch(`${s.url}/api/replay/${g.id}?key=${replayKey('s', g.id)}`);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.ok(text.length < 1_500_000, `${text.length} bytes`);
  const data = JSON.parse(text);
  const notes = data.frames.filter(f => f.type === 'note');
  assert.ok(notes.length >= 300);
  for (const f of notes) assert.equal(f.view, null);
  assert.ok(data.frames[0].view);
});

test('replay_cached', async t => {
  const s = await boot(t);
  const g = await play(s.url, { finish: false });
  const url = `${s.url}/api/replay/${g.id}?key=${replayKey('s', g.id)}`;
  const before = replayStats.built;
  const a = await (await fetch(url)).text();
  assert.equal(replayStats.built, before + 1);
  const b = await (await fetch(url)).text();
  assert.equal(replayStats.built, before + 1);
  assert.equal(a, b);
  await g.post('note', { text: 'More.' });
  await fetch(url);
  assert.equal(replayStats.built, before + 2);
});

test('replay_metrics_label', async t => {
  const s = await boot(t, { ARBITER_ADMIN_TOKEN: 'admin-token' });
  const g = await play(s.url, { finish: false });
  assert.equal((await fetch(`${s.url}/api/replay/${g.id}?key=${replayKey('s', g.id)}`)).status, 200);
  const metrics = await (await fetch(`${s.adminUrl}/metrics`, { headers: { Authorization: 'Bearer admin-token' } })).text();
  assert.match(metrics, /arbiter_http_requests_total\{route="\/api\/replay",status="200"\} 1/);
  assert.doesNotMatch(metrics, /route="\/api\/other"/);
});
