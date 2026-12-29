import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '../player/client.mjs';
import { startServer } from '../server/index.mjs';

const fakeFetch = (responses, calls = [], fallback = { status: 200, body: {} }) => async (url, init) => {
  calls.push({ url, init });
  const r = responses.shift() ?? fallback;
  return { status: r.status, headers: { getSetCookie: () => r.cookies ?? [] }, json: async () => r.body ?? null };
};

const tmp = () => mkdtempSync(join(tmpdir(), 'player-client-'));
const server = () => startServer({ PORT: '0', ARBITER_ADMIN_PORT: '0', ARBITER_DATA_DIR: tmp(), ARBITER_CONTENT_DIR: tmp(), ARBITER_ENV: 'test', ARBITER_APP_COMMIT: 'test', ARBITER_SECRET: 's' }, { publicDir: tmp() });
const place = (view, i) => (view.locations?.[i] ?? view.characters[i]).id;

test('plays_over_http', async () => {
  const srv = await server();
  try {
    const c = createClient({ baseUrl: srv.url });
    await c.open();
    assert.equal((await c.act('start', { caseId: 'banana-mystery' })).status, 200);
    const before = c.view.session.revision;
    assert.equal((await c.act('visit', { location: place(c.view, 0) })).status, 200);
    assert.ok(c.view.session.revision > before);
  } finally { await srv.close(); }
});

test('stale_revision_recovers', async () => {
  const srv = await server();
  try {
    const a = createClient({ baseUrl: srv.url });
    await a.act('start', { caseId: 'banana-mystery' });
    const b = createClient({ baseUrl: srv.url });
    for (const [k, v] of a.jar) b.jar.set(k, v);
    b.view = (await b.get('/api/state')).data;
    assert.equal((await b.act('visit', { location: place(b.view, 0) })).status, 200);
    assert.equal((await a.act('visit', { location: place(a.view, 1) })).status, 200);
  } finally { await srv.close(); }
});

test('retry_then_give_up', async () => {
  const calls = [];
  let slept = 0;
  const f = fakeFetch([], calls, { status: 503, body: null });
  const c = createClient({ baseUrl: 'http://x', fetch: f, sleep: async () => { slept++; } });
  const res = await c.act('visit', { location: 'a' });
  assert.equal(res.status, 503);
  assert.equal(calls.length, 8);
  assert.equal(slept, 7);
});

test('cookie_roundtrip', async () => {
  const calls = [];
  const c = createClient({ baseUrl: 'http://x', fetch: fakeFetch([{ status: 200, cookies: ['arbiter_session=abc; Path=/'], body: {} }], calls) });
  await c.get('/api/state');
  await c.get('/api/state');
  assert.equal(calls[0].init.headers.Cookie, undefined);
  assert.equal(calls[1].init.headers.Cookie, 'arbiter_session=abc');
});

test('access_code_posted', async () => {
  const calls = [];
  const c = createClient({ baseUrl: 'http://x', accessCode: 'x', fetch: fakeFetch([], calls) });
  await c.open();
  assert.equal(calls[0].url, 'http://x/api/access');
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: 'x' });
});

test('team_posted', async () => {
  const calls = [];
  const c = createClient({ baseUrl: 'http://x', team: 'Bots', fetch: fakeFetch([], calls) });
  await c.open();
  assert.equal(calls[0].url, 'http://x/api/team');
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: 'Bots', consent: true });
});

const sess = (revision) => ({ status: 200, body: { session: { id: 's1', revision } } });

test('real_refusal_not_retried', async () => {
  const calls = [];
  const c = createClient({ baseUrl: 'http://x', fetch: fakeFetch([{ status: 409, body: { error: 'Momo did not think.' } }, sess(3)], calls), sleep: async () => {} });
  c.view = { session: { id: 's1', revision: 3 } };
  const res = await c.act('interview', { character: 'momo' });
  assert.equal(res.status, 409);
  assert.equal(res.data.error, 'Momo did not think.');
  assert.equal(calls.filter((x) => x.init.method === 'POST').length, 1);
  assert.equal(calls.filter((x) => x.init.method === 'GET').length, 1);
});

test('stale_409_retried_once_refreshed', async () => {
  const calls = [];
  const c = createClient({ baseUrl: 'http://x', fetch: fakeFetch([{ status: 409, body: { error: 'stale' } }, sess(4), sess(5)], calls), sleep: async () => {} });
  c.view = { session: { id: 's1', revision: 3 } };
  const res = await c.act('visit', { location: 'a' });
  assert.equal(res.status, 200);
  const posts = calls.filter((x) => x.init.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(JSON.parse(posts[1].init.body).revision, 4);
});

test('a failure that also moves the revision is reported as the failure, not as a stale game', async () => {
  const calls = [];
  let revision = 3;
  // The server logs the failed question, so the next try is stale: 502, 409, 502, 409, ...
  const f = async (url, init) => {
    calls.push(init.method);
    const headers = { getSetCookie: () => [] };
    if (init.method === 'GET') return { status: 200, headers, json: async () => ({ session: { id: 's1', revision } }) };
    if (JSON.parse(init.body).revision !== revision) return { status: 409, headers, json: async () => ({ error: 'The case changed in another window.' }) };
    revision++;
    return { status: 502, headers, json: async () => ({ error: 'The model did not answer.' }) };
  };
  const c = createClient({ baseUrl: 'http://x', fetch: f, sleep: async () => {} });
  c.view = { session: { id: 's1', revision } };
  const res = await c.act('interview', { character: 'momo' });
  assert.deepEqual([res.status, res.data.error], [502, 'The model did not answer.']);
  assert.equal(calls.filter((m) => m === 'POST').length, 8);
});

test('open_throws_on_access_refused', async () => {
  const c = createClient({ baseUrl: 'http://x', accessCode: 'bad', fetch: fakeFetch([{ status: 401, body: { error: 'Wrong code.' } }]) });
  await assert.rejects(c.open(), { message: 'Access refused: Wrong code.' });
});

test('open_throws_on_team_taken', async () => {
  const c = createClient({ baseUrl: 'http://x', team: 'Bots', fetch: fakeFetch([{ status: 409, body: { error: 'That team name is taken.' } }]) });
  await assert.rejects(c.open(), { message: 'Team check-in failed: That team name is taken.' });
});

test('error_passthrough', async () => {
  const c = createClient({ baseUrl: 'http://x', fetch: fakeFetch([{ status: 409, body: { error: 'No.' } }]) });
  assert.deepEqual(await c.act('visit', { location: 'a' }), { status: 409, data: { error: 'No.' } });
});
