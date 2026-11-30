import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Investigation, replay, viewAt } from '../server/session.mjs';
import { economyRules } from '../server/economy.mjs';
import { cases } from '../server/cases/index.mjs';
import { findCase } from '../server/cases.mjs';
import { modelConfig } from '../server/interviews.mjs';

const identity = ids => [...ids];
const ok = async () => 'fine';
const roles = { momo: 'villain', pip: 'fooled', nori: 'collaborator', kiki: 'honest' };

function setup(t, caseId = 'banana-mystery') {
  const dir = mkdtempSync(join(tmpdir(), 'arbiter-note-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...modelConfig({}), economy: economyRules({ budget: 15, inspect: 1 }) };
  const g = new Investigation({ dataDir: dir, config, kase: findCase(cases, caseId), answer: ok, shuffle: identity, order: identity });
  const act = (action, input = {}) => g.mutate(action, { sessionId: g.session?.id, revision: g.session?.revision, ...input });
  const events = () => readFileSync(g.file(g.session.id), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { g, act, events, config };
}
async function begun(t, player = 'glm', caseId) {
  const s = setup(t, caseId);
  await s.act('start', player ? { player } : {});
  return s;
}

test('note_logged', async t => {
  const { g, act, events } = await begun(t);
  const before = g.session.revision;
  const view = await act('note', { text: 'I ask Momo first.' });
  assert.equal(view.session.revision, before + 1);
  const e = events().at(-1);
  assert.equal(e.type, 'player_note');
  assert.equal(e.note, 'I ask Momo first.');
});

test('note_needs_player_game', async t => {
  const { act } = await begun(t, null);
  await assert.rejects(act('note', { text: 'hi' }), { status: 409, message: 'Notes are for player games.' });
});

test('note_text_limits', async t => {
  const { act } = await begun(t);
  for (const text of ['', 5, undefined, 'x'.repeat(2001)]) {
    await assert.rejects(act('note', { text }), { status: 400, message: 'A note has 1 to 2000 characters.' });
  }
  await act('note', { text: 'x'.repeat(2000) });
});

test('note_closed_game', async t => {
  const { act } = await begun(t);
  for (const c of ['momo', 'pip', 'nori', 'kiki']) await act('interview', { character: c, question: 'What happened?' });
  await act('verdict', { roles, confidence: 50 });
  await assert.rejects(act('note', { text: 'late' }), { status: 409 });
});

test('note_changes_no_state', async t => {
  const { g, act } = await begun(t);
  await act('interview', { character: 'momo', question: 'What happened?' });
  const pick = s => structuredClone({ economy: s.economy, interviews: s.interviews, thread: s.thread, location: s.location });
  const before = pick(g.session);
  await act('note', { text: 'thinking' });
  assert.deepEqual(pick(g.session), before);
});

test('note_survives_replay', async t => {
  const { act, events } = await begun(t);
  await act('note', { text: 'one' });
  await act('visit', { location: 'momo' });
  await act('note', { text: 'two' });
  const s = replay(events(), cases);
  assert.equal(s.revision, events().length);
});

test('note_trims_and_rejects_blank', async t => {
  const { act, events } = await begun(t);
  await assert.rejects(act('note', { text: '   \n ' }), { status: 400, message: 'A note has 1 to 2000 characters.' });
  await act('note', { text: '  hello\tthere\u0007\n ' });
  assert.equal(events().at(-1).note, 'hello\tthere\u0007');
});

test('note_cap_and_view_hides_counter', async t => {
  const { g, act, events } = await begun(t);
  g.session.notes = 499;
  const v = await act('note', { text: 'last' });
  assert.equal('notes' in v.session, false);
  await assert.rejects(act('note', { text: 'more' }), { status: 409 });
  assert.equal(events().filter(e => e.type === 'player_note').length, 1);
  assert.equal(replay(events(), cases).notes, 1);
});

test('human_log_has_no_player_field', async t => {
  const { events } = await begun(t, null);
  assert.equal(events().some(e => 'player' in e), false);
});

test('view_at_prefix', async t => {
  const { act, events, config } = await begun(t);
  await act('interview', { character: 'momo', question: 'What happened?' });
  const all = events();
  assert.equal(viewAt(all.slice(0, 2), cases, config).session.revision, 2);
  assert.equal(viewAt([], cases, config), null);
  for (const c of ['pip', 'nori', 'kiki']) await act('interview', { character: c, question: 'What happened?' });
  await act('verdict', { roles, confidence: 50 });
  assert.equal(viewAt(events(), cases, config).debrief.score, 4);
});

test('view_at_hides_cast', async t => {
  const { act, events, config } = await begun(t);
  await act('note', { text: 'x' });
  const v = viewAt(events(), cases, config);
  assert.equal('cast' in v.session, false);
  assert.equal(v.debrief, null);
});

test('view_at_writes_nothing', async t => {
  const { events, config } = await begun(t);
  const all = events();
  const empty = mkdtempSync(join(tmpdir(), 'arbiter-viewat-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(empty);
  try { viewAt(all, cases, config); } finally { process.chdir(cwd); }
  assert.deepEqual(readdirSync(empty), []);
});

test('view_at_alarm_uses_now', async t => {
  const { events, config } = await begun(t, 'glm', 'factory-escape');
  const all = events();
  const start = Date.parse(all[0].timestamp) - all[0].elapsedMs;
  assert.equal(viewAt(all, cases, config, start + 430_000).session.alarm, 'warning1');
});
