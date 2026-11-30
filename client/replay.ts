// Replay director: pure planning and playback of a recorded game. No DOM, no Phaser.

export type ReplayVerdict = { roles: Record<string, unknown>; confidence: number | null; explanation: string };
export type Frame = {
  index: number;
  type: 'start' | 'visit' | 'question' | 'answer' | 'reasoning' | 'thread' | 'note' | 'verdict';
  at: number;
  character: string | null;
  text: string | null;
  verdict: ReplayVerdict | null;
  /** null on `note` and `question` frames (they change no game state); use the last earlier frame that has a view. */
  view: any;
};
export type ReplayMeta = {
  sessionId: string; caseId: string; caseVersion: string | number | null; title: string | null; player: string | null; team: string | null;
  startedAt: string; mode: string | null; contentChanged: boolean; score: number | null; total: number | null;
};
export type ReplayData = { meta: ReplayMeta; frames: Frame[] };
export type BeatKind = 'briefing' | 'walk' | 'evidence' | 'question' | 'answer' | 'reasoning' | 'thread' | 'note' | 'verdict' | 'debrief';
export type Beat = { frame: number; kind: BeatKind; character: string | null; text: string | null; holdMs: number };
export type ReplayState = { index: number; total: number; playing: boolean; done: boolean; speed: number };
export type Director = {
  play(): Promise<void>;
  pause(): void;
  step(delta: number): void;
  seek(index: number): void;
  setSpeed(speed: number): void;
  state(): ReplayState;
  onChange(listener: (state: ReplayState) => void): () => void;
};
export type ReplayParams = { id: string; key: string; chrome: boolean; autoplay: boolean; speed: number };

const clampSpeed = (n: number): number => Math.min(4, Math.max(0.5, n));

export function parseReplayParams(search: string): ReplayParams | null {
  const q = new URLSearchParams(search);
  const id = q.get('replay');
  const key = q.get('key');
  if (!id || !key) return null;
  const raw = Number(q.get('speed'));
  const speed = q.get('speed') !== null && q.get('speed') !== '' && Number.isFinite(raw) ? clampSpeed(raw) : 1;
  return { id, key, chrome: q.get('chrome') !== '0', autoplay: q.get('autoplay') === '1', speed };
}

/** Frames with every null view replaced by the nearest earlier frame's view. Returns the same frames when none is null. */
export function resolveViews(frames: Frame[]): Frame[] {
  let last: any = null;
  let changed = false;
  const out = frames.map(f => {
    if (f.view) { last = f.view; return f; }
    if (!last) return f;
    changed = true;
    return { ...f, view: last };
  });
  return changed ? out : frames;
}

const words = (text: string | null): number => (text ? text.split(/\s+/).filter(Boolean).length : 0);
const textHold = (text: string | null): number => Math.min(8000, Math.max(1500, 1500 + 60 * words(text)));

const TEXT_KINDS: Record<string, BeatKind> = { question: 'question', answer: 'answer', reasoning: 'reasoning', thread: 'thread', note: 'note' };

export function planBeats(frames: Frame[]): Beat[] {
  const beats: Beat[] = [];
  for (const f of frames) {
    if (f.type === 'start') beats.push({ frame: f.index, kind: 'briefing', character: null, text: null, holdMs: 2500 });
    else if (f.type === 'visit') {
      const where = f.text ?? '';
      if (where.startsWith('evidence:')) beats.push({ frame: f.index, kind: 'evidence', character: null, text: where, holdMs: textHold(where) });
      else if (where && where !== 'report' && where !== 'briefing') beats.push({ frame: f.index, kind: 'walk', character: f.character ?? where, text: where, holdMs: 400 });
    } else if (f.type === 'verdict') beats.push({ frame: f.index, kind: 'verdict', character: null, text: null, holdMs: 3000 });
    else if (TEXT_KINDS[f.type]) beats.push({ frame: f.index, kind: TEXT_KINDS[f.type], character: f.character, text: f.text, holdMs: textHold(f.text) });
  }
  const last = frames.at(-1);
  if (last?.type === 'verdict' && last.view?.debrief) beats.push({ frame: last.index, kind: 'debrief', character: null, text: null, holdMs: 6000 });
  return beats;
}

export function createDirector(options: {
  data: ReplayData;
  show: (beat: Beat, view: any, instant: boolean) => unknown;
  wait?: (ms: number) => Promise<void>;
  speed?: number;
}): Director {
  const { show } = options;
  const data = { ...options.data, frames: resolveViews(options.data.frames) };
  const wait = options.wait ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const beats = planBeats(data.frames);
  const listeners = new Set<(s: ReplayState) => void>();
  let index = -1;
  let playing = false;
  let done = false;
  let speed = clampSpeed(Number.isFinite(options.speed) ? (options.speed as number) : 1);
  let run = 0;
  let current: Promise<void> | null = null;

  const state = (): ReplayState => ({ index, total: beats.length, playing, done, speed });
  const emit = () => { const s = state(); for (const l of [...listeners]) l(s); };
  const viewOf = (beat: Beat) => data.frames[beat.frame]?.view ?? null;
  const stop = () => { run++; playing = false; };

  function play(): Promise<void> {
    if (playing && current) return current;
    current = playLoop();
    return current;
  }

  async function playLoop(): Promise<void> {
    if (!beats.length) return;
    if (index >= beats.length - 1) index = -1;
    const mine = ++run;
    playing = true;
    done = false;
    emit();
    while (run === mine && index < beats.length - 1) {
      index++;
      const beat = beats[index];
      try {
        await show(beat, viewOf(beat), false);
      } catch {
        if (run === mine) { stop(); emit(); }
        return;
      }
      if (run !== mine) return;
      emit();
      await wait(beat.holdMs / speed);
    }
    if (run !== mine) return;
    playing = false;
    done = true;
    emit();
  }

  function jump(target: number): void {
    const was = playing;
    stop();
    done = false;
    index = Math.min(beats.length - 1, Math.max(0, Number.isFinite(target) ? target : 0));
    if (!beats.length) { index = -1; if (was) emit(); return; }
    const beat = beats[index];
    try { Promise.resolve(show(beat, viewOf(beat), true)).catch(() => {}); } catch { /* stays paused at this index */ }
    emit();
  }

  return {
    play,
    pause() { if (!playing) return; stop(); emit(); },
    step(delta) { jump(index + delta); },
    seek(i) { jump(i); },
    setSpeed(n) { speed = clampSpeed(Number.isFinite(n) ? n : 1); emit(); },
    state,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
