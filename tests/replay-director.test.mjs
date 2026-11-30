import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReplayParams, planBeats, createDirector } from '../client/replay.ts';

const view = (n, extra = {}) => ({ n, ...extra });
const mk = (type, extra = {}) => ({ index: 0, type, at: 0, character: null, text: null, verdict: null, view: view(0), ...extra });
const frames = () => [
  mk('start'),
  mk('visit', { text: 'sam', character: 'sam' }),
  mk('question', { character: 'sam', text: 'Where were you?' }),
  mk('answer', { character: 'sam', text: 'Home.' }),
  mk('note', { text: 'He lies.' }),
  mk('verdict', { verdict: { roles: {}, confidence: 1, explanation: '' }, view: view(5, { debrief: { title: 'x' } }) }),
].map((f, i) => ({ ...f, index: i, view: { ...f.view, n: i, ...(f.type === 'verdict' ? { debrief: { title: 'x' } } : {}) } }));
const data = () => ({ meta: {}, frames: frames() });

test('parse params', () => {
  assert.deepEqual(parseReplayParams('?replay=a1&key=ab&chrome=0&autoplay=1&speed=2'),
    { id: 'a1', key: 'ab', chrome: false, autoplay: true, speed: 2 });
  assert.equal(parseReplayParams('?case=x'), null);
  assert.equal(parseReplayParams('?replay=a1'), null);
  const d = parseReplayParams('?replay=a1&key=ab');
  assert.deepEqual(d, { id: 'a1', key: 'ab', chrome: true, autoplay: false, speed: 1 });
});

test('speed_clamped', () => {
  assert.equal(parseReplayParams('?replay=a&key=b&speed=abc').speed, 1);
  assert.equal(parseReplayParams('?replay=a&key=b&speed=9').speed, 4);
  assert.equal(parseReplayParams('?replay=a&key=b&speed=0').speed, 0.5);
  const d = createDirector({ data: data(), show() {} });
  d.setSpeed(9);
  assert.equal(d.state().speed, 4);
  d.setSpeed(0);
  assert.equal(d.state().speed, 0.5);
});

test('beat kinds', () => {
  assert.deepEqual(planBeats(frames()).map(b => b.kind),
    ['briefing', 'walk', 'question', 'answer', 'note', 'verdict', 'debrief']);
});

test('visit_kinds', () => {
  const f = [mk('start'), mk('visit', { text: 'evidence:e1' }), mk('visit', { text: 'report' }), mk('visit', { text: 'briefing' }), mk('visit', { text: 'sam' })]
    .map((x, i) => ({ ...x, index: i }));
  const b = planBeats(f);
  assert.deepEqual(b.map(x => x.kind), ['briefing', 'evidence', 'walk']);
  assert.equal(b[2].character, 'sam');
});

test('debrief_beat only with debrief', () => {
  const f = frames();
  f[5].view = { n: 5 };
  assert.equal(planBeats(f).at(-1).kind, 'verdict');
});

test('hold_ms', () => {
  const long = Array.from({ length: 500 }, () => 'w').join(' ');
  const f = [mk('start'), mk('visit', { text: 'sam' }), mk('answer', { text: 'one two' }), mk('note', { text: long }), mk('verdict')]
    .map((x, i) => ({ ...x, index: i, view: { n: i, debrief: {} } }));
  const b = planBeats(f);
  assert.deepEqual(b.map(x => x.holdMs), [2500, 400, 1500 + 120, 8000, 3000, 6000]);
  const mid = planBeats([mk('start'), mk('answer', { text: Array.from({ length: 50 }, () => 'w').join(' ') })]);
  assert.equal(mid[1].holdMs, 4500);
});

test('initial state', () => {
  assert.deepEqual(createDirector({ data: data(), show() {} }).state(), { index: -1, total: 7, playing: false, done: false, speed: 1 });
});

test('play_runs_all', async () => {
  const shown = []; const waits = [];
  const d = createDirector({ data: data(), speed: 2, show: (b, v, i) => { shown.push([b.kind, v.n, i]); }, wait: ms => { waits.push(ms); return Promise.resolve(); } });
  await d.play();
  assert.deepEqual(shown.map(s => s[0]), ['briefing', 'walk', 'question', 'answer', 'note', 'verdict', 'debrief']);
  assert.ok(shown.every(s => s[2] === false));
  assert.equal(shown[2][1], 2);
  assert.equal(waits[0], 1250);
  assert.equal(waits.length, 7);
  assert.deepEqual(d.state(), { index: 6, total: 7, playing: false, done: true, speed: 2 });
});

test('pause_mid_wait', async () => {
  const shown = []; let release;
  const d = createDirector({ data: data(), show: b => { shown.push(b.kind); }, wait: () => new Promise(r => { release = r; }) });
  const p = d.play();
  await Promise.resolve();
  assert.equal(shown.length, 1);
  d.pause();
  release();
  await p;
  assert.equal(shown.length, 1);
  assert.equal(d.state().playing, false);
  const p2 = d.play();
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(shown, ['briefing', 'walk']);
  d.pause(); release(); await p2;
});

test('step_and_seek, seek_shows_instant', () => {
  const shown = [];
  const d = createDirector({ data: data(), show: (b, v, i) => { shown.push([b.kind, i]); } });
  d.step(1);
  assert.equal(d.state().index, 0);
  d.seek(3);
  assert.equal(d.state().index, 3);
  d.step(-1);
  assert.equal(d.state().index, 2);
  assert.deepEqual(shown, [['briefing', true], ['answer', true], ['question', true]]);
  d.seek(99);
  assert.equal(d.state().index, 6);
  d.seek(-5);
  assert.equal(d.state().index, 0);
});

test('on_change', () => {
  const d = createDirector({ data: data(), show() {} });
  const seen = [];
  const off = d.onChange(s => seen.push(s.index));
  d.step(1);
  d.step(1);
  off();
  d.step(1);
  assert.deepEqual(seen, [0, 1]);
});

test('play_twice_no_double_advance', async () => {
  const shown = [];
  let release;
  const d = createDirector({ data: data(), show: b => { shown.push(b.kind); }, wait: () => new Promise(r => { release = r; }) });
  const a = d.play();
  const b = d.play();
  assert.equal(a, b);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(shown, ['briefing']);
  d.pause();
  release();
  await a;
  assert.deepEqual(shown, ['briefing']);
});

test('async show rejection in seek is handled, NaN seek clamps', () => {
  const d = createDirector({ data: data(), show: () => Promise.reject(new Error('x')) });
  d.seek(NaN);
  assert.equal(d.state().index, 0);
});

test('show_error_stops', async () => {
  let n = 0;
  const d = createDirector({ data: data(), show: () => { if (++n === 3) throw new Error('boom'); }, wait: () => Promise.resolve() });
  await d.play();
  assert.equal(d.state().playing, false);
  assert.equal(d.state().done, false);
  assert.equal(d.state().index, 2);
});

test('null_view_uses_previous', async () => {
  const f = frames();
  f[2] = { ...f[2], view: null };
  f[4] = { ...f[4], view: null };
  const shown = [];
  const d = createDirector({ data: { meta: {}, frames: f }, show: (beat, v) => { shown.push([beat.kind, v]); }, wait: async () => {} });
  await d.play();
  assert.deepEqual(shown.map(([k, v]) => [k, v.n]), [['briefing', 0], ['walk', 1], ['question', 1], ['answer', 3], ['note', 3], ['verdict', 5], ['debrief', 5]]);
  d.seek(2);
  assert.equal(shown.at(-1)[1].n, 1);
});
