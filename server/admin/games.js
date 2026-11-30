// Games list: one row per recorded game. Text only via textContent; the replay link must be http(s).
import { el as mk, mmss, isNum } from './dom.js';

const isUrl = (u) => typeof u === 'string' && /^https?:\/\//.test(u);

/** The plain values of one row. */
export function gameRow(g) {
  const ai = typeof g.player === 'string' && g.player !== '';
  const name = ai ? g.player : (typeof g.team === 'string' && g.team ? g.team : '-');
  return {
    sessionId: g.sessionId,
    caseId: String(g.caseId ?? ''),
    who: name,
    ai,
    result: isNum(g.score) && isNum(g.total) ? `${g.score}/${g.total}` : 'open',
    coins: String(isNum(g.coins) ? g.coins : 0),
    time: mmss((isNum(g.seconds) ? g.seconds : 0) * 1000),
    replayUrl: isUrl(g.replayUrl) ? g.replayUrl : null,
  };
}

export function renderGames(root, games, { openPanel }) {
  const doc = root.ownerDocument;
  const el = (tag, cls, text) => mk(doc, tag, cls, { text });
  const cellOf = (name, text) => { const c = el('span', `games-${name}`, text); c.dataset.cell = name; return c; };
  const rows = games.map((g) => {
    const r = gameRow(g);
    const e = el('div', 'games-row');
    e.dataset.game = String(r.sessionId);
    e.append(cellOf('case', r.caseId), cellOf('who', r.who));
    if (r.ai) e.append(cellOf('badge', 'AI'));
    e.append(cellOf('result', r.result), cellOf('coins', r.coins), cellOf('time', r.time));
    const t = el('button', 'games-transcript', 'Transcript');
    t.type = 'button';
    t.addEventListener('click', () => openPanel(r.sessionId));
    e.append(t);
    if (r.replayUrl) {
      const a = el('a', 'games-watch', 'Watch replay');
      a.href = r.replayUrl;
      a.target = '_blank';
      a.setAttribute('rel', 'noopener');
      e.append(a);
    }
    return e;
  });
  root.replaceChildren(...(rows.length ? rows : [el('p', 'muted', 'No games yet.')]));
}

export function createGames(root, { api, openPanel }) {
  const doc = root.ownerDocument;
  let loaded = false;
  async function fetchNow() {
    try {
      const data = await api('/admin/games');
      renderGames(root, Array.isArray(data && data.games) ? data.games : [], { openPanel });
    } catch (err) {
      root.replaceChildren(mk(doc, 'p', 'panel-error', { text: `Could not load games: ${String((err && err.message) || err)}` }));
    }
  }
  return {
    async load() { if (loaded) return; loaded = true; await fetchNow(); },
    refresh: fetchNow,
  };
}
