import { test, expect, request as pwRequest } from '@playwright/test';
import { replayKey } from '../../server/replay.mjs';

// Project `default` (rehearsal server on 4317, fixed ARBITER_SECRET). The game is played over HTTP in its own request
// context, so the page that replays it holds no session cookie and joins no team.
const BASE = 'http://127.0.0.1:4317';
const SECRET = 'replay-e2e-secret';
const NOTE = 'I compare their stories.';

let sessionId;
let key;
let lastAnswer;
let threadLine;

async function playGame() {
  const api = await pwRequest.newContext({ baseURL: BASE });
  let view;
  const act = async (name, data = {}) => {
    const s = view?.session;
    const res = await api.post(`/api/${name}`, { data: { sessionId: s?.id, revision: s?.revision, ...data } });
    if (res.status() !== 200) throw new Error(`${name} failed: ${res.status()} ${await res.text()}`);
    view = await res.json();
    return view;
  };
  await act('start', { caseId: 'banana-mystery', player: 'e2e-bot' });
  const characters = view.characters;
  for (const c of characters) {
    await act('visit', { location: c.id });
    await act('interview', { character: c.id, question: c.quickQuestion ?? 'What did you see?' });
  }
  const turns = view.session.interviews[characters[0].id];
  lastAnswer = turns[turns.length - 1].answer;
  await act('note', { text: NOTE });
  await act('inspect', { character: characters[0].id });
  for (let i = 0; i < 12; i++) {
    await act('continue');
    if (!view.session.chatter?.pending) break;
  }
  threadLine = view.session.thread[0]?.text;
  const roles = Object.fromEntries(characters.map((c, i) => [c.id, view.roles[i % view.roles.length].id]));
  await act('verdict', { roles, confidence: 70, explanation: 'Because.' });
  const id = view.session.id;
  await api.dispose();
  return id;
}

test.beforeAll(async () => {
  sessionId = await playGame();
  key = replayKey(SECRET, sessionId);
});

const link = (extra = '') => `/?replay=${sessionId}&key=${key}${extra}`;

test('reaches_done, shows_story and no_post_from_page', async ({ page }) => {
  const posts = [];
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/api/')) posts.push(`${r.method()} ${r.url()}`); });
  const seen = { answer: false, note: false, thread: false };
  await page.exposeFunction('__seen', kind => { seen[kind] = true; });
  await page.addInitScript(({ answer, note, thread }) => {
    const check = () => {
      const text = document.body?.innerText ?? '';
      if (answer && text.includes(answer)) window.__seen('answer');
      if (text.includes(note)) window.__seen('note');
      if (thread && text.includes(thread)) window.__seen('thread');
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true });
  }, { answer: lastAnswer, note: NOTE, thread: threadLine });
  await page.goto(link('&autoplay=1&speed=4'));
  await expect(page.locator('html[data-replay="done"]')).toBeAttached({ timeout: 60_000 });
  await expect(page.locator('.debrief-page')).toBeVisible();
  await expect.poll(() => seen.answer).toBe(true);
  await expect.poll(() => seen.note).toBe(true);
  await expect.poll(() => seen.thread).toBe(true);
  expect(posts).toEqual([]);
});

test('bar_controls', async ({ page }) => {
  await page.goto(link());
  await expect(page.locator('html[data-replay="paused"]')).toBeAttached();
  const range = page.locator('input[data-replay-act="seek"]');
  await expect(range).toHaveValue('0');
  // The director starts before the first beat, so the first step shows beat 0 and the second moves the range.
  await page.locator('[data-replay-act="next"]').click();
  await page.locator('[data-replay-act="next"]').click();
  await expect(range).toHaveValue('1');
  await page.locator('[data-replay-act="play"]').click();
  await expect(page.locator('html[data-replay="playing"]')).toBeAttached();
  await page.locator('[data-replay-act="pause"]').click();
  await expect(page.locator('html[data-replay="paused"]')).toBeAttached();
});

test('chrome_off', async ({ page }) => {
  await page.goto(link('&chrome=0'));
  await expect(page.locator('html[data-replay="paused"]')).toBeAttached();
  await expect(page.locator('.replay-bar')).toHaveCount(0);
});

test('bad_key', async ({ page }) => {
  await page.goto(`/?replay=${sessionId}&key=${'0'.repeat(64)}`);
  await expect(page.locator('html[data-replay="error"]')).toBeAttached();
  await expect(page.getByText('This replay link does not work')).toBeVisible();
});
