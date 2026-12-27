import { formatTime } from '../../shared/review/model.ts';
import { parseTimeInput } from '../../shared/review/time-input.ts';
import { msg, onLanguageChange, t } from '../i18n.ts';
import type { ReviewSession } from '../session.ts';
import { animatePlaybackIcon } from './playback-icon.ts';
import { requireElement as $ } from './require-element.ts';
import { bindTimelinePreview, syncTimelineProgress } from './seek-preview.ts';
import { installTimeInput } from './time-input.ts';

type State = ReturnType<ReviewSession['getViewState']>;
type Action = (action: () => unknown, name: string, data?: unknown) => Promise<void>;

/** A scrub owns the displayed time until it settles or is cancelled. Clock
 * updates still reach secondary tracks while the primary input is being edited. */
export function installPlaybackControls(session: ReviewSession, signal: AbortSignal, act: Action,
  updateTracks: (positionUs: number, durationUs: number) => void) {
  const timeline = $<HTMLInputElement>('timeline'), position = $<HTMLInputElement>('position');
  const play = $<HTMLButtonElement>('play'), previous = $<HTMLButtonElement>('previous'), next = $<HTMLButtonElement>('next');
  const transport = document.querySelector<HTMLElement>('.transport')!, fullscreen = $<HTMLButtonElement>('fullscreen');
  const status = $('status'), duration = $('duration'), decode = $('decode');
  let drag: number | undefined;
  let pending: number | undefined;
  let request = 0;

  function renderProgress(positionUs: number, durationUs: number) {
    const max = String(Math.max(1, durationUs - 1));
    if (timeline.max !== max) timeline.max = max;
    if (drag === undefined && pending === undefined) {
      timeline.value = String(positionUs);
      syncTimelineProgress(timeline);
    }
    if (document.activeElement !== position) {
      const label = formatTime(pending ?? positionUs);
      if (position.value.length !== label.length || !position.style.getPropertyValue('--time-input-chars')) {
        position.style.setProperty('--time-input-chars', String(label.length));
      }
      if (position.value !== label) position.value = label;
    }
    updateTracks(positionUs, durationUs);
  }
  function resumeClock() {
    pending = undefined;
    const state = session.getViewState();
    renderProgress(state.positionUs, state.durationUs);
  }
  function releaseFocus() {
    if (document.activeElement === timeline) timeline.blur();
  }

  bindTimelinePreview(timeline, $('timeline-preview'), signal);
  timeline.addEventListener('input', () => { pending = Number(timeline.value); }, { signal });
  timeline.addEventListener('pointerdown', event => { drag = event.pointerId; }, { signal });
  window.addEventListener('pointerup', event => {
    if (drag !== event.pointerId) return;
    drag = undefined;
    releaseFocus();
  }, { signal });
  window.addEventListener('pointercancel', event => {
    if (drag !== event.pointerId) return;
    drag = undefined;
    releaseFocus();
    resumeClock();
  }, { signal });
  timeline.addEventListener('change', async () => {
    const ptsUs = Number(timeline.value), ticket = ++request;
    if (!document.documentElement.hasAttribute('data-keyboard-navigation')) releaseFocus();
    pending = ptsUs;
    try {
      await act(async () => {
        try { await session.seek(ptsUs); }
        catch (error) { if (!(error instanceof Error && error.name === 'AbortError')) throw error; }
      }, 'seek.timeline', { ptsUs });
    } finally { if (ticket === request && !signal.aborted) resumeClock(); }
  }, { signal });
  const editor = installTimeInput(position, {
    read: () => session.getViewState().positionUs, format: formatTime, parse: parseTimeInput,
    begin: () => session.pause(), commit: ptsUs => act(() => session.seek(ptsUs), 'seek.time', { ptsUs }),
  });
  const unsubscribe = session.subscribeProgress(renderProgress);
  signal.addEventListener('abort', () => {
    unsubscribe();
    editor.dispose();
  }, { once: true });

  play.addEventListener('click', () => {
    if (!session.getViewState().busy) void act(() => session.getViewState().playing ? session.pause() : session.play(), 'play.toggle');
  }, { signal });
  previous.addEventListener('click', () => {
    if (!session.getViewState().busy) void act(() => session.step(-1), 'step.previous');
  }, { signal });
  next.addEventListener('click', () => {
    if (!session.getViewState().busy) void act(() => session.step(1), 'step.next');
  }, { signal });
  fullscreen.addEventListener('click', () => void act(async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  }, 'ui.fullscreen'), { signal });
  function syncFullscreenLabel() {
    const label = document.fullscreenElement ? t(msg('player.exitFullscreen', '退出全屏')) : t(msg('shell.fullscreen', '全屏'));
    fullscreen.setAttribute('aria-label', label);
    fullscreen.title = label;
  }
  document.addEventListener('fullscreenchange', syncFullscreenLabel, { signal });
  onLanguageChange(syncFullscreenLabel, signal);
  fullscreen.disabled = !document.fullscreenEnabled;
  syncFullscreenLabel();

  function statusLabel(state: State, loaded: boolean) {
    if (state.busy) return t(msg('player.decoding', '正在解码…'));
    if (!state.playing) return loaded ? t(msg('player.paused', '已暂停')) : t(msg('player.waitingForVideo', '等待视频'));
    return state.audioSlot
      ? t(msg('player.playingAudio', '播放中 · 音频轨道 {slot}'), { slot: state.audioSlot })
      : t(msg('player.playingMuted', '播放中 · 静音'));
  }
  return function renderTransport(state: State, loaded: boolean, openingLocal: boolean, openingLabel: string) {
    // Keep focus during transient seek preparation. Disable native controls for empty sessions.
    const ready = loaded && !openingLocal;
    for (const button of [play, previous, next]) {
      button.disabled = !ready;
      const disabled = String(!ready || state.busy);
      if (button.getAttribute('aria-disabled') !== disabled) button.setAttribute('aria-disabled', disabled);
    }
    transport.setAttribute('aria-busy', String(openingLocal || state.busy));
    position.disabled = !ready;
    if (play.dataset.playing !== String(state.playing)) {
      play.dataset.playing = String(state.playing);
      animatePlaybackIcon(play, state.playing);
    }
    const playLabel = state.playing ? t(msg('player.pause', '暂停')) : t(msg('shell.play', '播放'));
    if (play.getAttribute('aria-label') !== playLabel) play.setAttribute('aria-label', playLabel);
    timeline.disabled = !ready;
    timeline.setAttribute('aria-busy', String(state.busy));
    renderProgress(state.positionUs, state.durationUs);
    const speed = state.playback && state.playback.wallMs > 500
      ? t(msg('player.actualSpeed', '实际速度 {p0}×'), { p0: state.playback.speed.toFixed(2) })
      : loaded ? t(msg('player.lastSeekMs', '最近定位 {p0} ms'), { p0: state.lastDecodeMs }) : '—';
    const length = formatTime(state.durationUs), label = openingLabel || statusLabel(state, loaded);
    if (status.textContent !== label) status.textContent = label;
    if (duration.textContent !== length) duration.textContent = length;
    if (decode.textContent !== speed) decode.textContent = speed;
  };
}
