import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as games from '../server/admin/games.js';
import * as log from '../server/admin/log.js';

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.listeners = {}; this._text = ''; this.className = ''; this.value = ''; this.hidden = false; this.attrs = {}; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  append(...n) { for (const c of n) if (typeof c === 'string') this._text += c; else this.children.push(c); }
  appendChild(c) { this.children.push(c); return c; }
  prepend(c) { this.children.unshift(c); }
  replaceChildren(...n) { this._text = ''; this.children = []; this.append(...n); }
  get lastChild() { return this.children.at(-1) ?? null; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  fire(t) { return Promise.all((this.listeners[t] || []).map((f) => f({ target: this, preventDefault() {} }))); }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) c.find(pred, out); return out; }
}
const doc = { createElement: (t) => new El(t), addEventListener() {} };
const mk = () => { const r = new El('div'); r.ownerDocument = doc; return r; };
const game = (x = {}) => ({ sessionId: 'a1b2c3', caseId: 'banana-mystery', player: null, team: 'Reds', startedAt: '2026-11-30T16:09:43.000Z', status: 'closed', score: 3, total: 4, coins: 2, seconds: 125, replayUrl: null, ...x });
const cell = (root, name) => root.find((e) => e.dataset.cell === name)[0];

test('row_fields', () => {
  const r = games.gameRow(game());
  assert.deepEqual([r.caseId, r.who, r.result, r.coins, r.time], ['banana-mystery', 'Reds', '3/4', '2', '2:05']);
  const open = games.gameRow(game({ score: null, total: null, team: null }));
  assert.equal(open.who, '-');
  assert.equal(open.result, 'open');
});

test('player_badge', () => {
  assert.equal(games.gameRow(game({ player: 'sdu-glm' })).ai, true);
  assert.equal(games.gameRow(game()).ai, false);
  assert.equal(games.gameRow(game({ player: 'sdu-glm' })).who, 'sdu-glm');
  const root = mk();
  games.renderGames(root, [game({ player: 'sdu-glm' })], { openPanel() {} });
  assert.equal(cell(root, 'badge').textContent, 'AI');
});

test('no_link_without_url', () => {
  const root = mk();
  games.renderGames(root, [game(), game({ replayUrl: 'javascript:alert(1)' })], { openPanel() {} });
  assert.equal(root.find((e) => e.tag === 'a').length, 0);
});

test('watch_link', () => {
  const root = mk();
  games.renderGames(root, [game({ replayUrl: 'https://x.test/?replay=a&key=k' })], { openPanel() {} });
  const a = root.find((e) => e.tag === 'a')[0];
  assert.equal(a.href, 'https://x.test/?replay=a&key=k');
  assert.equal(a.target, '_blank');
  assert.equal(a.attrs.rel, 'noopener');
  assert.equal(a.textContent, 'Watch replay');
});

test('transcript_action', async () => {
  const root = mk(); const opened = [];
  games.renderGames(root, [game()], { openPanel: (id) => opened.push(id) });
  const b = root.find((e) => e.tag === 'button' && e.textContent === 'Transcript')[0];
  await b.fire('click');
  assert.deepEqual(opened, ['a1b2c3']);
});

test('text_content_only', () => {
  const root = mk();
  games.renderGames(root, [game({ team: '<b>x</b>' })], { openPanel() {} });
  assert.equal(cell(root, 'who').textContent, '<b>x</b>');
  assert.equal(root.find((e) => e.tag === 'b').length, 0);
});

test('loads_games', async () => {
  const root = mk(); const calls = [];
  const g = games.createGames(root, { api: async (p) => { calls.push(p); return { games: [game(), game({ sessionId: 'z' })] }; }, openPanel() {} });
  await g.load(); await g.load();
  assert.deepEqual(calls, ['/admin/games']);
  assert.equal(root.find((e) => e.dataset.game !== undefined).length, 2);
  const bad = mk();
  const g2 = games.createGames(bad, { api: async () => { throw new Error('HTTP 500'); }, openPanel() {} });
  await g2.load();
  assert.match(bad.textContent, /HTTP 500/);
});

test('note_in_panel', async () => {
  const root = mk(); const panel = mk();
  const l = log.createLog(root, { api: async () => ({ rows: [{ kind: 'note', character: null, text: 'Pip lied about the fruit', elapsedMs: 5000 }] }), panel });
  await l.openPanel('s1');
  assert.match(panel.textContent, /Pip lied about the fruit/);
});
