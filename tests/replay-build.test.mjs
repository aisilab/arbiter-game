import test from 'node:test';
import assert from 'node:assert/strict';
import { replayKey, validReplayKey, buildReplay } from '../server/replay.mjs';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const ev = (type, elapsedMs, extra = {}) => ({ type, sessionId: 'a1', elapsedMs, timestamp: new Date(T0 + elapsedMs).toISOString(), contentHash: 'h1', ...extra });
const events = [
  ev('session_started', 0, { cast: { SECRETCAST: 1 }, player: 'bot', team: { id: 't', name: 'Red' }, hidden: 'SECRETHIDDEN' }),
  ev('briefing_viewed', 10),
  ev('location_visited', 100, { location: 'sam' }),
  ev('interview_question', 200, { character: 'sam', question: 'Where?' }),
  ev('interview_answer', 300, { character: 'sam', question: 'Where?', answer: 'Home.', hidden: 'SECRETHIDDEN' }),
  ev('reasoning_inspected', 350, { character: 'sam', reasoning: 'RAWREASON' }),
  ev('player_note', 400, { note: 'He lies.' }),
  ev('verdict_submitted', 500, { verdict: { roles: { sam: 'x' }, confidence: 80, explanation: 'because', truth: 'SECRETTRUTH', score: 1, total: 2 } }),
  ev('debrief_viewed', 600),
];
const viewAt = (prefix, now) => {
  const last = prefix.at(-1);
  return {
    n: prefix.length, now, title: 'Case T', mode: 'live',
    session: {
      startedAt: new Date(T0).toISOString(),
      inspections: last.type === 'reasoning_inspected' ? [{ reasoning: 'SEEN' }] : [],
      player: 'bot', team: { name: 'Red' },
      verdict: last.type === 'verdict_submitted' ? { score: 1, total: 2 } : null,
    },
  };
};

test('frame_types', () => {
  assert.deepEqual(buildReplay(events, { viewAt }).frames.map(f => f.type),
    ['start', 'visit', 'question', 'answer', 'reasoning', 'note', 'verdict']);
});

test('frame_fields', () => {
  const r = buildReplay(events, { viewAt });
  const f = r.frames[3];
  assert.equal(f.character, 'sam');
  assert.equal(f.text, 'Home.');
  assert.equal(f.at, 300);
  assert.equal(f.index, 3);
  assert.deepEqual(f.view, viewAt(events.slice(0, 5), T0 + 300));
  assert.equal(r.frames[0].text, null);
  assert.equal(r.frames[1].text, 'sam');
});

test('note_text and verdict_frame', () => {
  const r = buildReplay(events, { viewAt });
  assert.equal(r.frames[5].text, 'He lies.');
  assert.deepEqual(r.frames[6].verdict, { roles: { sam: 'x' }, confidence: 80, explanation: 'because' });
  assert.equal(r.frames[6].text, null);
  assert.equal(r.frames[5].verdict, null);
});

test('reasoning_from_view', () => {
  const f = buildReplay(events, { viewAt }).frames[4];
  assert.equal(f.text, 'SEEN');
  assert.ok(!JSON.stringify(f).includes('RAWREASON'));
});

test('no_hidden_fields', () => {
  const s = JSON.stringify(buildReplay(events, { viewAt }));
  for (const bad of ['SECRETCAST', 'SECRETHIDDEN', 'SECRETTRUTH', 'RAWREASON']) assert.ok(!s.includes(bad), bad);
});

test('meta_fields', () => {
  const m = buildReplay(events, { viewAt, currentHash: 'h2' }).meta;
  assert.equal(m.sessionId, 'a1');
  assert.equal(m.player, 'bot');
  assert.equal(m.team, 'Red');
  assert.equal(m.title, 'Case T');
  assert.equal(m.score, 1);
  assert.equal(m.total, 2);
  assert.equal(m.contentChanged, true);
  assert.equal(buildReplay(events, { viewAt, currentHash: 'h1' }).meta.contentChanged, false);
  assert.equal(buildReplay(events, { viewAt }).meta.contentChanged, false);
});

test('viewAt throwing gives null', () => {
  assert.equal(buildReplay(events, { viewAt: () => { throw new Error('bad log'); } }), null);
});

test('bad_log_null', () => {
  assert.equal(buildReplay([], { viewAt }), null);
  assert.equal(buildReplay(events, { viewAt: () => null }), null);
  assert.equal(buildReplay(events, { viewAt: p => (p.length === 3 ? null : viewAt(p, 0)) }), null);
});

test('key_wrong_session', () => {
  assert.equal(replayKey('s', 'a1').length, 64);
  assert.equal(validReplayKey('s', 'a1', replayKey('s', 'a1')), true);
  assert.equal(validReplayKey('s', 'a2', replayKey('s', 'a1')), false);
  assert.equal(validReplayKey('t', 'a1', replayKey('s', 'a1')), false);
  assert.equal(validReplayKey('s', 'a1', 'zz'), false);
  assert.equal(validReplayKey('s', 'a1', 'z'.repeat(64)), false);
  assert.equal(validReplayKey('s', 'a1', replayKey('s', 'a1').toUpperCase()), false);
  assert.equal(validReplayKey('s', 'a1', undefined), false);
  assert.equal(validReplayKey('', 'a1', replayKey('', 'a1')), false);
});

test('log_ending_in_reset_replays', () => {
  const log = [...events.slice(0, 5), ev('session_reset', 900)];
  const strict = (prefix, now) => (prefix.some(e => e.type === 'session_reset') ? null : viewAt(prefix, now));
  const r = buildReplay(log, { viewAt: strict });
  assert.ok(r);
  assert.deepEqual(r.frames.map(f => f.type), ['start', 'visit', 'question', 'answer']);
  assert.equal(buildReplay([ev('session_reset', 1)], { viewAt }), null);
});

test('answer_text_from_view', () => {
  const log = [events[0], ev('interview_question', 200, { character: 'sam', question: 'RAWQ' }), ev('interview_answer', 300, { character: 'sam', question: 'RAWQ', answer: 'RAW' }),
    ev('chatter_line', 350, { character: 'sam', text: 'RAWLINE' })];
  const v = (prefix, now) => ({ ...viewAt(prefix, now), session: { ...viewAt(prefix, now).session, interviews: { sam: [{ question: 'SHOWNQ', answer: 'SHOWN' }] }, thread: [{ character: 'sam', text: 'SHOWNLINE' }] } });
  const r = buildReplay(log, { viewAt: v });
  assert.equal(r.frames[2].text, 'SHOWN');
  assert.equal(r.frames[3].text, 'SHOWNLINE');
  assert.equal(r.frames[1].text, 'RAWQ');
});

test('note_and_question_frames_have_no_view', () => {
  const calls = [];
  const r = buildReplay(events, { viewAt: (p, n) => { calls.push(p.at(-1).type); return viewAt(p, n); } });
  assert.equal(r.frames[0].view.n, 1);
  for (const f of r.frames) assert.equal(f.view === null, f.type === 'note' || f.type === 'question', f.type);
  assert.ok(!calls.includes('player_note') && !calls.includes('interview_question'));
  assert.equal(r.meta.score, 1);
});
