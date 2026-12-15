import type { Slot } from '../../shared/review/model.ts';

/** Local opportunistic-audio startup preference; independent of workspace data. */
export type AudioPlaybackBehavior = 'remember' | 'off' | 'on';
export const AUDIO_BEHAVIOR_KEY = 'voidplayer.audio-playback-behavior';
export const AUDIO_LAST_ENABLED_KEY = 'voidplayer.audio-last-enabled';
export const AUDIO_BEHAVIOR_EVENT = 'audio-playback-behavior-change';

let currentBehavior: AudioPlaybackBehavior | undefined;
let currentLastEnabled: boolean | undefined;

function readStorage(key: string): string | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); }
  catch { return null; }
}
function writeStorage(key: string, value: string) {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value); }
  catch { /* Remains usable without browser storage. */ }
}
function notifyChange() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(AUDIO_BEHAVIOR_EVENT));
}

export function audioPlaybackBehavior(): AudioPlaybackBehavior {
  if (currentBehavior) return currentBehavior;
  const stored = readStorage(AUDIO_BEHAVIOR_KEY);
  currentBehavior = stored === 'off' || stored === 'on' || stored === 'remember' ? stored : 'remember';
  return currentBehavior;
}
export function setAudioPlaybackBehavior(behavior: AudioPlaybackBehavior) {
  currentBehavior = behavior;
  writeStorage(AUDIO_BEHAVIOR_KEY, behavior);
  notifyChange();
}
export function lastAudioEnabled(): boolean {
  if (currentLastEnabled !== undefined) return currentLastEnabled;
  currentLastEnabled = readStorage(AUDIO_LAST_ENABLED_KEY) === 'true';
  return currentLastEnabled;
}
export function rememberAudioEnabled(enabled: boolean) {
  currentLastEnabled = enabled;
  writeStorage(AUDIO_LAST_ENABLED_KEY, enabled ? 'true' : 'false');
}
export function shouldAutoEnableAudio(): boolean {
  const mode = audioPlaybackBehavior();
  return mode === 'on' || (mode === 'remember' && lastAudioEnabled());
}
/** Reset in-memory cache (used by storage sync and unit tests). */
export function resetAudioPreferenceCache() {
  currentBehavior = undefined;
  currentLastEnabled = undefined;
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key !== AUDIO_BEHAVIOR_KEY && event.key !== AUDIO_LAST_ENABLED_KEY && event.key !== null) return;
    resetAudioPreferenceCache();
    notifyChange();
  });
}

export type AudioAutoTrack = {
  slot: Slot;
  failure?: unknown;
  opportunisticAudio?: string;
  trackMetadata?: { audio?: { presence?: string } };
};

/** Applies the default audio behavior once when media first enters an empty
 * session, never overriding manual mute or track removal mid-session. */
export class AudioAutoEnabler {
  private pending = true;
  manualToggle(enabled: boolean) {
    this.pending = false;
    rememberAudioEnabled(enabled);
  }
  reconcile(state: { audioSlot: Slot | null; tracks: readonly AudioAutoTrack[] }): Slot | null {
    if (!state.tracks.length) { this.pending = true; return null; }
    if (state.audioSlot !== null) { this.pending = false; return null; }
    if (!this.pending) return null;
    const candidate = state.tracks.find(track => !track.failure && !!track.opportunisticAudio && track.trackMetadata?.audio?.presence !== 'absent');
    if (!candidate) return null;
    this.pending = false;
    return shouldAutoEnableAudio() ? candidate.slot : null;
  }
}
