import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server/index.mjs';
import { replay } from '../server/session.mjs';
import { cases } from '../server/cases/index.mjs';

const json = { 'Content-Type': 'application/json' };

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'arbiter-label-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startServer({
    PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: join(dir, 'data'), ARBITER_CONTENT_DIR: mkdtempSync(join(tmpdir(), 'arbiter-content-')),
    ARBITER_ENV: 'test', ARBITER_APP_COMMIT: 'test', ARBITER_SECRET: 's',
  }, { publicDir: mkdtempSync(join(tmpdir(), 'arbiter-public-')) });
  t.after(() => server.close());
  const logLines = id => readFileSync(join(dir, 'data', 'test', 'sessions', `${id}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { server, logLines };
}

const post = (server, path, body, cookie) => fetch(`${server.url}${path}`, { method: 'POST', headers: cookie ? { ...json, Cookie: cookie } : json, body: JSON.stringify(body) });

test('label_logged: a label shows in the view and the first log line', async t => {
  const { server, logLines } = await boot(t);
  const res = await post(server, '/api/start', { caseId: 'banana-mystery', player: 'glm' });
  assert.equal(res.status, 200);
  const view = await res.json();
  assert.equal(view.session.player, 'glm');
  assert.equal(logLines(view.session.id)[0].player, 'glm');
});

test('label_too_long_400 and label_not_string_400', async t => {
  const { server } = await boot(t);
  for (const player of ['x'.repeat(65), 5, '   ', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\tb', 'a\u001bb']) {
    const res = await post(server, '/api/start', { caseId: 'banana-mystery', player });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Player label must be 1 to 64 characters.' });
  }
});

test('human_log_unchanged: no label means no key in the log and a null in the view', async t => {
  const { server, logLines } = await boot(t);
  const view = await (await post(server, '/api/start', { caseId: 'banana-mystery' })).json();
  assert.equal(view.session.player, null);
  assert.equal('player' in logLines(view.session.id)[0], false);
});

test('label_survives_replay: replay restores the label, null when absent', async t => {
  const { server, logLines } = await boot(t);
  const labelled = await (await post(server, '/api/start', { caseId: 'banana-mystery', player: ' glm ' })).json();
  assert.equal(labelled.session.player, 'glm');
  assert.equal(replay(logLines(labelled.session.id), cases).player, 'glm');
  const plain = await (await post(server, '/api/start', { caseId: 'banana-mystery' })).json();
  assert.equal(replay(logLines(plain.session.id), cases).player, null);
});

test('switch_passes_label: a team switch logs the label', async t => {
  const { server, logLines } = await boot(t);
  const joined = await post(server, '/api/team', { name: 'Label Team', consent: true });
  assert.equal(joined.status, 200);
  const cookie = joined.headers.get('set-cookie').split(';')[0];
  const res = await post(server, '/api/switch', { caseId: 'banana-mystery', player: 'glm' }, cookie);
  assert.equal(res.status, 200);
  const view = await res.json();
  assert.equal(view.session.player, 'glm');
  assert.equal(logLines(view.session.id)[0].player, 'glm');
});
