import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { replayBarMarkup, noteMarkup, bindReplayBar } from '../client/replay-ui.ts';

const hud = JSON.parse(readFileSync(new URL('../client/text/hud.json', import.meta.url), 'utf8'));
const meta = { title: 'T', player: 'glm', contentChanged: false };
const st = (o = {}) => ({ index: 2, total: 7, playing: true, done: false, speed: 1, ...o });

test('bar_buttons', () => {
  const on = replayBarMarkup(st(), meta);
  assert.ok(on.includes('data-replay-act="pause"'));
  assert.ok(!on.includes('data-replay-act="play"'));
  assert.ok(replayBarMarkup(st({ playing: false }), meta).includes('data-replay-act="play"'));
  for (const a of ['prev', 'next']) assert.ok(on.includes(`data-replay-act="${a}"`));
  for (const v of ['0.5', '1', '2', '4']) assert.ok(on.includes(`value="${v}"`));
  assert.match(on, /<input[^>]*type="range"[^>]*min="0"[^>]*max="6"[^>]*value="2"/);
});

test('shows_title_and_player', () => {
  const m = replayBarMarkup(st(), meta);
  assert.ok(m.includes('>T<'));
  assert.ok(m.includes('Played by glm'));
});

test('content_changed_chip', () => {
  assert.ok(!replayBarMarkup(st(), meta).includes(hud['hud.replay.contentChanged']));
  assert.ok(replayBarMarkup(st(), { ...meta, contentChanged: true }).includes(hud['hud.replay.contentChanged']));
});

test('done_state', () => {
  const m = replayBarMarkup(st({ done: true, playing: false }), meta);
  assert.ok(m.includes('data-replay-act="again"'));
  assert.ok(m.includes('Replay again'));
});

test('escapes_html', () => {
  const m = replayBarMarkup(st(), { title: '<script>x</script>', player: '<script>y</script>', contentChanged: false });
  assert.ok(!m.includes('<script>'));
  assert.ok(!noteMarkup('<script>p</script>', '<script>n</script>').includes('<script>'));
});

test('note_caption', () => {
  const m = noteMarkup('glm', 'I ask Momo.');
  assert.ok(m.includes('glm thinks'));
  assert.ok(m.includes('I ask Momo.'));
});

test('bind_actions', () => {
  const calls = [];
  const director = {
    play: () => calls.push('play'),
    pause: () => calls.push('pause'),
    step: (n) => calls.push(`step${n}`),
    seek: (n) => calls.push(`seek${n}`),
    setSpeed: (n) => calls.push(`speed${n}`),
    state: () => st(),
    onChange: () => () => {},
  };
  const ls = {};
  const host = {
    addEventListener: (n, f) => { ls[n] = f; },
    removeEventListener: (n, f) => { if (ls[n] === f) delete ls[n]; },
    querySelector: () => null,
  };
  const ev = (act, value) => ({ target: { dataset: { replayAct: act }, value, closest() { return this; } } });
  const stop = bindReplayBar(host, director);
  for (const a of ['play', 'pause', 'next', 'prev']) ls.click(ev(a));
  ls.input(ev('seek', '4'));
  ls.change(ev('speed', '2'));
  assert.deepEqual(calls, ['play', 'pause', 'step1', 'step-1', 'seek4', 'speed2']);
  stop();
  assert.equal(Object.keys(ls).length, 0);
});

test('text_keys_exist', () => {
  const src = readFileSync(new URL('../client/replay-ui.ts', import.meta.url), 'utf8');
  const keys = [...src.matchAll(/'(hud\.replay\.\w+)'/g)].map(m => m[1]);
  assert.ok(keys.length >= 8);
  for (const k of keys) assert.ok(k in hud, k);
});

test('bar_keeps_focus_after_rebuild', () => {
  let focused = null;
  const doc = { activeElement: { dataset: { replayAct: 'next' } } };
  const host = { ownerDocument: doc, innerHTML: '', contains: el => el === doc.activeElement, addEventListener() {}, removeEventListener() {}, querySelector(sel) { return sel.includes('"next"') ? { focus() { focused = 'next'; } } : null; } };
  let listener;
  bindReplayBar(host, { play() {}, pause() {}, step() {}, seek() {}, setSpeed() {}, state: () => st(), onChange(l) { listener = l; }, meta });
  focused = null;
  listener(st());
  assert.equal(focused, 'next');
});
