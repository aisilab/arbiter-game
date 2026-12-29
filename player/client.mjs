// HTTP client for the Arbiter game API: cookie jar, retry on overload, recovery from a stale revision.
const RETRY = new Set([429, 502, 503]);
const TRIES = 8;

export function createClient({ baseUrl, accessCode, team, fetch: fetchFn = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), signal, onCall } = {}) {
  const jar = new Map();
  const client = { view: null, jar };

  // One request. A network failure or an abort gives status 0.
  const request = async (method, path, body) => {
    const t0 = performance.now();
    let status = 0;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetchFn(`${baseUrl}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal });
      status = res.status;
      for (const set of res.headers?.getSetCookie?.() ?? []) {
        const [pair] = set.split(';');
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
      }
      const data = res.status === 204 ? null : await res.json().catch(() => null);
      return { status: res.status, data };
    } catch {
      return { status: 0, data: null };
    } finally {
      if (onCall && !signal?.aborted) { try { onCall(`${method} ${path}`, status, performance.now() - t0); } catch { /* a report hook never stops a player */ } }
    }
  };

  const get = (path) => request('GET', path);

  const act = async (action, extra = {}) => {
    let last = { status: 0, data: null };
    // A failed question is logged and moves the revision, so the try after it is stale. The failure is what the caller must see.
    let lost = null;
    for (let tries = 0; tries < TRIES && !signal?.aborted; tries++) {
      const s = client.view?.session;
      last = await request('POST', `/api/${action}`, { sessionId: s?.id, revision: s?.revision, ...extra });
      if (last.status === 200) { client.view = last.data; return last; }
      if (RETRY.has(last.status)) { lost = last; if (tries < TRIES - 1) await sleep(1000 + Math.random() * 2000); continue; }
      if (last.status === 409 && s) {
        const fresh = await get('/api/state');
        if (fresh.data) client.view = fresh.data;
        const now = fresh.data?.session;
        if (!fresh.data || (now?.revision === s.revision && now?.id === s.id)) return last; // a real refusal, not a stale revision
        continue;
      }
      return last;
    }
    return lost ?? last;
  };

  const open = async () => {
    if (accessCode) {
      const r = await request('POST', '/api/access', { code: accessCode });
      if (r.status !== 200) throw new Error(`Access refused: ${r.data?.error ?? `HTTP ${r.status}`}`);
    }
    if (team) {
      const r = await request('POST', '/api/team', { name: team, consent: true });
      if (r.status !== 200) throw new Error(`Team check-in failed: ${r.data?.error ?? `HTTP ${r.status}`}`);
    }
  };

  return Object.assign(client, { open, get, act, request });
}
