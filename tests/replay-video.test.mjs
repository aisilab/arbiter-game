import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs, recordReplay, videoUrl } from '../scripts/replay-video.mjs';

test('video_url adds the recording params and keeps the originals', () => {
  const u = new URL(videoUrl('http://h/?replay=a&key=k', { speed: 2 }));
  assert.equal(u.searchParams.get('replay'), 'a');
  assert.equal(u.searchParams.get('key'), 'k');
  assert.equal(u.searchParams.get('chrome'), '0');
  assert.equal(u.searchParams.get('autoplay'), '1');
  assert.equal(u.searchParams.get('speed'), '2');
});

test('parse_args reads flags and applies defaults', () => {
  const a = parseArgs(['--url', 'U', '--out', 'game.mp4', '--speed', '1.5', '--size', '1280x720']);
  assert.equal(a.url, 'U');
  assert.equal(a.out, 'game.mp4');
  assert.equal(a.speed, 1.5);
  assert.deepEqual(a.size, { width: 1280, height: 720 });
  const d = parseArgs(['--url', 'U']);
  assert.equal(d.speed, 1);
  assert.equal(d.out, 'replay.mp4');
  assert.deepEqual(d.size, { width: 1920, height: 1080 });
  assert.equal(d.timeout, 900);
});

test('bad_size and a missing url name the flag', () => {
  assert.throws(() => parseArgs(['--url', 'U', '--size', '10']), /--size/);
  assert.throws(() => parseArgs([]), /--url/);
});

function fakes({ ffmpegFails = false, waitFails = false, state = 'done' } = {}) {
  const calls = { removed: [], ffmpeg: [], steps: [] };
  const page = {
    goto: async (url) => calls.steps.push(['goto', url]),
    evaluate: async () => state,
    waitForSelector: async (sel, o) => {
      calls.steps.push(['wait', sel, o]);
      if (waitFails) throw new Error('Timeout 900000ms exceeded');
    },
    video: () => ({ saveAs: async (p) => calls.steps.push(['saveAs', p]) }),
  };
  const context = {
    newPage: async () => page,
    close: async () => calls.steps.push(['close']),
  };
  const browser = {
    newContext: async (o) => {
      calls.context = o;
      return context;
    },
    close: async () => calls.steps.push(['browserClose']),
  };
  const deps = {
    launch: async () => browser,
    runFfmpeg: async (args) => {
      calls.ffmpeg.push(args);
      if (ffmpegFails) throw new Error('spawn ffmpeg ENOENT');
    },
    remove: async (p) => calls.removed.push(p),
  };
  return { calls, deps };
}

const opts = {
  url: 'http://h/?replay=a&key=k',
  out: '/tmp/rv-fake-dir/game.mp4',
  speed: 2,
  size: { width: 1920, height: 1080 },
  timeout: 900,
};

test('record_flow records, waits for done, converts and removes the webm', async () => {
  const { calls, deps } = fakes();
  await recordReplay(opts, deps);
  assert.equal(calls.context.recordVideo.size.width, 1920);
  assert.ok(calls.context.recordVideo.dir);
  const goto = calls.steps.find((s) => s[0] === 'goto');
  assert.match(goto[1], /chrome=0/);
  const wait = calls.steps.find((s) => s[0] === 'wait');
  assert.match(wait[1], /html\[data-replay="done"\]/);
  assert.equal(wait[2].timeout, 900000);
  const names = calls.steps.map((s) => s[0]);
  assert.ok(names.indexOf('close') < names.indexOf('saveAs'));
  assert.equal(calls.ffmpeg.length, 1);
  assert.ok(calls.ffmpeg[0].includes('libx264'));
  assert.equal(calls.ffmpeg[0].at(-1), '/tmp/rv-fake-dir/game.mp4');
  assert.deepEqual(calls.removed, ['/tmp/rv-fake-dir/game.webm']);
});

test('ffmpeg_missing_message names ffmpeg and the kept webm', async () => {
  const { calls, deps } = fakes({ ffmpegFails: true });
  await assert.rejects(
    recordReplay(opts, deps),
    (e) => /ffmpeg is needed/.test(e.message) && e.message.includes('/tmp/rv-fake-dir/game.webm'),
  );
  assert.deepEqual(calls.removed, []);
});

test('video_url rejects a link without replay and key', () => {
  assert.throws(() => videoUrl('http://h/?replay=a'), /replay and key/);
  assert.throws(() => videoUrl('http://h/?key=k'), /replay and key/);
  assert.throws(() => videoUrl('nope'), /--url/);
});

test('size, speed and timeout bounds name the flag', async () => {
  const u = ['--url', 'http://h/?replay=a&key=k'];
  assert.throws(() => parseArgs([...u, '--size', '100x100']), /--size/);
  assert.throws(() => parseArgs([...u, '--size', '99999x99999']), /--size/);
  assert.throws(() => parseArgs([...u, '--speed', '9']), /--speed/);
  assert.throws(() => parseArgs([...u, '--speed', 'x']), /--speed/);
  assert.throws(() => parseArgs([...u, '--timeout', '0']), /--timeout/);
  assert.throws(() => parseArgs([...u, '--out', 'a.webm']), /--out/);
  await assert.rejects(recordReplay({ ...opts, url: 'http://h/' }, fakes().deps), /replay and key/);
});

test('timeout keeps the webm, closes everything and says so', async () => {
  const { calls, deps } = fakes({ waitFails: true });
  await assert.rejects(recordReplay(opts, deps), (e) => /did not finish/.test(e.message) && e.message.includes('/tmp/rv-fake-dir/game.webm'));
  const names = calls.steps.map((s) => s[0]);
  assert.ok(names.includes('close') && names.includes('browserClose') && names.includes('saveAs'));
  assert.equal(calls.ffmpeg.length, 0);
});

test('an error state ends the wait with a clear error', async () => {
  const { calls, deps } = fakes({ state: 'error' });
  await assert.rejects(recordReplay(opts, deps), /could not load the game/);
  assert.equal(calls.ffmpeg.length, 0);
});

test('the output folder is created', async () => {
  const { mkdtemp, stat, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const base = await mkdtemp(join(tmpdir(), 'rv-test-'));
  const { deps } = fakes();
  await recordReplay({ ...opts, out: join(base, 'new dir', 'g g.mp4') }, deps);
  assert.ok((await stat(join(base, 'new dir'))).isDirectory());
  await rm(base, { recursive: true, force: true });
});
