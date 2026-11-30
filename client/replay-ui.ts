import { escape } from './html.ts';
import { plain, t } from './text.ts';

export interface BarState { index: number; total: number; playing: boolean; done: boolean; speed: number }
export interface BarMeta { title?: string | null; player?: string | null; contentChanged?: boolean }

/** The director as the bar sees it; client/replay.ts supplies the real one. */
export interface BarDirector {
  play(): void;
  pause(): void;
  step(delta: number): void;
  seek(index: number): void;
  setSpeed(speed: number): void;
  state: (() => BarState) | BarState;
  onChange(listener: (state: BarState) => void): (() => void) | undefined | void;
  meta?: BarMeta;
}

const SPEEDS = [0.5, 1, 2, 4];

/** The bottom bar. Every value from the game or the model goes through escape or t. */
export function replayBarMarkup(state: BarState, meta: BarMeta): string {
  const total = Math.max(1, Number(state.total) || 1);
  const index = Math.min(total - 1, Math.max(0, Number(state.index) || 0));
  const main = state.done
    ? `<button type="button" data-replay-act="again">${t('hud.replay.again')}</button>`
    : state.playing
      ? `<button type="button" data-replay-act="pause">${t('hud.replay.pause')}</button>`
      : `<button type="button" data-replay-act="play">${t('hud.replay.play')}</button>`;
  const speeds = SPEEDS.map(s => `<option value="${s}"${Number(state.speed) === s ? ' selected' : ''}>${s}x</option>`).join('');
  const who = meta.player ? `<span class="replay-player">${t('hud.replay.playedBy', { player: meta.player })}</span>` : '';
  const chip = meta.contentChanged ? `<span class="replay-chip">${t('hud.replay.contentChanged')}</span>` : '';
  return `<div class="replay-bar" role="group" aria-label="${escape(plain('hud.replay.bar'))}">`
    + `<div class="replay-info"><span class="replay-title">${escape(meta.title ?? '')}</span>${who}${chip}</div>`
    + '<div class="replay-controls">'
    + `<button type="button" data-replay-act="prev">${t('hud.replay.prev')}</button>${main}<button type="button" data-replay-act="next">${t('hud.replay.next')}</button>`
    + `<input type="range" data-replay-act="seek" min="0" max="${total - 1}" value="${index}" aria-label="${escape(plain('hud.replay.position'))}">`
    + `<span class="replay-count">${t('hud.replay.step', { index: index + 1, total })}</span>`
    + `<select data-replay-act="speed" aria-label="${escape(plain('hud.replay.speed'))}">${speeds}</select>`
    + '</div></div>';
}

/** The model's note, shown above the dialogue area. */
export function noteMarkup(player: string, text: string): string {
  return `<div class="replay-note"><span class="replay-note-who">${t('hud.replay.thinks', { player })}</span><p>${escape(text)}</p></div>`;
}

const actOf = (ev: any): { act?: string; value?: string } => {
  const el = ev?.target?.closest ? ev.target.closest('[data-replay-act]') : ev?.target;
  return { act: el?.dataset?.replayAct, value: el?.value };
};

/** Wires the bar to a director. Returns a function that removes every listener. */
export function bindReplayBar(host: any, director: BarDirector): () => void {
  const read = (): BarState => (typeof director.state === 'function' ? director.state() : director.state);
  const render = () => {
    if (typeof host.innerHTML !== 'string') return;
    if (host.querySelector?.('[data-replay-act="seek"]:active')) return;
    // The markup is rebuilt on every change: keep the keyboard focus on the same control.
    const doc = host.ownerDocument;
    const had = doc?.activeElement && host.contains?.(doc.activeElement) ? (doc.activeElement as HTMLElement).dataset?.replayAct : undefined;
    host.innerHTML = replayBarMarkup(read(), director.meta ?? {});
    if (had) {
      const same = host.querySelector?.(`[data-replay-act="${had}"]`) ?? (had === 'play' || had === 'pause' || had === 'again' ? host.querySelector?.('[data-replay-act="play"],[data-replay-act="pause"],[data-replay-act="again"]') : null);
      same?.focus?.();
    }
  };
  const onClick = (ev: any) => {
    const { act } = actOf(ev);
    if (act === 'play' || act === 'again') director.play();
    else if (act === 'pause') director.pause();
    else if (act === 'next') director.step(1);
    else if (act === 'prev') director.step(-1);
  };
  const onInput = (ev: any) => {
    const { act, value } = actOf(ev);
    if (act === 'seek') director.seek(Number(value));
    else if (act === 'speed') director.setSpeed(Number(value));
  };
  host.addEventListener('click', onClick);
  host.addEventListener('input', onInput);
  host.addEventListener('change', onInput);
  const off = director.onChange(render);
  render();
  return () => {
    host.removeEventListener('click', onClick);
    host.removeEventListener('input', onInput);
    host.removeEventListener('change', onInput);
    if (typeof off === 'function') off();
  };
}
