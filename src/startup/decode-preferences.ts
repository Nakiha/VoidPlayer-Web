import { captureDecodeConfiguration } from '../media/policy/color-mode.ts';

export let startupDecode = captureDecodeConfiguration();
export let savedStartupColorMode: 'reference' | 'browser' = 'browser';

/** Restore the same decode preferences before either the shell or a file launch can open media. */
export function restoreStartupDecode() {
  let { referenceDecode } = captureDecodeConfiguration();
  try {
    const saved = localStorage.getItem('voidplayer.reference-decode');
    if (saved) {
      const { depth } = JSON.parse(saved);
      referenceDecode = captureDecodeConfiguration({ colorMode: null, referenceDecode: { decoder: 'hardware', depth } }).referenceDecode;
      localStorage.setItem('voidplayer.reference-decode', JSON.stringify({ depth }));
    }
  } catch { /* Keep the built-in decoder settings. */ }
  try { if (localStorage.getItem('voidplayer.color-mode') === 'reference') savedStartupColorMode = 'reference'; }
  catch { /* Storage may be unavailable. */ }
  // Explicit diagnostic URLs retain their original backend-selection semantics.
  const colorMode = new URLSearchParams(location.search).has('colorPipeline') ? null : savedStartupColorMode;
  startupDecode = captureDecodeConfiguration({ colorMode, referenceDecode });
}
