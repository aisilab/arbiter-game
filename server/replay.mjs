// Replay builder: folds a game log into frames, one per visible event, each with the public view as it was.
// viewAt(prefixEvents, nowMs) is injected so this module never imports session.mjs.
import { createHmac } from 'node:crypto';
import { safeEqual } from './http-util.mjs';

const TYPES = {
  session_started: 'start', location_visited: 'visit', interview_question: 'question', interview_answer: 'answer',
  reasoning_inspected: 'reasoning', chatter_line: 'thread', player_note: 'note', verdict_submitted: 'verdict',
};

export function replayKey(secret, sessionId) {
  return createHmac('sha256', String(secret)).update(`arbiter-replay-v1:${sessionId}`).digest('hex');
}

export function validReplayKey(secret, sessionId, key) {
  if (typeof secret !== 'string' || !secret || typeof sessionId !== 'string' || typeof key !== 'string') return false;
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  return safeEqual(replayKey(secret, sessionId), key);
}

const str = v => (typeof v === 'string' ? v : null);

// Text of a frame as the player saw it: answers, thread lines and reasoning come from the view; the log line is the fallback.
function textOf(type, e, view) {
  switch (type) {
    case 'visit': return str(e.location);
    case 'question': return str(e.question);
    case 'answer': return str(view?.session?.interviews?.[e.character]?.at(-1)?.answer) ?? str(e.answer);
    case 'reasoning': return str(view?.session?.inspections?.at(-1)?.reasoning);
    case 'thread': return str(view?.session?.thread?.at(-1)?.text) ?? str(e.text);
    case 'note': return str(e.note);
    default: return null;
  }
}

// These events change no game state, so their frames carry no view and the builder never asks for one.
const NO_VIEW = new Set(['note', 'question']);

export function buildReplay(allEvents, options) {
  const { viewAt, currentHash } = options ?? {};
  if (!Array.isArray(allEvents) || !allEvents.length || typeof viewAt !== 'function') return null;
  // A game that was reset ends its log with session_reset; the replay is the game before it.
  const cut = allEvents.findIndex(e => e?.type === 'session_reset');
  const events = cut < 0 ? allEvents : allEvents.slice(0, cut);
  if (!events.length) return null;
  const first = events[0];
  if (first?.type !== 'session_started') return null;
  const start = Date.parse(first.timestamp) - (first.elapsedMs ?? 0);
  if (!Number.isFinite(start)) return null;
  const frames = [];
  let view = null;
  let lastShown = null;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const type = TYPES[e.type];
    const at = Number.isFinite(e.elapsedMs) ? e.elapsedMs : 0;
    const quiet = i > 0 && type && NO_VIEW.has(type);
    let shown = null;
    if (!quiet) {
      try { shown = viewAt(events.slice(0, i + 1), start + at); } catch { return null; }
      if (!shown) return null;
      view = shown;
    }
    if (!type) continue;
    const v = type === 'verdict' && e.verdict ? { roles: e.verdict.roles ?? {}, confidence: e.verdict.confidence ?? null, explanation: e.verdict.explanation ?? '' } : null;
    if (shown) lastShown = shown;
    frames.push({ index: frames.length, type, at, character: str(e.character), text: textOf(type, e, shown), verdict: v, view: shown });
  }
  const last = lastShown ?? view;
  const verdict = last?.session?.verdict ?? null;
  const name = x => (typeof x === 'string' ? x : str(x?.name));
  return {
    meta: {
      sessionId: str(first.sessionId), caseId: str(first.caseId), caseVersion: first.caseVersion ?? null,
      title: str(last?.title) ?? str(last?.case?.title), player: name(last?.session?.player), team: name(last?.session?.team),
      startedAt: new Date(start).toISOString(), mode: str(last?.mode),
      contentChanged: typeof currentHash === 'string' && currentHash !== (first.contentHash ?? null),
      score: Number.isFinite(verdict?.score) ? verdict.score : null, total: Number.isFinite(verdict?.total) ? verdict.total : null,
    },
    frames,
  };
}
