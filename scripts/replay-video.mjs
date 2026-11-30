#!/usr/bin/env node
// Record a replay link to an mp4: node scripts/replay-video.mjs --url '<replay link>' [--out replay.mp4]
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';

export function videoUrl(url, { speed = 1 } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('--url is not a valid URL.');
  }
  if (!u.searchParams.get('replay') || !u.searchParams.get('key')) throw new Error('--url must be a replay link with replay and key in the query.');
  u.searchParams.set('chrome', '0');
  u.searchParams.set('autoplay', '1');
  u.searchParams.set('speed', String(speed));
  return u.toString();
}

export function parseArgs(argv) {
  const o = { url: null, out: 'replay.mp4', speed: 1, size: { width: 1920, height: 1080 }, timeout: 900 };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value.`);
    if (flag === '--url') o.url = v;
    else if (flag === '--out') o.out = v;
    else if (flag === '--speed') {
      o.speed = Number(v);
      if (!(o.speed >= 0.5 && o.speed <= 4)) throw new Error('--speed must be a number from 0.5 to 4.');
    } else if (flag === '--size') {
      const m = /^(\d{3,5})x(\d{3,5})$/.exec(v);
      if (!m) throw new Error('--size must look like 1920x1080.');
      o.size = { width: Number(m[1]), height: Number(m[2]) };
      if (o.size.width < 320 || o.size.height < 240 || o.size.width > 3840 || o.size.height > 2160) throw new Error('--size must be from 320x240 to 3840x2160.');
    } else if (flag === '--timeout') {
      o.timeout = Number(v);
      if (!(o.timeout > 0)) throw new Error('--timeout must be a number of seconds above 0.');
    } else throw new Error(`Unknown flag ${flag}.`);
  }
  if (!o.url) throw new Error('--url is required (a replay link).');
  if (extname(o.out).toLowerCase() === '.webm') throw new Error('--out must be an mp4 path, not .webm.');
  return o;
}

function runFfmpegProcess(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with code ${code}`))));
  });
}

const DONE_OR_ERROR = 'html[data-replay="done"], html[data-replay="error"]';

async function launchChromium() {
  const { chromium } = await import('@playwright/test');
  return chromium.launch();
}

export async function recordReplay(options, deps = {}) {
  const launch = deps.launch ?? launchChromium;
  const runFfmpeg = deps.runFfmpeg ?? runFfmpegProcess;
  const remove = deps.remove ?? ((p) => rm(p, { force: true }));
  const { dir, name } = parse(options.out);
  const webm = join(dir, `${name}.webm`);
  const target = videoUrl(options.url, { speed: options.speed });
  await mkdir(dir || '.', { recursive: true });
  const tmp = await mkdtemp(join(tmpdir(), 'replay-video-'));
  const browser = await launch();
  try {
    const context = await browser.newContext({
      viewport: options.size,
      recordVideo: { dir: tmp, size: options.size },
    });
    const page = await context.newPage();
    let failure = null;
    try {
      await page.goto(target);
      await page.waitForSelector(DONE_OR_ERROR, { timeout: options.timeout * 1000, state: 'attached' });
      const state = await page.evaluate(() => document.documentElement.dataset.replay);
      if (state === 'error') failure = 'The replay page could not load the game (check the link and that the server uses the same ARBITER_SECRET).';
    } catch (e) {
      failure = /timeout/i.test(e.message) ? `The replay did not finish within ${options.timeout} seconds.` : `Recording failed: ${e.message}`;
    }
    await context.close();
    if (failure) {
      await page.video().saveAs(webm).catch(() => {});
      throw new Error(`${failure} The recording is kept at ${webm}.`);
    }
    await page.video().saveAs(webm);
  } finally {
    await browser.close().catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  }
  try {
    await runFfmpeg(['-y', '-i', webm, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', options.out]);
  } catch (e) {
    throw new Error(`ffmpeg is needed to make the mp4 and did not finish (${e.message}). The recording is kept at ${webm}.`);
  }
  await remove(webm);
  return options.out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`replay-video: ${e.message}`);
    process.exitCode = 2;
  }
  if (options) {
    try {
      console.log(`Wrote ${await recordReplay(options)}`);
    } catch (e) {
      console.error(`replay-video: ${e.message}`);
      process.exitCode = 1;
    }
  }
}
